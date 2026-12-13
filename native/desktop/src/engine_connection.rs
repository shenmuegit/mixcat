use mixcat_connection::Endpoint;
use serde_json::{json, Value};
use std::{
    env,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, State, Webview};

const REQUEST_FRAME_LIMIT: u64 = 4_100_000;
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(12);

struct Discovery {
    workbench: PathBuf,
    executable: PathBuf,
}

#[derive(Clone)]
pub struct EngineConnection {
    endpoint: Option<Endpoint>,
    discovery: Option<Arc<Discovery>>,
    polling: Arc<AtomicBool>,
}

struct UpdatePoll(Arc<AtomicBool>);
impl Drop for UpdatePoll {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

use crate::workbench_protocol::{application, valid_id};

impl EngineConnection {
    /// Rust-only transport for native channels; never registered as a web command.
    pub fn native_request(&self, request: Value, timeout: Duration) -> Result<Value, String> {
        mixcat_connection::exchange(&self.endpoint()?, request, timeout)
    }
    pub fn from_workspace(workbench: &Path) -> Result<Self, String> {
        // An inherited test handoff must not select a different workspace.
        env::remove_var("MIXCAT_ENGINE_READY");
        let connection = Self::from_environment()?;
        let desktop = env::current_exe().map_err(|_| "Could not locate the bundled engine")?;
        let executable = desktop
            .parent()
            .ok_or("Could not locate the bundled engine")?
            .join(if cfg!(windows) {
                "mixcat-engine.exe"
            } else {
                "mixcat-engine"
            });
        connection.discover(workbench, executable)
    }
    pub fn discover(mut self, workbench: &Path, executable: PathBuf) -> Result<Self, String> {
        let endpoint =
            mixcat_connection::connect_or_start(workbench, &executable, Duration::from_secs(120))?;
        self.endpoint = Some(endpoint);
        self.discovery = Some(Arc::new(Discovery {
            workbench: workbench.into(),
            executable,
        }));
        Ok(self)
    }
    pub fn engine_pid(&self) -> Option<u32> {
        self.endpoint.as_ref().map(|endpoint| endpoint.pid)
    }
    pub fn from_environment() -> Result<Self, String> {
        let value = env::var_os("MIXCAT_ENGINE_READY");
        // CEF helpers are created later and should not inherit the connection secret.
        env::remove_var("MIXCAT_ENGINE_READY");
        match value {
            None => Ok(Self {
                endpoint: None,
                discovery: None,
                polling: Arc::new(AtomicBool::new(false)),
            }),
            Some(value) => Self::from_ready(value.to_str().ok_or("Invalid engine readiness data")?),
        }
    }

    fn from_ready(body: &str) -> Result<Self, String> {
        Ok(Self {
            endpoint: Some(Endpoint::from_ready(body)?),
            discovery: None,
            polling: Arc::new(AtomicBool::new(false)),
        })
    }

