use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::File,
    io::Write,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI32, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, State, Webview};
use tauri_runtime_cef::{allocate_devtools_message_id, DevToolsProtocol, WebviewCefExt};

const EXPECTED_TEXT: &str = "Mixcat Rust 工作台输入验证";

pub struct Verification {
    probes: Mutex<HashMap<String, Arc<Probe>>>,
    report_path: Option<PathBuf>,
    completed: AtomicBool,
    pending_exit: AtomicBool,
    exit_code: AtomicI32,
    engine_phase: Option<String>,
    exports: std::sync::atomic::AtomicUsize,
}

impl Verification {
    // CEF can still discard partial downloads after a file has appeared.
    pub fn export_finished(&self) {
        self.exports.fetch_add(1, Ordering::SeqCst);
    }
    pub fn new(report_path: Option<PathBuf>) -> Self {
        Self {
            report_path,
            probes: Default::default(),
            completed: AtomicBool::new(false),
            pending_exit: AtomicBool::new(false),
            exit_code: AtomicI32::new(0),
            exports: 0.into(),
            engine_phase: std::env::var("MIXCAT_VERIFY_ENGINE_PHASE").ok(),
        }
    }

    pub fn enabled(&self) -> bool {
        self.report_path.is_some()
    }

    fn request_exit(&self, code: i32) {
        self.exit_code.store(code, Ordering::SeqCst);
        self.pending_exit.store(true, Ordering::SeqCst);
    }
}

// CEF's one-shot callback unregisters itself while its observer still holds
// a mutex on macOS. Keep one listener for the view's lifetime and retire only
// the matching request. Only native verification code supplies expressions.
#[derive(Default)]
struct Probe {
    pending: Mutex<HashMap<i32, mpsc::Sender<Vec<u8>>>>,
}

impl Probe {
    fn receive(&self, message: DevToolsProtocol) {
        if let DevToolsProtocol::MethodResult {
            message_id,
            success,
            result,
        } = message
        {
            if let Some(reply) = self.pending.lock().unwrap().remove(&message_id) {
                if success {
                    let _ = reply.send(result);
                }
            }
        }
    }
}

// Both CEF operations wait for the UI thread, so callers run on a worker.
pub(crate) fn evaluate(
    view: &Webview,
    expression: &str,
    timeout: Duration,
) -> Result<Value, String> {
    let state = view.state::<Verification>();
    let probe = {
        let mut probes = state.probes.lock().unwrap();
        if let Some(probe) = probes.get(view.label()) {
            probe.clone()
        } else {
            let probe = Arc::new(Probe::default());
            let listener = probe.clone();
            view.on_dev_tools_protocol(move |message| listener.receive(message))
                .map_err(|error| error.to_string())?;
            probes.insert(view.label().to_owned(), probe.clone());
            probe
        }
    };
    let id = allocate_devtools_message_id().map_err(|error| error.to_string())?;
    let packet = json!({"id":id, "method":"Runtime.evaluate",
        "params":{"expression":expression,"returnByValue":true}});
    let (tx, rx) = mpsc::channel();
    probe.pending.lock().unwrap().insert(id, tx);
    let result = view
        .send_dev_tools_message(packet.to_string().as_bytes())
        .map_err(|error| error.to_string())
        .and_then(|_| rx.recv_timeout(timeout).map_err(|error| error.to_string()));
    probe.pending.lock().unwrap().remove(&id);
    let mut result: Value = serde_json::from_slice(&result?).map_err(|error| error.to_string())?;
    if result.get("exceptionDetails").is_some() {
        return Err("The workbench verification script failed".into());
    }
    Ok(result["result"]["value"].take())
}

#[cfg(test)]
#[test]
fn a_probe_only_completes_its_matching_request_once() {
    let probe = Probe::default();
    let (tx, rx) = mpsc::channel();
    probe.pending.lock().unwrap().insert(3, tx);
    let reply = |message_id, success| DevToolsProtocol::MethodResult {
        message_id,
        success,
        result: vec![42],
    };
    probe.receive(reply(8, true));
    assert!(rx.try_recv().is_err());
    probe.receive(reply(3, true));
    assert_eq!(rx.try_recv().unwrap(), vec![42]);
    probe.receive(reply(3, true));
    assert!(probe.pending.lock().unwrap().is_empty());
    let (tx, rx) = mpsc::channel();
    probe.pending.lock().unwrap().insert(4, tx);
    probe.receive(reply(4, false));
    assert_eq!(rx.try_recv(), Err(mpsc::TryRecvError::Disconnected));
}

/// Runs after the IPC handler has returned its response to Tauri.
pub fn finish_pending(app: &AppHandle) {
    let state = app.state::<Verification>();
    if state.pending_exit.swap(false, Ordering::SeqCst) {
        app.exit(state.exit_code.load(Ordering::SeqCst));
    }
}

#[tauri::command]
pub fn verification_enabled(state: State<'_, Verification>) -> bool {
    let enabled = state.enabled();
    if enabled {
        println!("workbench verification started");
    }
    enabled
}

#[tauri::command]
pub fn verification_engine_phase(state: State<'_, Verification>) -> Result<Option<String>, String> {
    if !state.enabled() {
        return Err("Workbench verification is disabled".into());
    }
    match state.engine_phase.as_deref() {
        None => Ok(None),
        Some("running" | "completed" | "review" | "notes" | "background") => {
            Ok(state.engine_phase.clone())
        }
        _ => Err("Invalid engine lifecycle verification phase".into()),
    }
}

