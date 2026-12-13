use crate::{
    comfy::ComfyDesktop,
    engine_connection::{allow_workbench, EngineConnection},
    panels::PanelHost,
    workbench::Workbench,
};
use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    window::Color,
    App, AppHandle, Manager, RunEvent, State, Theme, Webview, WindowEvent,
};

#[tauri::command]
pub async fn engine_autostart(
    webview: Webview,
    shell: State<'_, Shell>,
    enabled: Option<bool>,
) -> Result<bool, String> {
    allow_workbench(&webview)?;
    if shell.checking {
        return Err("验证工作台不能更改系统登录设置。".into());
    }
    let root = shell.root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let binary = std::env::current_exe().map_err(|e| e.to_string())?;
        let login = crate::autostart::Login::for_desktop(root, &binary)?;
        let system = crate::autostart::system()?;
        match enabled {
            None => login.enabled(&system),
            Some(value) => login.set(&system, value),
        }
    })
    .await
    .map_err(|_| "无法读取或更改登录启动设置。".to_string())?
}

pub struct Shell {
    root: PathBuf,
    checking: bool,
    exports: AtomicUsize,
    quitting: AtomicBool,
    ready: AtomicBool,
}
impl Shell {
    pub fn start_export(&self) -> bool {
        self.exports.fetch_add(1, Ordering::SeqCst);
        if self.quitting.load(Ordering::SeqCst) {
            self.finish_export();
            return false;
        }
        true
    }
    pub fn finish_export(&self) {
        let _ = self
            .exports
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |count| {
                count.checked_sub(1)
            });
    }
    fn check_exports(&self) -> Result<(), String> {
        if self.exports.load(Ordering::SeqCst) > 0 {
            return Err("正在导出画布文件，请在保存完成后退出。".into());
        }
        Ok(())
    }
    pub fn new(root: PathBuf, checking: bool) -> Self {
        Self {
            root,
            checking,
            exports: 0.into(),
            quitting: false.into(),
            ready: false.into(),
        }
    }
}
fn link(text: &str, login: bool) -> Result<url::Url, String> {
    if text.encode_utf16().count() > 8192 {
        return Err("链接格式不正确。".into());
    }
    let url = url::Url::parse(text).map_err(|_| "链接格式不正确。")?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err("只能打开 HTTP 或 HTTPS 链接。".into());
    }
    if login
        && (url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || !matches!(
                url.host_str(),
                Some("auth.openai.com" | "auth0.openai.com" | "chatgpt.com" | "openai.com")
            ))
    {
        return Err("Codex 返回了不受支持的登录地址。".into());
    }
    Ok(url)
}

fn open_link(url: &url::Url) -> Result<(), String> {
    #[cfg(windows)]
    let opened = {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let address = url.as_str().encode_utf16().chain([0]).collect::<Vec<_>>();
        let verb = "open".encode_utf16().chain([0]).collect::<Vec<_>>();
        // The validated URL and verb remain alive during this synchronous call.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                address.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        (result as isize) > 32
    };
    #[cfg(target_os = "macos")]
    let opened = std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .status()
        .is_ok_and(|status| status.success());
    if !opened {
        return Err("无法打开浏览器，请重试。".into());
    }
    Ok(())
}

pub fn login(result: &mut Value, engine: &EngineConnection) -> Result<(), String> {
    let Some(address) = result
        .as_object_mut()
        .and_then(|reply| reply.shift_remove("authUrl"))
    else {
        return Ok(());
    };
    if link(address.as_str().unwrap_or(""), true)
        .and_then(|url| open_link(&url))
        .is_ok()
    {
        return Ok(());
    }
    if let Some(original) = result["snapshot"]["account"]["login"]["requestId"].as_str() {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
        let id = format!("cancel-{:032x}", u128::from_ne_bytes(bytes));
        let _=engine.native_request(json!({"id":id,"envelope":{"id":id,"command":{"type":"cancel_account_login","requestId":original}}}),Duration::from_secs(4));
    }
    Err("无法打开 Codex 授权页面，请重试。".into())
}

