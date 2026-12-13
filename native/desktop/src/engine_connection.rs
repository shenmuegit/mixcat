use serde_json::{json, Value};
use std::{
    env,
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::{State, Webview};

const REQUEST_FRAME_LIMIT: u64 = 4_100_000;
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Clone)]
struct Endpoint {
    address: SocketAddr,
    token: String,
}

pub struct EngineConnection {
    endpoint: Option<Endpoint>,
    polling: Arc<AtomicBool>,
}

struct UpdatePoll(Arc<AtomicBool>);
impl Drop for UpdatePoll {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

impl EngineConnection {
    pub fn from_environment() -> Result<Self, String> {
        let value = env::var_os("MIXCAT_ENGINE_READY");
        // CEF helpers are created later and should not inherit the connection secret.
        env::remove_var("MIXCAT_ENGINE_READY");
        match value {
            None => Ok(Self {
                endpoint: None,
                polling: Arc::new(AtomicBool::new(false)),
            }),
            Some(value) => Self::from_ready(value.to_str().ok_or("Invalid engine readiness data")?),
        }
    }

    fn from_ready(body: &str) -> Result<Self, String> {
        if body.len() > 2048 {
            return Err("Engine readiness data is too large".into());
        }
        let ready: Value =
            serde_json::from_str(body).map_err(|_| "Invalid engine readiness data")?;
        if ready["type"] != "ready" {
            return Err("Invalid engine readiness type".into());
        }
        let address: SocketAddr = ready["address"]
            .as_str()
            .ok_or("Missing engine address")?
            .parse()
            .map_err(|_| "Invalid engine address")?;
        if !address.ip().is_loopback() || address.port() == 0 {
            return Err("The engine address must be a loopback endpoint".into());
        }
        let token = ready["token"].as_str().ok_or("Missing engine token")?;
        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid engine token".into());
        }
        Ok(Self {
            endpoint: Some(Endpoint {
                address,
                token: token.into(),
            }),
            polling: Arc::new(AtomicBool::new(false)),
        })
    }

    fn endpoint(&self) -> Result<Endpoint, String> {
        self.endpoint
            .clone()
            .ok_or("The independent engine is not connected".into())
    }

    fn begin_poll(&self) -> Result<UpdatePoll, String> {
        self.polling
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "An engine update request is already in progress".to_string())?;
        Ok(UpdatePoll(Arc::clone(&self.polling)))
    }
}

fn allow_workbench(webview: &Webview) -> Result<(), String> {
    let url = webview
        .url()
        .map_err(|_| "Could not verify the workbench origin")?;
    if webview.label() != "main"
        || url.scheme() != "https"
        || url.host_str() != Some("tauri.localhost")
        || url.port().is_some()
    {
        return Err("Only the bundled workbench can access the engine".into());
    }
    Ok(())
}

// A snapshot can contain the full project history. Decode that value directly,
// ending at the protocol newline while retaining a deadline for socket reads.
struct ResponseFrame {
    stream: TcpStream,
    deadline: Instant,
    buffer: [u8; 16_384],
    position: usize,
    available: usize,
    terminated: bool,
}

impl ResponseFrame {
    fn new(stream: TcpStream, timeout: Duration) -> Self {
        Self {
            stream,
            deadline: Instant::now() + timeout,
            buffer: [0; 16_384],
            position: 0,
            available: 0,
            terminated: false,
        }
    }
}

impl Read for ResponseFrame {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() {
            return Ok(0);
        }
        if self.position == self.available {
            if self.terminated {
                return Ok(0);
            }
            let remaining = self
                .deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::TimedOut, "Engine response deadline exceeded")
                })?;
            self.stream.set_read_timeout(Some(remaining))?;
            let size = self.stream.read(&mut self.buffer)?;
            self.position = 0;
            match self.buffer[..size].iter().position(|byte| *byte == b'\n') {
                Some(end) => {
                    self.available = end;
                    self.terminated = true;
                }
                None => self.available = size,
            }
            if self.available == 0 {
                return Ok(0);
            }
        }
        let size = output.len().min(self.available - self.position);
        output[..size].copy_from_slice(&self.buffer[self.position..self.position + size]);
        self.position += size;
        Ok(size)
    }
}

