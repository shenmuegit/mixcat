use super::{
    coordinator::{id, Page, Surface},
    protocol::remote_capability,
};
use serde_json::Value;
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::Arc,
};
use tauri::{
    webview::{
        DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder,
    },
    AppHandle, LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl,
};
use tauri_runtime_cef::{FrameEventKind, RuntimeStyle, WebviewBuilderCefExt};
pub struct Browser {
    pub app: AppHandle,
}
fn linked(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) if crate::is_link(&meta) => {
                return Err("Comfy 浏览器目录不能经过目录链接。".into())
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}
fn directory(root: &Path, path: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute()
        || !path.is_absolute()
        || !path.starts_with(root)
        || path.components().any(|part| part == Component::ParentDir)
    {
        return Err("Comfy 浏览器目录必须位于项目内。".into());
    }
    let root_text = root
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_ascii_lowercase();
    if root_text.starts_with("c:") || root_text.starts_with(r"\\") {
        return Err("Comfy 浏览器目录必须位于本机非 C 盘项目内。".into());
    }
    linked(root)?;
    linked(path)?;
    fs::create_dir_all(path).map_err(|e| e.to_string())?;
    let resolved = path.canonicalize().map_err(|e| e.to_string())?;
    if !resolved.starts_with(root.canonicalize().map_err(|e| e.to_string())?) {
        return Err("Comfy 浏览器目录必须位于项目内。".into());
    }
    Ok(path.to_path_buf())
}
fn profile(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let path = directory(root, path)?;
    let mut directories = vec![path.clone()];
    while let Some(current) = directories.pop() {
        for entry in fs::read_dir(current).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            linked(&entry.path())?;
            if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                directories.push(entry.path());
            }
        }
    }
    Ok(path)
}
fn download(root: &Path, name: &str) -> Result<PathBuf, String> {
    let safe = name
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect::<String>();
    let safe = safe.trim().trim_end_matches(['.', ' ']);
    let safe = if safe.is_empty() { "download" } else { safe };
    let directory = directory(root, &root.join(".mixcat/downloads"))?;
    Ok(directory.join(format!(
        "{}-{}",
        id()?,
        safe.chars().take(200).collect::<String>()
    )))
}
impl Browser {
    fn view(&self, page: &Page) -> Result<Webview, String> {
        self.app
            .get_webview(&page.label)
            .ok_or_else(|| "Comfy 子视图已关闭。".into())
    }
}
impl Surface for Browser {
    fn open(&self, page: Arc<Page>) -> Result<(), String> {
        let profile = profile(&page.root, &page.browser)?;
        self.app
            .add_capability(remote_capability(&page.label, &page.origin)?.to_string())
            .map_err(|e| e.to_string())?;
        let script = format!(
            "(()=>{{ {}; MixcatComfyGuestBridge.installComfyGuest({}); }})()",
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../.runtime/native/comfy-guest.js"
            )),
            page.config()
        );
        let builder = WebviewBuilder::new(
            page.label.clone(),
            WebviewUrl::External(
                url::Url::parse(&format!("{}/system_stats", page.origin))
                    .map_err(|e| e.to_string())?,
            ),
        )
        .browser_runtime_style(RuntimeStyle::Alloy)
        .data_directory(profile)
        .focused(false)
        .devtools(false)
        .position(LogicalPosition::new(-10000., -10000.))
        .size(LogicalSize::new(1., 1.))
        .initialization_script(script)
        .on_navigation({
            let page = page.clone();
            move |url| url.origin().ascii_serialization() == page.origin && !page.input_blocked()
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load({
            let page = page.clone();
            move |_, load| {
                if load.event() == PageLoadEvent::Started {
                    page.navigation();
                }
            }
        })
        .on_frame_event({
            let page = page.clone();
            move |event| match event.kind {
                FrameEventKind::RendererTerminated => {
                    page.fail("Comfy 页面进程已退出，请重新打开画布。")
                }
                FrameEventKind::NavigationFailed { .. } if event.is_main => {
                    page.fail("Comfy 页面加载失败，请重新打开画布。")
                }
                _ => {}
            }
        })
        .on_download({
            let page = page.clone();
            move |_, event| match event {
                DownloadEvent::Requested { url, destination } => {
                    if url.origin().ascii_serialization() != page.origin {
                        return false;
                    }
                    let name = destination
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy();
                    match download(&page.root, &name) {
                        Ok(path) => {
                            *destination = path;
                            true
                        }
                        Err(_) => false,
                    }
                }
                _ => true,
            }
        })
        .on_permission_request({
            let page = page.clone();
            move |_, kind| {
                if page.input_blocked() {
                    return PermissionResponse::Deny;
                }
                let result = rfd::MessageDialog::new()
                    .set_title("ComfyUI 权限")
                    .set_description(format!("ComfyUI 请求 {kind} 权限"))
                    .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
                        "拒绝".into(),
                        "允许".into(),
                        "取消".into(),
                    ))
                    .show();
                if result == rfd::MessageDialogResult::Custom("允许".into())
                    && !page.input_blocked()
                {
                    PermissionResponse::Allow
                } else {
                    PermissionResponse::Deny
                }
            }
        });
        let window = self.app.get_window("main").ok_or("主工作台已关闭。")?;
        let view = window.add_child(builder).map_err(|e| e.to_string())?;
        if let Err(error) = view.hide() {
            let _ = view.close();
            return Err(error.to_string());
        }
        Ok(())
    }
    fn navigate(&self, page: &Page, path: &str) -> Result<(), String> {
        if path != "/" {
            return Err("Comfy 导航路径不正确。".into());
        }
        self.view(page)?
            .navigate(url::Url::parse(&format!("{}/", page.origin)).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())
    }
    fn deliver(&self, page: &Page, packet: &Value) -> Result<(), String> {
        let nonce = serde_json::to_string(&page.nonce).map_err(|e| e.to_string())?;
        let packet = serde_json::to_string(packet).map_err(|e| e.to_string())?;
        let script=format!("(()=>{{if(window.__mixcatComfyNativeDeliver?.({nonce},{packet})!==true){{void window.__TAURI_INTERNALS__.invoke('comfy_guest',{{payload:{{op:'page_error',nonce:{nonce},message:'Comfy 页面消息身份或状态已失效。'}}}});}}}})()");
        self.view(page)?.eval(script).map_err(|e| e.to_string())
    }
    fn present(&self, page: &Page, bounds: Option<Value>) -> Result<(), String> {
        let view = self.view(page)?;
        if let Some(bounds) = bounds {
            view.set_position(LogicalPosition::new(
                bounds["x"].as_f64().unwrap_or(0.),
                bounds["y"].as_f64().unwrap_or(0.),
            ))
            .map_err(|e| e.to_string())?;
            view.set_size(LogicalSize::new(
                bounds["width"].as_f64().unwrap_or(1.),
                bounds["height"].as_f64().unwrap_or(1.),
            ))
            .map_err(|e| e.to_string())?;
            view.show().map_err(|e| e.to_string())
        } else {
            view.hide().map_err(|e| e.to_string())
        }
    }
    fn close(&self, page: &Page) -> Result<(), String> {
        if let Some(view) = self.app.get_webview(&page.label) {
            view.close().map_err(|e| e.to_string())?
        }
        Ok(())
    }
    fn size(&self) -> Result<(f64, f64), String> {
        let window = self.app.get_window("main").ok_or("主工作台已关闭。")?;
        let size = window
            .inner_size()
            .map_err(|e| e.to_string())?
            .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
        Ok((size.width, size.height))
    }
}
