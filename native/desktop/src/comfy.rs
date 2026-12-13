//! The Comfy page has one narrow capability. Engine transport stays native-only.
mod browser;
mod coordinator;
mod protocol;
use crate::engine_connection::EngineConnection;
use serde_json::Value;
use std::sync::Arc;
use tauri::{AppHandle, State, Webview};

pub use coordinator::Coordinator as ComfyDesktop;

pub fn desktop(app: AppHandle, engine: EngineConnection) -> Arc<ComfyDesktop> {
    ComfyDesktop::new(
        Arc::new(move |request, timeout| engine.native_request(request, timeout)),
        Arc::new(browser::Browser { app }),
    )
}
#[tauri::command]
pub async fn comfy_guest(
    webview: Webview,
    desktop: State<'_, Arc<ComfyDesktop>>,
    payload: Value,
) -> Result<Value, String> {
    let coordinator = desktop.inner().clone();
    let label = webview.label().to_owned();
    let url = webview.url().map_err(|e| e.to_string())?.to_string();
    tauri::async_runtime::spawn_blocking(move || coordinator.guest(&label, &url, payload))
        .await
        .map_err(|e| e.to_string())?
}