fn exchange(endpoint: &Endpoint, mut request: Value, timeout: Duration) -> Result<Value, String> {
    request["token"] = Value::String(endpoint.token.clone());
    let mut body = serde_json::to_vec(&request).map_err(|_| "Invalid engine request")?;
    if body.len() as u64 >= REQUEST_FRAME_LIMIT {
        return Err("Engine request is too large".into());
    }
    body.push(b'\n');
    let mut stream = TcpStream::connect_timeout(&endpoint.address, IO_TIMEOUT)
        .map_err(|_| "Could not connect to the independent engine")?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|_| "Could not set the engine read timeout")?;
    stream
        .set_write_timeout(Some(IO_TIMEOUT))
        .map_err(|_| "Could not set the engine write timeout")?;
    stream
        .write_all(&body)
        .map_err(|_| "Could not send the engine request")?;
    stream
        .flush()
        .map_err(|_| "Could not flush the engine request")?;
    let mut response = ResponseFrame::new(stream, timeout);
    let reply: Value = serde_json::from_reader(&mut response).map_err(|error| {
        if matches!(
            error.io_error_kind(),
            Some(io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)
        ) {
            "Could not read the engine response within its deadline"
        } else {
            "Invalid engine response"
        }
    })?;
    if !response.terminated {
        return Err("The engine response ended before its frame terminator".into());
    }
    if reply["id"] != request["id"] {
        return Err("The engine response belongs to another request".into());
    }
    match (reply.get("result"), reply.get("error")) {
        (Some(result), None) => Ok(result.clone()),
        (None, Some(Value::String(error)))
            if error.len() <= 1024 && !error.contains(&endpoint.token) =>
        {
            Err(error.clone())
        }
        _ => Err("The engine returned an invalid result".into()),
    }
}

fn project_command(endpoint: &Endpoint, envelope: Value) -> Result<Value, String> {
    let id = envelope["id"]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or("Invalid command ID")?;
    let command = envelope
        .get("command")
        .and_then(Value::as_object)
        .ok_or("Invalid engine command")?;
    let fields: &[&str] = match command.get("type").and_then(Value::as_str) {
        Some("snapshot") => &["type", "projectId", "background"],
        Some("start") => &[
            "type",
            "projectId",
            "nodeId",
            "mode",
            "instruction",
            "work_context",
        ],
        Some("send_message") => &[
            "type",
            "projectId",
            "nodeId",
            "mode",
            "input",
            "work_context",
        ],
        Some("pause" | "resume" | "stop") => &["type", "projectId"],
        Some("pause_node" | "resume_node") => &["type", "projectId", "nodeId"],
        _ => return Err("The connected workbench does not support this operation yet".into()),
    };
    if command.keys().any(|key| !fields.contains(&key.as_str()))
        || command
            .get("projectId")
            .is_some_and(|value| !value.is_string())
        || ["nodeId", "mode", "instruction"]
            .iter()
            .any(|key| command.get(*key).is_some_and(|value| !value.is_string()))
        || command.get("input").is_some_and(|value| !value.is_array())
        || command
            .get("work_context")
            .is_some_and(|value| !value.is_object())
        || command
            .get("background")
            .is_some_and(|value| !value.is_boolean())
    {
        return Err("Invalid workbench command fields".into());
    }
    let result = exchange(
        endpoint,
        json!({ "id": id, "envelope": envelope }),
        IO_TIMEOUT,
    )?;
    if !result["snapshot"]["projects"].is_array() || result["snapshot"].get("selected").is_none() {
        return Err("The engine returned an invalid project snapshot".into());
    }
    Ok(result)
}

fn inspect(endpoint: &Endpoint, id: String) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("Invalid command ID".into());
    }
    let result = exchange(endpoint, json!({ "id": id, "inspectId": id }), IO_TIMEOUT)?;
    if result["id"] != id
        || !matches!(
            result["status"].as_str(),
            Some("queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown")
        )
    {
        return Err("The engine returned an invalid command receipt".into());
    }
    Ok(result)
}

