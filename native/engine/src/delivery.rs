use serde_json::{json, Value};

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({"code":code,"message":message.into()})
}

pub fn source_index(
    state: &Value,
    source_session: &str,
    native_thread_id: &str,
    turn_id: &str,
) -> Result<usize, Value> {
    if [native_thread_id, turn_id]
        .iter()
        .any(|value| value.trim().is_empty())
    {
        return Err(error("PERMISSION_DENIED", "需要原生会话和轮次标识。"));
    }
    list(state, "tasks")
        .iter()
        .position(|task| {
            task["sessionId"] == source_session
                && task["nativeThreadId"] == native_thread_id
                && (task["turnId"] == turn_id
                    || list(task, "previousTurnIds")
                        .iter()
                        .any(|turn| turn == turn_id))
        })
        .ok_or_else(|| error("PERMISSION_DENIED", "MCP 会话身份与来源执行不匹配。"))
}

pub(crate) fn require_active(
    state: &Value,
    index: usize,
    source_session: &str,
    turn_id: &str,
) -> Result<(), Value> {
    let task = &state["tasks"][index];
    let session = list(state, "sessions")
        .iter()
        .find(|session| session["id"] == source_session);
    if task["status"] != "running"
        || task["turnId"] != turn_id
        || task["pauseRequested"] == true
        || task["stopRequested"] == true
        || !session.is_some_and(|session| {
            ["starting", "running", "resuming"]
                .contains(&session["status"].as_str().unwrap_or(""))
        })
    {
        return Err(error(
            "SOURCE_NOT_ACTIVE",
            "来源任务已结束或正在暂停或停止。",
        ));
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub struct NativeCall<'a> {
    thread_id: &'a str,
    turn_id: &'a str,
    call_id: &'a str,
}

impl<'a> NativeCall<'a> {
    pub fn ids(self) -> (&'a str, &'a str, &'a str) {
        (self.thread_id, self.turn_id, self.call_id)
    }

    pub fn new(thread_id: &'a str, turn_id: &'a str, call_id: &'a str) -> Option<Self> {
        if [thread_id, turn_id, call_id]
            .iter()
            .any(|id| id.trim().is_empty())
        {
            return None;
        }
        Some(Self {
            thread_id,
            turn_id,
            call_id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_index_and_require_active_verify_session_thread_and_running_turn() {
        let mut state = json!({
            "sessions": [
                {"id": "s1", "status": "running"}
            ],
            "tasks": [
                {
                    "id": "t1",
                    "sessionId": "s1",
                    "nativeThreadId": "thread-1",
                    "turnId": "turn-1",
                    "status": "running",
                    "pauseRequested": false,
                    "stopRequested": false
                }
            ]
        });

        let idx = source_index(&state, "s1", "thread-1", "turn-1").unwrap();
        assert_eq!(idx, 0);
        require_active(&state, idx, "s1", "turn-1").unwrap();

        assert_eq!(
            source_index(&state, "other", "thread-1", "turn-1").unwrap_err()["code"],
            "PERMISSION_DENIED"
        );
        state["tasks"][0]["stopRequested"] = json!(true);
        assert_eq!(
            require_active(&state, idx, "s1", "turn-1").unwrap_err()["code"],
            "SOURCE_NOT_ACTIVE"
        );
    }
}
