use super::{
    files,
    model::{Effect, Entry, Model, Port},
    policy, preview, PanelHost,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};
use tauri::{
    webview::{
        DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder,
    },
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl,
};
use tauri_runtime_cef::{FrameEventKind, RuntimeStyle, WebviewBuilderCefExt};

pub type Views = Mutex<HashMap<String, Webview>>;
pub type Permissions = Mutex<HashSet<(PathBuf, String, String)>>;
pub struct NativePort {
    pub app: AppHandle,
    pub host: PanelHost,
}
impl Port for NativePort {
    fn size(&self) -> Result<(u32, u32), String> {
        let window = self.app.get_window("main").ok_or("主工作台已关闭。")?;
        let size = window
            .inner_size()
            .map_err(|error| error.to_string())?
            .to_logical::<u32>(window.scale_factor().map_err(|error| error.to_string())?);
        Ok((size.width, size.height))
    }
    fn notify(&self, snapshot: &Value) {
        notify(&self.app, snapshot);
    }
    fn effect(&self, effect: Effect) -> Result<(), String> {
        // add_child waits for CEF's UI thread. Window resize/close callbacks
        // must never wait on a mutex held across that request.
        if let Effect::Open(entry) = effect {
            return self.open(entry);
        }
        let _operation = self
            .host
            .operations
            .lock()
            .map_err(|_| "面板操作不可用。")?;
        match effect {
            Effect::Open(_) => unreachable!(),
            Effect::Close(label) => {
                let view = self
                    .host
                    .views
                    .lock()
                    .map_err(|_| "面板状态不可用。")?
                    .remove(&label);
                if let Some(view) = view {
                    view.close().map_err(|error| error.to_string())?;
                }
                Ok(())
            }
            Effect::Present { label, .. } => {
                // Native creation and snapshot observation can run concurrently.
                // Resolve presentation again while serializing native effects,
                // so a delayed command cannot reveal a background project.
                let bounds = self
                    .host
                    .inner
                    .lock()
                    .map_err(|_| "面板状态不可用。")?
                    .present()
                    .into_iter()
                    .find_map(|effect| match effect {
                        Effect::Present {
                            label: current,
                            bounds,
                        } if current == label => Some(bounds),
                        _ => None,
                    })
                    .flatten();
                let view = self
                    .host
                    .views
                    .lock()
                    .map_err(|_| "面板状态不可用。")?
                    .get(&label)
                    .cloned();
                if let Some(view) = view {
                    if let Some(bounds) = bounds {
                        view.set_position(LogicalPosition::new(
                            bounds["x"].as_f64().unwrap_or(0.0),
                            bounds["y"].as_f64().unwrap_or(0.0),
                        ))
                        .map_err(|error| error.to_string())?;
                        view.set_size(LogicalSize::new(
                            bounds["width"].as_f64().unwrap_or(0.0),
                            bounds["height"].as_f64().unwrap_or(0.0),
                        ))
                        .map_err(|error| error.to_string())?;
                        view.show().map_err(|error| error.to_string())?;
                    } else {
                        view.hide().map_err(|error| error.to_string())?;
                    }
                }
                Ok(())
            }
            Effect::Navigate { label, url, action } => {
                let view = self
                    .host
                    .views
                    .lock()
                    .map_err(|_| "面板状态不可用。")?
                    .get(&label)
                    .cloned()
                    .ok_or("面板已关闭。")?;
                if let Some(url) = url {
                    view.navigate(url::Url::parse(&url).map_err(|error| error.to_string())?)
                        .map_err(|error| error.to_string())?;
                } else {
                    match action.as_deref() {
                        Some("back") => view.go_back(),
                        Some("forward") => view.go_forward(),
                        Some("reload") => view.reload(),
                        _ => Ok(()),
                    }
                    .map_err(|error| error.to_string())?;
                }
                Ok(())
            }
        }
    }
}
fn notify(app: &AppHandle, snapshot: &Value) {
    let _ = app.emit_to(
        tauri::EventTarget::webview("main"),
        "mixcat-panels",
        snapshot,
    );
}
fn current_entry(model: &Weak<Mutex<Model>>, id: &str) -> Option<Entry> {
    let state = model.upgrade()?;
    let state = state.lock().ok()?;
    if state.closed {
        None
    } else {
        state.entry(id).cloned()
    }
}
fn update(model: &Weak<Mutex<Model>>, id: &str, view: &Webview, patch: Value) {
    let Some(model) = model.upgrade() else {
        return;
    };
    let Ok(mut state) = model.lock() else {
        return;
    };
    let Some(entry) = state.entry_mut(id) else {
        return;
    };
    if entry.label != view.label() {
        return;
    }
    for (key, value) in patch.as_object().unwrap() {
        if value.is_null() {
            entry.panel.as_object_mut().unwrap().shift_remove(key);
        } else {
            entry.panel[key] = value.clone();
        }
    }
    let project = entry.panel["projectId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let session = entry.panel["sessionId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let snapshot = state.snapshot(&project, &session);
    drop(state);
    notify(view.app_handle(), &snapshot);
}
fn history(model: Weak<Mutex<Model>>, id: String, view: Webview) {
    // CEF callbacks run on its UI thread. These getters wait for that thread,
    // so query them only after returning from the callback.
    tauri::async_runtime::spawn_blocking(move || {
        if current_entry(&model, &id).is_none() {
            return;
        }
        if let (Ok(back), Ok(forward)) = (view.can_go_back(), view.can_go_forward()) {
            update(
                &model,
                &id,
                &view,
                json!({"canGoBack":back,"canGoForward":forward}),
            );
        }
    });
}
fn check_profile(path: &Path) -> Result<(), String> {
    let mut directories = vec![path.to_path_buf()];
    while let Some(directory) = directories.pop() {
        files::check_links(&directory)?;
        for child in std::fs::read_dir(directory).map_err(|error| error.to_string())? {
            let child = child.map_err(|error| error.to_string())?;
            files::check_links(&child.path())?;
            if child
                .file_type()
                .map_err(|error| error.to_string())?
                .is_dir()
            {
                directories.push(child.path());
            }
        }
    }
    Ok(())
}
fn navigation(entry: &Entry, url: &url::Url) -> bool {
    if entry.panel["kind"] == "file" {
        preview::allowed(entry, &entry.label, url.as_str())
    } else {
        policy::panel_url(&json!(url.as_str())).is_ok()
    }
}
impl NativePort {
    fn open(&self, entry: Entry) -> Result<(), String> {
        let id = entry.panel["id"]
            .as_str()
            .ok_or("面板编号不正确。")?
            .to_owned();
        let file = entry.panel["kind"] == "file";
        let profile = files::directory(
            &entry.root,
            if file {
                ".mixcat/previews"
            } else {
                ".mixcat/browser"
            },
        )?;
        check_profile(&profile)?;
        let mut player = None;
        let target = if file {
            let path = Path::new(entry.panel["path"].as_str().ok_or("文件路径不正确。")?);
            let name = percent_encoding::utf8_percent_encode(
                &path.file_name().unwrap_or_default().to_string_lossy(),
                percent_encoding::NON_ALPHANUMERIC,
            )
            .to_string();
            let uri = format!("{}/{id}/{name}", preview::ORIGIN);
            if policy::preview_type(path.to_str().unwrap_or_default())
                .is_some_and(|mime| mime.starts_with("audio/") || mime.starts_with("video/"))
            {
                // Keep the player and its byte ranges on the same origin. A
                // project document never needs a local network permission.
                let (stream, _) = self.host.media_url(&id, &uri)?;
                let page = format!("{stream}?player");
                player = Some(page.clone());
                page
            } else {
                uri
            }
        } else {
            entry.panel["url"]
                .as_str()
                .ok_or("网页地址不正确。")?
                .into()
        };
        let model = Arc::downgrade(&self.host.inner);
        let views = Arc::downgrade(&self.host.views);
        let permissions = self.host.permissions.clone();
        let builder = WebviewBuilder::new(
            entry.label.clone(),
            WebviewUrl::External(url::Url::parse(&target).map_err(|error| error.to_string())?),
        )
        .browser_runtime_style(RuntimeStyle::Alloy)
        .use_https_scheme(false)
        .data_directory(profile)
        .focused(false)
        .devtools(false)
        .position(LogicalPosition::new(-10000.0, -10000.0))
        .size(LogicalSize::new(1.0, 1.0))
        .on_navigation({
            let model = model.clone();
            let id = id.clone();
            move |url| {
                current_entry(&model, &id).is_some_and(|entry| match &player {
                    Some(target) => url.as_str() == target,
                    None => navigation(&entry, url),
                })
            }
        })
        .on_new_window({
            let model = model.clone();
            let views = views.clone();
            let id = id.clone();
            move |url, _| {
                if let Some(entry) =
                    current_entry(&model, &id).filter(|entry| navigation(entry, &url))
                {
                    let view = views
                        .upgrade()
                        .and_then(|views| views.lock().ok()?.get(&entry.label).cloned());
                    if let Some(view) = view {
                        let _ = view.navigate(url);
                    }
                }
                NewWindowResponse::Deny
            }
        })
        .on_document_title_changed({
            let model = model.clone();
            let id = id.clone();
            move |view, title| {
                if !file {
                    update(&model, &id, &view, json!({"title":title}));
                }
            }
        })
        .on_page_load({
            let model = model.clone();
            let id = id.clone();
            move |view, page| {
                let loading = page.event() == PageLoadEvent::Started;
                let mut patch = json!({"loading":loading});
                if loading {
                    patch["error"] = Value::Null;
                }
                if !file && policy::panel_url(&json!(page.url().as_str())).is_ok() {
                    patch["url"] = json!(page.url().as_str());
                }
                update(&model, &id, &view, patch);
                history(model.clone(), id.clone(), view);
            }
        })
        .on_frame_event({
            let model = model.clone();
            let views = views.clone();
            let id = id.clone();
            move |event| {
                let Some(entry) = current_entry(&model, &id) else {
                    return;
                };
                let Some(view) = views
                    .upgrade()
                    .and_then(|views| views.lock().ok()?.get(&entry.label).cloned())
                else {
                    return;
                };
                let patch = match event.kind {
                    FrameEventKind::RendererTerminated => {
                        Some(json!({"loading":false,"error":"页面进程已退出。"}))
                    }
                    FrameEventKind::LoadingStateChanged { is_loading } => {
                        Some(json!({"loading":is_loading}))
                    }
                    FrameEventKind::AddressChanged { url }
                        if event.is_main && !file && navigation(&entry, &url) =>
                    {
                        Some(json!({"url":url.as_str()}))
                    }
                    FrameEventKind::NavigationFailed { url }
                        if event.is_main && (!file && entry.panel["url"] == url.as_str()) =>
                    {
                        Some(json!({"loading":false,"error":"页面加载失败。"}))
                    }
                    _ => None,
                };
                if let Some(patch) = patch {
                    update(&model, &id, &view, patch);
                    history(model.clone(), id.clone(), view);
                }
            }
        })
        .on_download({
            let model = model.clone();
            let id = id.clone();
            move |_, event| {
                let Some(entry) = current_entry(&model, &id) else {
                    return false;
                };
                match event {
                    DownloadEvent::Requested { destination, .. } => {
                        match files::download_target(&entry.root, ".mixcat/downloads", destination)
                        {
                            Ok(path) => {
                                *destination = path;
                                true
                            }
                            Err(_) => false,
                        }
                    }
                    _ => true,
                }
            }
        })
        .on_permission_request({
            let model = model.clone();
            let id = id.clone();
            move |_, kind| {
                let Some(current) =
                    current_entry(&model, &id).filter(|entry| entry.panel["kind"] == "browser")
                else {
                    return PermissionResponse::Deny;
                };
                let Some(origin) = current.panel["url"]
                    .as_str()
                    .and_then(|url| url::Url::parse(url).ok())
                    .map(|url| url.origin().ascii_serialization())
                else {
                    return PermissionResponse::Deny;
                };
                let key = (current.root.clone(), origin.clone(), kind.to_string());
                if permissions
                    .lock()
                    .is_ok_and(|permissions| permissions.contains(&key))
                {
                    return PermissionResponse::Allow;
                }
                let answer = rfd::MessageDialog::new()
                    .set_title("网页权限")
                    .set_description(format!("{origin} 面板中的网页内容请求 {kind} 权限"))
                    .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
                        "拒绝".into(),
                        "允许".into(),
                        "取消".into(),
                    ))
                    .show();
                let same = current_entry(&model, &id).is_some_and(|entry| {
                    entry.root == current.root
                        && entry.panel["url"]
                            .as_str()
                            .and_then(|url| url::Url::parse(url).ok())
                            .is_some_and(|url| url.origin().ascii_serialization() == origin)
                });
                if same && answer == rfd::MessageDialogResult::Custom("允许".into()) {
                    if let Ok(mut permissions) = permissions.lock() {
                        permissions.insert(key);
                    }
                    PermissionResponse::Allow
                } else {
                    PermissionResponse::Deny
                }
            }
        });
        let window = self.app.get_window("main").ok_or("主工作台已关闭。")?;
        let view = window
            .add_child(builder)
            .map_err(|error| error.to_string())?;
        if let Err(error) = view.hide() {
            let _ = view.close();
            return Err(error.to_string());
        }
        // A snapshot can invalidate the session while native creation is pending.
        let stored = {
            let state = self.host.inner.lock().map_err(|_| "面板状态不可用。")?;
            if state.closed || state.entry(&id).is_none() {
                false
            } else {
                self.host
                    .views
                    .lock()
                    .map_err(|_| "面板状态不可用。")?
                    .insert(entry.label, view.clone());
                true
            }
        };
        if !stored {
            let _ = view.close();
            return Err("面板所属会话已关闭。".into());
        }
        Ok(())
    }
}