#[tauri::command]
pub async fn desktop_external(webview: Webview, url: String) -> Result<(), String> {
    allow_workbench(&webview)?;
    open_link(&link(&url, false)?)
}
#[tauri::command]
pub async fn desktop_theme(webview: Webview, app: AppHandle, theme: String) -> Result<(), String> {
    allow_workbench(&webview)?;
    let (native, color) = match theme.as_str() {
        "violet" => (Theme::Dark, Color(33, 27, 70, 255)),
        "dark" => (Theme::Dark, Color(20, 20, 21, 255)),
        "light" => (Theme::Light, Color(250, 250, 250, 255)),
        _ => return Err("主题格式不正确。".into()),
    };
    let window = app.get_webview_window("main").ok_or("工作台已关闭。")?;
    window.set_theme(Some(native)).map_err(|e| e.to_string())?;
    window
        .set_background_color(Some(color))
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn desktop_unsaved(
    webview: Webview,
    state: State<'_, Mutex<Workbench>>,
    project_id: String,
    dirty: bool,
) -> Result<(), String> {
    allow_workbench(&webview)?;
    state
        .lock()
        .map_err(|_| "工作台已关闭。")?
        .dirty(&project_id, dirty)
}
#[tauri::command]
pub async fn desktop_feed_unsaved(
    webview: Webview,
    state: State<'_, Mutex<Workbench>>,
    dirty: bool,
) -> Result<(), String> {
    allow_workbench(&webview)?;
    state.lock().map_err(|_| "工作台已关闭。")?.feed_unsaved = dirty;
    Ok(())
}

fn project_directory(path: &Path) -> Result<String, String> {
    if !path.is_absolute()
        || !path.is_dir()
        || path.ancestors().any(|p| {
            std::fs::symlink_metadata(p).map_or(true, |metadata| super::is_link(&metadata))
        })
    {
        return Err("请选择本机项目文件夹，不能使用目录链接。".into());
    }
    let canonical = path.canonicalize().map_err(|e| e.to_string())?;
    let path = canonical.to_str().ok_or("项目目录格式不正确。")?;
    #[cfg(windows)]
    let path = path.trim_start_matches(r"\\?\");
    if path.to_ascii_lowercase().starts_with("c:") || path.starts_with(r"\\") {
        return Err("请选择非 C 盘的本地项目目录。".into());
    }
    Ok(path.to_string())
}
fn hide_views(app: &AppHandle) -> Result<(), String> {
    app.state::<PanelHost>().hide(app)?;
    if let Some(comfy) = app.try_state::<Arc<ComfyDesktop>>() {
        comfy.hide_all()?
    }
    Ok(())
}
#[tauri::command]
pub async fn choose_directory(webview: Webview, app: AppHandle) -> Result<Option<String>, String> {
    allow_workbench(&webview)?;
    hide_views(&app)?;
    let root = app.state::<Shell>().root.clone();
    tauri::async_runtime::spawn_blocking(move || {
        FileDialog::new()
            .set_title("选择项目目录")
            .set_directory(root)
            .pick_folder()
            .as_deref()
            .map(project_directory)
            .transpose()
    })
    .await
    .map_err(|_| "无法打开目录选择器。".to_string())?
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
pub fn install(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开工作台", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "quit", "退出 Mixcat", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &exit])?;
    let mut tray = TrayIconBuilder::new()
        .tooltip("Mixcat · 本地会话工作台")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show(app),
            "quit" => request_exit(app),
            _ => {}
        })
        .on_tray_icon_event(|icon, event| {
            if matches!(event, TrayIconEvent::DoubleClick { .. }) {
                show(icon.app_handle())
            }
        });
    if let Some(image) = app.default_window_icon() {
        tray = tray.icon(image.clone())
    }
    tray.build(app)?;
    Ok(())
}
fn prepare_exit(app: &AppHandle) -> Result<bool, String> {
    app.state::<Shell>().check_exports()?;
    let dirty = app
        .state::<Mutex<Workbench>>()
        .lock()
        .map_err(|_| "无法核对未保存的输入。")?
        .has_unsaved();
    if dirty {
        let discard = "放弃输入并退出";
        let choice = MessageDialog::new()
            .set_title("有未保存的输入")
            .set_description("退出会放弃当前尚未保存的输入。")
            .set_buttons(MessageButtons::OkCancelCustom(
                "继续编辑".into(),
                discard.into(),
            ))
            .show();
        if choice != MessageDialogResult::Custom(discard.into()) {
            return Ok(false);
        }
    }
    let bridge = app.state::<Arc<ComfyDesktop>>();
    bridge.prepare_shutdown()?;
    app.state::<PanelHost>().close(app)?;
    bridge.disconnect()?;
    Ok(true)
}
fn request_exit(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Shell>();
        match prepare_exit(&app) {
            Ok(true) => {
                state.ready.store(true, Ordering::Release);
                app.exit(0);
                return;
            }
            Ok(false) => show(&app),
            Err(message) => {
                show(&app);
                MessageDialog::new()
                    .set_title("暂时无法退出 Mixcat")
                    .set_description(message)
                    .show();
            }
        }
        state.quitting.store(false, Ordering::Release);
    });
}

pub fn handle_event(app: &AppHandle, event: &RunEvent) {
    let Some(shell) = app.try_state::<Shell>() else {
        return;
    };
    if shell.checking || shell.ready.load(Ordering::Acquire) {
        return;
    }
    match event {
        RunEvent::ExitRequested { api, .. } => {
            api.prevent_exit();
            request_exit(app);
        }
        RunEvent::WindowEvent { label, event, .. } if label == "main" => match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            WindowEvent::Resized(_) => {
                let _ = hide_views(app);
            }
            _ => {}
        },
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show(app),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_canvas_export_must_reach_its_cef_completion_before_quitting() {
        let shell = super::Shell::new(Default::default(), false);
        assert!(shell.start_export());
        assert!(shell.check_exports().is_err());
        shell.finish_export();
        shell.check_exports().unwrap();
        shell
            .quitting
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(!shell.start_export());
        shell.check_exports().unwrap();
    }
    #[test]
    fn login_and_external_links_keep_distinct_scopes() {
        for link in [
            "https://auth.openai.com/login",
            "https://auth0.openai.com/",
            "https://chatgpt.com/a",
            "https://openai.com",
        ] {
            assert!(super::link(link, true).is_ok());
        }
        for link in [
            "http://auth.openai.com",
            "https://user@auth.openai.com",
            "https://auth.openai.com.example.org",
            "https://auth.openai.com:8443",
        ] {
            assert!(super::link(link, true).is_err());
        }
        assert!(super::link("http://example.invalid/a", false).is_ok());
        for link in [
            "file:///somewhere",
            "javascript:alert(1)",
            "about:blank",
            "invalid",
        ] {
            assert!(super::link(link, false).is_err());
        }
    }
}