    fn endpoint(&self) -> Result<Endpoint, String> {
        if let Some(discovery) = &self.discovery {
            return mixcat_connection::connect_or_start(
                &discovery.workbench,
                &discovery.executable,
                Duration::from_secs(120),
            );
        }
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

pub(crate) fn allow_workbench(webview: &Webview) -> Result<(), String> {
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

// Frontend commands keep their existing limit; native channels use the engine's
// independent 65 MiB frame through native_request.
fn exchange(endpoint: &Endpoint, request: Value, timeout: Duration) -> Result<Value, String> {
    if !request.is_object() {
        return Err("Invalid engine request".into());
    }
    let mut sized = request.clone();
    sized["token"] = json!("0".repeat(64));
    if serde_json::to_vec(&sized)
        .map_err(|_| "Invalid engine request")?
        .len() as u64
        >= REQUEST_FRAME_LIMIT
    {
        return Err("Engine request is too large".into());
    }
    mixcat_connection::exchange(endpoint, request, timeout)
}
fn project_command(endpoint: &Endpoint, envelope: Value) -> Result<Value, String> {
    let id = application(&envelope)?;
    let deadline = match envelope["command"]["type"].as_str() {
        Some("template_setup" | "configure_template") => Duration::from_secs(900),
        Some("snapshot") => IO_TIMEOUT,
        _ => Duration::from_secs(90),
    };
    let result = exchange(
        endpoint,
        json!({ "id": id, "envelope": envelope }),
        deadline,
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
pub async fn engine_connected(
    webview: Webview,
    state: State<'_, EngineConnection>,
) -> Result<bool, String> {
    allow_workbench(&webview)?;
    let connection = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if connection.endpoint.is_none() {
            return Ok(false);
        }
        connection.endpoint().map(|_| true)
    })
    .await
    .map_err(|_| "Engine connection worker did not finish".to_string())?
}

#[tauri::command]
pub async fn engine_command(
    webview: Webview,
    app: AppHandle,
    state: State<'_, EngineConnection>,
    envelope: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let connection = state.inner().clone();
    let background =
        envelope["command"]["type"] == "snapshot" && envelope["command"]["background"] == true;
    let navigating = matches!(
        envelope["command"]["type"].as_str(),
        Some("create_demo" | "create_project")
    ) || (envelope["command"]["type"] == "snapshot"
        && envelope["command"]["projectId"].is_string());
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut reply = project_command(&connection.endpoint()?, envelope)?;
        crate::shell::login(&mut reply, &connection)?;
        Ok::<_, String>(reply)
    })
    .await
    .map_err(|_| "Engine command worker did not finish".to_string())??;
    if !background {
        observe(&app, &result["snapshot"], navigating)?;
    }
    Ok(result)
}

fn observe(app: &AppHandle, snapshot: &Value, navigating: bool) -> Result<(), String> {
    let workbench = app.state::<std::sync::Mutex<crate::workbench::Workbench>>();
    let scope = {
        let mut state = workbench.lock().map_err(|_| "工作台已关闭。")?;
        if !state.accept_update(snapshot, navigating) {
            return Ok(());
        }
        state.scope.clone()
    };
    app.state::<crate::panels::PanelHost>()
        .observe(app, scope.clone())?;
    if !app.state::<crate::verification::Verification>().enabled() {
        app.state::<Arc<crate::comfy::ComfyDesktop>>()
            .observe(&scope)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn engine_inspect(
    webview: Webview,
    state: State<'_, EngineConnection>,
    id: String,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let connection = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut receipt = inspect(&connection.endpoint()?, id)?;
        if let Some(result) = receipt["result"].as_object_mut() {
            result.shift_remove("authUrl");
        }
        Ok::<_, String>(receipt)
    })
    .await
    .map_err(|_| "Engine receipt worker did not finish".to_string())?
}

#[tauri::command]
pub async fn engine_subscribe(
    webview: Webview,
    app: AppHandle,
    state: State<'_, EngineConnection>,
    cursor: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let connection = state.inner().clone();
    let poll = state.begin_poll()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _poll = poll;
        subscribe(&connection.endpoint()?, cursor)
    })
    .await
    .map_err(|_| "Engine update worker did not finish".to_string())??;
    if result["kind"] == "full" {
        observe(&app, &result["snapshot"], false)?;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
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
    fn native_channels_accept_large_engine_frames_and_return_the_original_result() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let connection = connection(&listener.local_addr().unwrap().to_string());
        let payload = "x".repeat(4_200_000);
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut body = String::new();
            reader.read_line(&mut body).unwrap();
            let request: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(request["token"], "ab".repeat(32));
            assert_eq!(
                request["canvases"]["scene"].as_str().unwrap().len(),
                4_200_000
            );
            writeln!(
                reader.get_mut(),
                "{}",
                json!({"id":request["id"],"result":{"saved":true,"channel":"canvases"}})
            )
            .unwrap();
        });
        let result = connection
            .native_request(
                json!({"id":"native-large","canvases":{"scene":payload}}),
                IO_TIMEOUT,
            )
            .unwrap();
        assert_eq!(result, json!({"saved":true,"channel":"canvases"}));
        server.join().unwrap();
    }
    #[test]
    fn cloned_connections_share_the_update_poll_gate() {
        let connection = connection("127.0.0.1:12345");
        let cloned = connection.clone();
        let poll = connection.begin_poll().unwrap();
        assert!(cloned.begin_poll().is_err());
        drop(poll);
        assert!(cloned.begin_poll().is_ok());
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