fn subscribe(endpoint: &Endpoint, cursor: Value) -> Result<Value, String> {
    let fields = cursor.as_object().ok_or("Invalid engine update cursor")?;
    if fields
        .keys()
        .any(|key| !["projectId", "generation", "revision"].contains(&key.as_str()))
        || fields
            .get("projectId")
            .is_some_and(|value| !value.is_string())
        || ["generation", "revision"].iter().any(|key| {
            fields.get(*key).is_some_and(|value| {
                !value
                    .as_u64()
                    .is_some_and(|number| number <= 9_007_199_254_740_991)
            })
        })
    {
        return Err("Invalid engine update cursor".into());
    }
    let mut request = cursor;
    request["id"] = json!("workbench-update");
    request["subscribe"] = json!(true);
    let update = exchange(endpoint, request, UPDATE_TIMEOUT)?;
    if update.is_null() {
        return Ok(update);
    }
    if update["kind"] != "full"
        || !update["snapshot"]["projects"].is_array()
        || update["snapshot"].get("selected").is_none()
        || !update["snapshot"]["generation"].is_u64()
        || !update["snapshot"]["revision"].is_u64()
    {
        return Err("The engine returned an invalid project update".into());
    }
    Ok(update)
}

#[tauri::command]
pub fn engine_connected(
    webview: Webview,
    state: State<'_, EngineConnection>,
) -> Result<bool, String> {
    allow_workbench(&webview)?;
    Ok(state.endpoint.is_some())
}

#[tauri::command]
pub async fn engine_command(
    webview: Webview,
    state: State<'_, EngineConnection>,
    envelope: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let endpoint = state.endpoint()?;
    tauri::async_runtime::spawn_blocking(move || project_command(&endpoint, envelope))
        .await
        .map_err(|_| "Engine command worker did not finish".to_string())?
}

#[tauri::command]
pub async fn engine_inspect(
    webview: Webview,
    state: State<'_, EngineConnection>,
    id: String,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let endpoint = state.endpoint()?;
    tauri::async_runtime::spawn_blocking(move || inspect(&endpoint, id))
        .await
        .map_err(|_| "Engine receipt worker did not finish".to_string())?
}

