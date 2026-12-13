//! Explicit operator CLI operations share the ordinary engine and Comfy bridge.
mod model;
mod proof;
mod protocol;
mod vendor;
mod verify;
use crate::{comfy::ComfyDesktop, engine_connection::EngineConnection};
pub use protocol::{parse_args, Request};
use serde_json::{json, Value};
use std::{
    io::BufRead,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::AppHandle;
static IDS: AtomicU64 = AtomicU64::new(0);
pub(super) fn id() -> String {
    format!(
        "comfy-cli-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        IDS.fetch_add(1, Ordering::Relaxed)
    )
}
pub(super) fn native(
    engine: &EngineConnection,
    mut request: Value,
    timeout: Duration,
) -> Result<Value, String> {
    request["id"] = json!(id());
    engine.native_request(request, timeout)
}
pub(super) fn command(engine: &EngineConnection, command: Value) -> Result<Value, String> {
    native(
        engine,
        json!({"envelope":{"id":id(),"command":command}}),
        Duration::from_secs(90),
    )
}
pub(super) fn snapshot(engine: &EngineConnection, project: Option<&str>) -> Result<Value, String> {
    let mut command = json!({"type":"snapshot"});
    if let Some(project) = project {
        command["projectId"] = json!(project)
    }
    let result = native(
        engine,
        json!({"envelope":{"id":id(),"command":command}}),
        Duration::from_secs(30),
    )
    .map_err(|error| format!("Native Comfy engine request failed: {error}"))?;
    if !result["snapshot"]["projects"].is_array() {
        return Err("引擎没有返回有效项目快照。".into());
    }
    Ok(result["snapshot"].clone())
}
pub(super) fn workspace(
    engine: &EngineConnection,
    project: &str,
    request: Value,
) -> Result<Value, String> {
    native(
        engine,
        json!({"comfyWorkspace":{"type":"request","projectId":project,"request":request}}),
        Duration::from_secs(90),
    )
}
fn execute(
    app: &AppHandle,
    engine: &EngineConnection,
    bridge: &ComfyDesktop,
    request: Request,
) -> Result<Value, String> {
    let early = matches!(
        request,
        Request::Verify {
            early_exit: true,
            ..
        }
    );
    let timeout = Duration::from_secs(if early { 3 } else { 30 });
    bridge
        .wait_connected(timeout)
        .map_err(|error| format!("Native Comfy engine request failed: {error}"))?;
    if early {
        return Err("提前退出的引擎意外建立了连接。".into());
    }
    let mut catalog = snapshot(engine, None)?;
    if matches!(
        request,
        Request::Verify {
            native_only: false,
            ..
        }
    ) && protocol::project(&catalog, request.root()).is_err()
    {
        catalog = command(engine,json!({"type":"create_project","root":request.root(),"name":"原生工作流验证","template":"comfyui"}))?["snapshot"].clone();
    }
    let project = protocol::project(&catalog, request.root())?;
    let project_id = project["id"].as_str().ok_or("项目身份不正确。")?;
    let selected = snapshot(engine, Some(project_id))?;
    if selected["selected"]["project"]["id"] != project_id {
        return Err("无法选择目标 ComfyUI 项目。".into());
    }
    let mut scope = crate::workbench::ProjectScope::default();
    if !scope.accept_update(&selected, true) {
        return Err("无法建立维护项目范围。".into());
    }
    bridge.observe(&scope)?;
    match request {
        Request::Maintenance { root, mut input } => {
            input["projectId"] = json!(project_id);
            input["root"] = json!(root);
            native(
                engine,
                json!({"comfyMaintenance":input}),
                Duration::from_secs(900),
            )
        }
        Request::Verify {
            root, native_only, ..
        } => {
            let mut evidence = if native_only {
                json!({"realModel":false})
            } else {
                model::run(app, engine, &root, project_id)?
            };
            let video = verify::run(app, engine, project_id)?;
            for (key, value) in video.as_object().ok_or("原生视频证据不正确。")? {
                evidence[key] = value.clone();
            }
            if !native_only {
                if evidence["modelPassed"] != true || evidence["keyboardPassed"] != true {
                    return Err("真实模型或键盘验收门槛未通过。".into());
                }
                evidence["realModel"] = json!(true);
            }
            Ok(evidence)
        }
    }
}

pub fn start(
    app: AppHandle,
    engine: EngineConnection,
    bridge: Arc<ComfyDesktop>,
    request: Request,
    result: std::sync::mpsc::SyncSender<Result<Value, String>>,
) -> Result<(), String> {
    std::thread::Builder::new()
        .name("mixcat-comfy-cli".into())
        .spawn(move || {
            let outcome = execute(&app, &engine, &bridge, request);
            // Retry only the handoff. Replaying maintenance after a failed
            // shutdown could repeat a completed operation.
            while let Err(error) = bridge.prepare_shutdown().and_then(|_| bridge.disconnect()) {
                eprintln!("安全清理失败，维护宿主继续持有所有权。修复后输入 retry 重试：{error}");
                if !std::io::stdin()
                    .lock()
                    .lines()
                    .map_while(Result::ok)
                    .any(|line| line.trim() == "retry")
                {
                    return;
                }
            }
            let _ = result.send(outcome);
            app.exit(0);
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}
