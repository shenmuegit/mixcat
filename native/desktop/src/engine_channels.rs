use crate::{
    engine_connection::{allow_workbench, EngineConnection},
    workbench_protocol,
};
use serde_json::Value;
use std::time::Duration;
use tauri::{State, Webview};

async fn read(engine: EngineConnection, frame: Value, timeout: Duration) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || engine.native_request(frame, timeout))
        .await
        .map_err(|_| "工作台连接意外结束。".to_owned())?
}

#[tauri::command]
pub async fn engine_subscribe_feed(
    webview: Webview,
    state: State<'_, EngineConnection>,
    cursor: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let snapshot = read(
        state.inner().clone(),
        workbench_protocol::feed(cursor)?,
        Duration::from_secs(15),
    )
    .await?;
    if !snapshot.is_null()
        && (!snapshot["generation"].is_u64()
            || !snapshot["revision"].is_u64()
            || !snapshot["collections"].is_array())
    {
        return Err("引擎返回了无效的信息流更新。".into());
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn engine_channel(
    webview: Webview,
    state: State<'_, EngineConnection>,
    channel: String,
    input: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let timeout = if channel == "comfyWorkspace" && input["type"] == "layout" {
        Duration::from_secs(3600)
    } else {
        Duration::from_secs(120)
    };
    let frame = workbench_protocol::channel(&channel, input)?;
    read(state.inner().clone(), frame, timeout).await
}
