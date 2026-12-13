//! The native desktop consumes each graph request once. Changing the client
//! invalidates outstanding requests; an editor mutation is never auto-replayed.
use crate::comfy_store::validation::{bounded, text};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{mpsc, Condvar, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const CLOSED: &str = "Comfy 工作台连接已失效。";
const EXPIRED: &str = "Comfy 请求超时，已受理操作需核对持久记录。";
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Default)]
pub struct Bridge {
    channel: Mutex<Channel>,
    available: Condvar,
}
#[derive(Default)]
struct Channel {
    generation: String,
    pending: VecDeque<Pending>,
}
struct Pending {
    id: String,
    project: String,
    deadline: i64,
    message: Option<Value>,
    result: mpsc::Sender<Result<Value, String>>,
}
impl Bridge {
    fn open(&self, epoch: &str) -> Result<(), String> {
        let mut channel = self.channel.lock().map_err(|_| CLOSED)?;
        channel.generation = epoch.into();
        channel.pending.clear();
        self.available.notify_all();
        Ok(())
    }
    pub fn generation(&self) -> Result<String, String> {
        let epoch = self.channel.lock().map_err(|_| CLOSED)?.generation.clone();
        if epoch.is_empty() {
            Err("请先打开 Comfy 工作台。".into())
        } else {
            Ok(epoch)
        }
    }
    pub fn control(&self, request: &Value) -> Option<Result<Value, String>> {
        if request.get("comfyConnect").is_some() {
            return Some(crate::registration::id().and_then(|epoch| {
                self.open(&epoch)?;
                Ok(json!({"generation":epoch}))
            }));
        }
        if let Some(epoch) = request.get("subscribeComfy") {
            return Some(text(epoch).and_then(|id| self.next(id, Duration::from_secs(15))));
        }
        if let Some(reply) = request.get("comfyReply") {
            return Some(self.reply(reply).map(Value::Bool));
        }
        if let Some(epoch) = request.get("comfyDisconnect") {
            return Some(self.disconnect(epoch));
        }
        None
    }
    fn disconnect(&self, epoch: &Value) -> Result<Value, String> {
        let mut channel = self.channel.lock().map_err(|_| CLOSED)?;
        if epoch == &channel.generation {
            *channel = Channel::default();
            self.available.notify_all();
        }
        Ok(Value::Null)
    }
    fn next(&self, epoch: &str, timeout: Duration) -> Result<Value, String> {
        let channel = self.channel.lock().map_err(|_| CLOSED)?;
        let (mut channel, _) = self
            .available
            .wait_timeout_while(channel, timeout, |c| {
                c.generation == epoch && c.pending.iter().all(|p| p.message.is_none())
            })
            .map_err(|_| CLOSED)?;
        if epoch.is_empty() || channel.generation != epoch {
            return Err(CLOSED.into());
        }
        Ok(channel
            .pending
            .iter_mut()
            .filter(|p| p.deadline > now())
            .find_map(|p| p.message.take())
            .unwrap_or(Value::Null))
    }
    #[cfg(test)]
    fn call(
        &self,
        project: &str,
        instance: &str,
        request: &Value,
        duration: Duration,
    ) -> Result<Value, String> {
        self.call_for(&self.generation()?, project, instance, request, duration)
    }
    pub fn call_for(
        &self,
        generation: &str,
        project: &str,
        instance: &str,
        request: &Value,
        duration: Duration,
    ) -> Result<Value, String> {
        let start = now();
        let mut deadline = start + duration.as_millis() as i64;
        if request["type"] == "native_queue" {
            deadline = deadline.min(request["expiresAt"].as_i64().unwrap_or(0));
        }
        if deadline <= start {
            return Err(EXPIRED.into());
        }
        let id = crate::registration::id()?;
        let (result, rx) = mpsc::channel();
        let message = json!({"type":"comfy_request","generation":generation,"id":id,"projectId":project,"instanceId":instance,
            "expiresAt":deadline,"request":request,"actor":{"kind":"user"}});
        bounded(&message)?;
        {
            let mut channel = self.channel.lock().map_err(|_| CLOSED)?;
            if channel.generation != generation {
                return Err(CLOSED.into());
            }
            channel.pending.push_back(Pending {
                id: id.clone(),
                project: project.into(),
                deadline,
                message: Some(message),
                result,
            });
            self.available.notify_one();
        }
        match rx.recv_timeout(Duration::from_millis((deadline - now()).max(0) as u64)) {
            Ok(reply) => reply,
            Err(error) => {
                self.channel
                    .lock()
                    .map_err(|_| CLOSED)?
                    .pending
                    .retain(|p| p.id != id);
                Err(if error == mpsc::RecvTimeoutError::Timeout {
                    EXPIRED
                } else {
                    CLOSED
                }
                .into())
            }
        }
    }
    fn reply(&self, reply: &Value) -> Result<bool, String> {
        bounded(reply)?;
        let mut channel = self.channel.lock().map_err(|_| CLOSED)?;
        if reply["type"] != "comfy_reply" || reply["generation"] != channel.generation {
            return Ok(false);
        }
        let result = match (reply.get("result"), reply.get("error")) {
            (Some(value), None) => Ok(value.clone()),
            (None, Some(Value::String(error))) => Err(error.clone()),
            _ => return Ok(false),
        };
        let Some(index) = channel.pending.iter().position(|p| {
            p.message.is_none() && reply["id"] == p.id && reply["projectId"] == p.project
        }) else {
            return Ok(false);
        };
        let pending = channel.pending.remove(index).unwrap();
        if now() >= pending.deadline {
            let _ = pending.result.send(Err(EXPIRED.into()));
            return Ok(false);
        }
        Ok(pending.result.send(result).is_ok())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Arc, thread};
    const WAIT: Duration = Duration::from_secs(4);
    fn request(bridge: &Arc<Bridge>) -> thread::JoinHandle<Result<Value, String>> {
        let bridge = bridge.clone();
        thread::spawn(move || bridge.call("p", "i", &json!({"type":"read_graph"}), WAIT))
    }
    #[test]
    fn requests_are_delivered_once_and_bound_to_the_original_client_and_project() {
        let bridge = Arc::new(Bridge::default());
        bridge.open("first").unwrap();
        let caller = request(&bridge);
        let message = bridge.next("first", WAIT).unwrap();
        assert_eq!(message["request"]["type"], "read_graph");
        assert_eq!(message["instanceId"], "i");
        assert!(bridge.next("first", Duration::ZERO).unwrap().is_null());
        let mut reply = json!({"type":"comfy_reply","id":message["id"],"generation":"first","projectId":"other","result":{"ok":true}});
        assert!(!bridge.reply(&reply).unwrap());
        reply["projectId"] = json!("p");
        reply["error"] = json!("contradiction");
        assert!(!bridge.reply(&reply).unwrap());
        reply.as_object_mut().unwrap().remove("error");
        assert!(bridge.reply(&reply).unwrap());
        assert_eq!(caller.join().unwrap().unwrap(), json!({"ok":true}));
        assert!(!bridge.reply(&reply).unwrap());
        let second = request(&bridge);
        let stale = bridge.next("first", WAIT).unwrap();
        bridge.open("next").unwrap();
        assert!(second.join().unwrap().is_err());
        reply["id"] = stale["id"].clone();
        assert!(!bridge.reply(&reply).unwrap());
        assert!(bridge.next("first", Duration::ZERO).is_err());
        assert!(bridge.next("next", Duration::ZERO).unwrap().is_null());
    }
    #[test]
    fn expired_queue_requests_and_dropped_clients_cannot_be_replayed() {
        let bridge = Bridge::default();
        bridge.open("client").unwrap();
        let error = bridge
            .call(
                "p",
                "i",
                &json!({"type":"native_queue","expiresAt":0}),
                WAIT,
            )
            .unwrap_err();
        assert!(error.contains("超时"));
        assert!(bridge.next("client", Duration::ZERO).unwrap().is_null());
        assert!(bridge
            .call(
                "p",
                "i",
                &json!({"type":"read_graph"}),
                Duration::from_millis(8)
            )
            .unwrap_err()
            .contains("超时"));
        assert!(bridge.next("client", Duration::ZERO).unwrap().is_null());
    }
}