#[tauri::command]
pub async fn engine_subscribe(
    webview: Webview,
    state: State<'_, EngineConnection>,
    cursor: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let endpoint = state.endpoint()?;
    let poll = state.begin_poll()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _poll = poll;
        subscribe(&endpoint, cursor)
    })
    .await
    .map_err(|_| "Engine update worker did not finish".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        thread,
    };

    fn connection(address: &str) -> EngineConnection {
        EngineConnection::from_ready(
            &json!({
                "type": "ready", "address": address, "token": "ab".repeat(32),
            })
            .to_string(),
        )
        .unwrap()
    }

    #[test]
    fn ready_endpoint_accepts_loopback_and_rejects_remote_or_malformed_data() {
        assert!(connection("127.0.0.1:12345").endpoint.is_some());
        assert!(EngineConnection::from_ready(
            &json!({
                "type": "ready", "address": "192.0.2.1:12345", "token": "ab".repeat(32),
            })
            .to_string()
        )
        .is_err());
        assert!(EngineConnection::from_ready(
            &json!({
                "type": "ready", "address": "127.0.0.1:12345", "token": "short",
            })
            .to_string()
        )
        .is_err());
        assert!(EngineConnection::from_ready(&"x".repeat(2049)).is_err());
    }

    #[test]
    fn task_commands_reach_the_engine_transport_without_becoming_snapshots() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let commands = [
            json!({"type":"start","projectId":"existing","nodeId":"node","mode":"codex","instruction":"Continue"}),
            json!({"type":"send_message","projectId":"existing","nodeId":"node","mode":"codex","input":[{"type":"text","text":"Original input"}]}),
            json!({"type":"pause","projectId":"existing"}),
            json!({"type":"pause_node","projectId":"existing","nodeId":"node"}),
            json!({"type":"resume","projectId":"existing"}),
            json!({"type":"resume_node","projectId":"existing","nodeId":"node"}),
            json!({"type":"stop","projectId":"existing"}),
        ];
        let expected = commands.clone();
        let server =
            thread::spawn(move || {
                for command in expected {
                    let (stream, _) = listener.accept().unwrap();
                    let mut reader = BufReader::new(stream);
                    let mut body = String::new();
                    reader.read_line(&mut body).unwrap();
                    let request: Value = serde_json::from_str(&body).unwrap();
                    assert_eq!(request["token"], "ab".repeat(32));
                    assert_eq!(request["envelope"]["command"], command);
                    writeln!(reader.get_mut(), "{}", json!({
                    "id":request["id"],"result":{"snapshot":{"projects":[],"selected":null}},
                })).unwrap();
                }
            });
        for (index, command) in commands.into_iter().enumerate() {
            let result = project_command(
                &endpoint,
                json!({"id":format!("execute-{index}"),"command":command}),
            );
            assert!(result.is_ok(), "{result:?}");
        }
        server.join().unwrap();
    }

    #[test]
    fn update_polling_allows_one_request_and_releases_its_slot_after_completion() {
        let state = connection("127.0.0.1:12345");
        let first = state.begin_poll().unwrap();
        assert!(state.begin_poll().is_err());
        drop(first);
        assert!(state.begin_poll().is_ok());
    }

    #[test]
    fn an_update_waits_beyond_the_short_command_timeout_and_preserves_its_cursor() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut body = String::new();
            reader.read_line(&mut body).unwrap();
            let request: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(request["subscribe"], true);
            assert_eq!(request["token"], "ab".repeat(32));
            assert_eq!(request["projectId"], "existing");
            assert_eq!(request["generation"], 7);
            assert_eq!(request["revision"], 11);
            thread::sleep(IO_TIMEOUT + Duration::from_millis(100));
            writeln!(
                reader.get_mut(),
                "{}",
                json!({
                    "id":request["id"],"result":{"kind":"full","snapshot":{
                        "generation":7,"revision":12,"projects":[],"selected":null,
                    }},
                })
            )
            .unwrap();
        });
        let update = subscribe(
            &endpoint,
            json!({"projectId":"existing","generation":7,"revision":11}),
        )
        .unwrap();
        assert_eq!(update["snapshot"]["revision"], 12);
        assert!(update.get("token").is_none());
        server.join().unwrap();
    }

    #[test]
    fn unchanged_updates_and_invalid_cursors_have_distinct_outcomes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        for cursor in [
            json!(null),
            json!({"token":"other"}),
            json!({"revision":-1}),
            json!({"projectId":7}),
        ] {
            assert!(subscribe(&endpoint, cursor).is_err());
        }
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut body = String::new();
            reader.read_line(&mut body).unwrap();
            let request: Value = serde_json::from_str(&body).unwrap();
            writeln!(
                reader.get_mut(),
                "{}",
                json!({"id":request["id"],"result":null})
            )
            .unwrap();
        });
        assert!(subscribe(&endpoint, json!({})).unwrap().is_null());
        server.join().unwrap();
    }

    #[test]
    fn snapshot_roundtrip_authenticates_in_native_code_and_checks_response_identity() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut body = String::new();
            reader.read_line(&mut body).unwrap();
            let request: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(request["token"], "ab".repeat(32));
            assert_eq!(request["envelope"]["command"]["type"], "snapshot");
            writeln!(
                reader.get_mut(),
                "{}",
                json!({
                    "id": request["id"], "result": {"snapshot":{"projects":[],"selected":null}},
                })
            )
            .unwrap();
        });
        let reply = project_command(
            &endpoint,
            json!({"id":"read-1","command":{"type":"snapshot"}}),
        )
        .unwrap();
        assert!(reply["snapshot"]["projects"].is_array());
        assert!(reply.get("token").is_none());
        server.join().unwrap();
        assert!(project_command(
            &endpoint,
            json!({"id":"mutate","command":{"type":"delete_project","projectId":"test"}})
        )
        .is_err());
    }

    #[test]
    fn receipt_roundtrip_returns_the_original_command_outcome() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut body = String::new();
            reader.read_line(&mut body).unwrap();
            let request: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(request["inspectId"], "read-1");
            assert_eq!(request["token"], "ab".repeat(32));
            writeln!(reader.get_mut(), "{}", json!({
                "id": request["id"], "result": {"id":"read-1","status":"succeeded","result":{"snapshot":{"projects":[],"selected":null}}},
            })).unwrap();
        });
        assert_eq!(
            inspect(&endpoint, "read-1".into()).unwrap()["status"],
            "succeeded"
        );
        server.join().unwrap();
    }

    #[test]
    fn another_requests_result_is_rejected() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut body = String::new();
            BufReader::new(&mut stream).read_line(&mut body).unwrap();
            writeln!(
                stream,
                "{}",
                json!({"id":"other","result":{"snapshot":{"projects":[],"selected":null}}})
            )
            .unwrap();
        });
        assert!(project_command(
            &endpoint,
            json!({"id":"read-1","command":{"type":"snapshot"}})
        )
        .unwrap_err()
        .contains("another request"));
        server.join().unwrap();
    }

    #[test]
    fn a_snapshot_larger_than_the_request_limit_is_read_in_full() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let text = "x".repeat(4_200_000);
        let expected_text = text.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut body = String::new();
            BufReader::new(&mut stream).read_line(&mut body).unwrap();
            let request: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(request["token"], "ab".repeat(32));
            let response = json!({
                "id":request["id"],
                "result":{"snapshot":{"projects":[],"selected":{"conversation":[{"text":text}]}}},
            });
            serde_json::to_writer(&mut stream, &response).unwrap();
            stream.write_all(b"\n").unwrap();
            // The engine keeps a connection open after a complete response.
            let mut drained = [0u8; 1];
            let _ = stream.read(&mut drained);
        });
        let result = project_command(
            &endpoint,
            json!({"id":"large-read","command":{"type":"snapshot"}}),
        )
        .unwrap();
        assert_eq!(
            result["snapshot"]["selected"]["conversation"][0]["text"],
            expected_text
        );
        server.join().unwrap();
    }

    #[test]
    fn oversized_requests_are_rejected_before_connecting() {
        let endpoint = connection("127.0.0.1:1").endpoint().unwrap();
        let error = project_command(
            &endpoint,
            json!({
                "id":"too-large",
                "command":{"type":"snapshot","projectId":"x".repeat(REQUEST_FRAME_LIMIT as usize)},
            }),
        )
        .unwrap_err();
        assert_eq!(error, "Engine request is too large");
    }

    #[test]
    fn unterminated_or_malformed_responses_are_rejected() {
        for payload in [
            b"{\"id\":\"read-1\"}".to_vec(),
            b"{\"id\":\"read-1\",\"result\":\n".to_vec(),
            b"{\"id\":\"read-1\"} {\"id\":\"second\"}\n".to_vec(),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let endpoint = connection(&listener.local_addr().unwrap().to_string())
                .endpoint()
                .unwrap();
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut body = String::new();
                BufReader::new(&mut stream).read_line(&mut body).unwrap();
                let _ = stream.write_all(&payload);
            });
            assert!(project_command(
                &endpoint,
                json!({"id":"read-1","command":{"type":"snapshot"}})
            )
            .is_err());
            server.join().unwrap();
        }
    }

    #[test]
    fn a_silent_server_reaches_the_response_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = connection(&listener.local_addr().unwrap().to_string())
            .endpoint()
            .unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut body = String::new();
            BufReader::new(&mut stream).read_line(&mut body).unwrap();
            thread::sleep(IO_TIMEOUT + Duration::from_millis(100));
        });
        assert!(project_command(
            &endpoint,
            json!({"id":"read-1","command":{"type":"snapshot"}})
        )
        .unwrap_err()
        .contains("deadline"));
        server.join().unwrap();
    }
}
