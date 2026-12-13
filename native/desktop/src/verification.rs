use serde_json::{json, Value};
use std::{
    fs::File,
    io::Write,
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicI32, Ordering},
};
use tauri::{AppHandle, Manager, State, Webview};

const EXPECTED_TEXT: &str = "Mixcat Rust 工作台输入验证";

pub struct Verification {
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
        Some("running" | "completed") => Ok(state.engine_phase.clone()),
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
        return Ok(
            json!({"origin":format!("http://127.0.0.1:{port}"),"artifact":std::env::var("MIXCAT_VERIFY_AUDIO").ok()}),
        );
    };
    if matches!(id.as_str(), "excalidraw" | "png" | "svg") {
        println!("workbench export {id}");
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
    println!("workbench panel probe");
    // Check the fixture's sibling script or decoded media metadata inside the
    // native view. Only a boolean crosses the verification boundary.
    let (tx, rx) = std::sync::mpsc::channel();
    view.eval_with_callback(
        r#"document.body?.dataset.proof === 'Mixcat' || document.querySelector('audio[controls]')?.duration === 1"#,
        move |result| { let _ = tx.send(result); },
    ).map_err(|error|error.to_string())?;
    let value = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(2))
    })
    .await
    .map_err(|_| "Panel probe failed")?
    .unwrap_or_default();
    Ok(json!(value == "true"))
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
    let ui_ok = report.get("ok") == Some(&Value::Bool(true))
        && report.get("canvas") == Some(&Value::Bool(true))
        && report.get("editor") == Some(&Value::Bool(true))
        && report.get("text").and_then(Value::as_str) == Some(EXPECTED_TEXT);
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