#[tauri::command]
pub async fn verification_panel(
    webview: Webview,
    app: AppHandle,
    state: State<'_, Verification>,
    id: Option<String>,
) -> Result<Value, String> {
    crate::engine_connection::allow_workbench(&webview)?;
    if !state.enabled() {
        return Err("Workbench verification is disabled".into());
    }
    let Some(port) = std::env::var("MIXCAT_VERIFY_PANEL_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
    else {
        return Ok(Value::Null);
    };
    let Some(id) = id else {
        let session = state
            .report_path
            .as_ref()
            .and_then(|path| path.parent())
            .ok_or("Missing verification session")?;
        let root = session.join("workbench/项目 空间");
        let session_id = std::env::var("MIXCAT_VERIFY_AUDIO_SESSION")
            .map_err(|_| "Missing audio fixture session")?;
        let imported =
            crate::panels::files::import_attachment(&root, &root.join("sound.wav"), &session_id)?;
        return Ok(
            json!({"origin":format!("http://127.0.0.1:{port}"),"artifact":imported["mixcatAttachment"]["artifact_id"]}),
        );
    };
    if matches!(id.as_str(), "excalidraw" | "png" | "svg") {
        let root = state
            .report_path
            .as_ref()
            .and_then(|path| path.parent())
            .ok_or("Missing export fixture")?;
        let folder = root.join(".mixcat/canvases/exports");
        crate::panels::files::check_links(&folder)?;
        let found = std::fs::read_dir(folder)
            .into_iter()
            .flatten()
            .flatten()
            .any(|entry| {
                entry.path().extension().and_then(|ext| ext.to_str()) == Some(id.as_str())
                    && entry
                        .metadata()
                        .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 0)
            });
        let count = match id.as_str() {
            "excalidraw" => 1,
            "png" => 2,
            _ => 3,
        };
        return Ok(json!(
            found && state.exports.load(Ordering::SeqCst) >= count
        ));
    }
    let view = app
        .get_webview(&format!("panel-{id}"))
        .ok_or("Missing verification panel")?;
    // Check the fixture's sibling script or decoded media metadata inside the
    // native view. Only a boolean crosses the verification boundary.
    let value = tauri::async_runtime::spawn_blocking(move || {
        evaluate(
            &view,
            r#"(() => {
            const video = document.querySelector('video[controls]');
            if (!video) return document.body?.dataset.proof === 'Mixcat' || document.querySelector('audio[controls]')?.duration === 1;
            if (video.error) return 'media error ' + video.error.code + ' ' + video.canPlayType('video/mp4; codecs="avc1.42E01E"');
            if (video.paused) {video.muted = true; video.play().catch(()=>{});}
            return video.videoWidth > 0 && video.currentTime > 0.05 && video.readyState >= 2;
        })()"#,
            Duration::from_secs(2),
        )
    })
    .await
    .map_err(|_| "Panel probe failed")?;
    // Navigation can discard an in-flight evaluation. The caller polls
    // the same view until its document has loaded or the deadline expires.
    if let Ok(Value::String(error)) = &value {
        if error.starts_with("media error") {
            return Err(error.clone());
        }
    }
    Ok(json!(matches!(value, Ok(Value::Bool(true)))))
}

fn full_chromium_version(app: &AppHandle) -> Result<String, String> {
    let version = app.webview_version().map_err(|error| error.to_string())?;
    let parts: Vec<&str> = version.split('.').collect();
    if parts.len() != 4
        || parts
            .iter()
            .any(|part| part.is_empty() || part.parse::<u32>().is_err())
    {
        return Err(format!(
            "CEF runtime returned an incomplete Chromium version: {version}"
        ));
    }
    Ok(version)
}

#[tauri::command]
pub fn complete_verification(
    app: AppHandle,
    webview: Webview,
    state: State<'_, Verification>,
    report: Value,
) -> Result<(), String> {
    let path = state
        .report_path
        .as_ref()
        .ok_or("Workbench verification is disabled")?;
    if webview.label() != "main" {
        return Err("Only the workbench can complete this verification".into());
    }
    if state.completed.swap(true, Ordering::SeqCst) {
        return Err("Workbench verification already completed".into());
    }
    println!("workbench verification result received");
    let chromium = full_chromium_version(&app);
    let review_ok = if state.engine_phase.as_deref() == Some("review") {
        report["review"]["sessionScope"] == Value::Bool(true)
            && report["review"]["issueSessionScope"] == Value::Bool(true)
    } else {
        true
    };
    let ui_ok = report.get("ok") == Some(&Value::Bool(true))
        && report.get("workspace") == Some(&Value::Bool(true))
        && report.get("sidebar") == Some(&Value::Bool(true))
        && report.get("issueWorkspace") == Some(&Value::Bool(true))
        && report.get("editor") == Some(&Value::Bool(true))
        && report.get("text").and_then(Value::as_str) == Some(EXPECTED_TEXT)
        && review_ok;
    let version_error = chromium.as_ref().err().cloned();
    let receipt = json!({
        "ok": ui_ok && chromium.as_ref().is_ok_and(|version| report.get("chromiumVersion").and_then(Value::as_str) == Some(version.as_str())),
        "chromiumVersion": chromium.ok(),
        "chromiumVersionSource": "Chromium fullVersionList matched against the CEF binding version",
        "platform": std::env::consts::OS,
        "architecture": std::env::consts::ARCH,
        "enginePid": app.state::<crate::engine_connection::EngineConnection>().engine_pid(),
        "frontend": report,
        "versionError": version_error,
    });
    let body = serde_json::to_vec_pretty(&receipt).map_err(|error| error.to_string())?;
    let written = File::create(path).and_then(|mut file| {
        file.write_all(&body)?;
        file.sync_all()
    });
    if let Err(error) = written {
        eprintln!("Failed to write verification report: {error}");
        state.request_exit(1);
        return Err(error.to_string());
    }
    println!("workbench verification receipt saved");
    state.request_exit(0);
    Ok(())
}
