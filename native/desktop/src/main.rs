#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod comfy;
mod engine_channels;
mod autostart;
mod engine_connection;
mod panels;
mod shell;
mod verification;
mod workbench;
mod workbench_protocol;

use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};
use tauri::Manager;
use tauri::{
    utils::config::AppDirectoriesOverride, webview::PageLoadEvent, RunEvent, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_runtime_cef::Cef;
#[cfg(windows)]
use tauri_runtime_cef::{RuntimeStyle, WebviewWindowBuilderCefExt};
use verification::Verification;

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn project_directory(root: &Path, path: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err("Mixcat runtime directories must be absolute".into());
    }
    let mut ancestor = Some(path);
    let mut existing_ancestor_checked = false;
    while let Some(current) = ancestor {
        if fs::symlink_metadata(current).is_ok_and(|entry| is_link(&entry)) {
            return Err("Mixcat runtime directories cannot use directory links".into());
        }
        if !existing_ancestor_checked && current.exists() {
            if !current.canonicalize()?.starts_with(root) {
                return Err("Mixcat runtime directory must be inside the workspace".into());
            }
            existing_ancestor_checked = true;
        }
        ancestor = current.parent();
    }
    fs::create_dir_all(path)?;
    let resolved = path.canonicalize()?;
    if !resolved.starts_with(root) {
        return Err("Mixcat runtime directory must be inside the workspace".into());
    }
    Ok(resolved)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let workspace = env::var_os("MIXCAT_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .canonicalize()?;
    #[cfg(windows)]
    if workspace
        .to_string_lossy()
        .to_ascii_lowercase()
        .starts_with(r"\\?\c:\")
        || workspace
            .to_string_lossy()
            .to_ascii_lowercase()
            .starts_with(r"c:\")
    {
        return Err("Mixcat workspace must be on a non-C drive".into());
    }
    let requested_profile = env::var_os("MIXCAT_CEF_PROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| workspace.join(".runtime/client/cef"));
    let profile = project_directory(&workspace, &requested_profile)?;
    let temporary = project_directory(&workspace, &profile.join("temporary"))?;
    for name in ["TEMP", "TMP", "TMPDIR"] {
        env::set_var(name, &temporary);
    }
    let app_data = project_directory(&workspace, &profile.join("application"))?;
    let report = match env::var_os("MIXCAT_VERIFY_REPORT") {
        Some(value) => {
            let path = PathBuf::from(value);
            if !path.is_absolute() {
                return Err("MIXCAT_VERIFY_REPORT must be an absolute path".into());
            }
            if fs::symlink_metadata(&path).is_ok_and(|entry| is_link(&entry)) {
                return Err("Verification report cannot use a file link".into());
            }
            let parent = path
                .parent()
                .ok_or("Verification report has no parent directory")?;
            let parent = project_directory(&workspace, parent)?;
            Some(
                parent.join(
                    path.file_name()
                        .ok_or("Verification report has no file name")?,
                ),
            )
        }
        None => None,
    };
    let download_root = report
        .as_deref()
        .and_then(Path::parent)
        .unwrap_or(&workspace)
        .to_path_buf();
    let verification = Verification::new(report);
    let checking = verification.enabled();
    let engine = if checking {
        let connection = engine_connection::EngineConnection::from_environment()?;
        if let Some(path) = env::var_os("MIXCAT_VERIFY_WORKBENCH") {
            let workbench = project_directory(&workspace, &PathBuf::from(path))?;
            let executable = PathBuf::from(
                env::var_os("MIXCAT_VERIFY_ENGINE_BINARY").ok_or("Missing lifecycle engine")?,
            )
            .canonicalize()?;
            let name = if cfg!(windows) {
                "mixcat-engine.exe"
            } else {
                "mixcat-engine"
            };
            if !executable.starts_with(&workspace)
                || executable.file_name() != Some(std::ffi::OsStr::new(name))
            {
                return Err("Verification engine must be in the project".into());
            }
            connection.discover(&workbench, executable)?
        } else {
            connection
        }
    } else {
        engine_connection::EngineConnection::from_workspace(&workspace)?
    };
    let mut context = tauri::generate_context!();
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(app_data));

    tauri::Builder::default()
        .runtime(
            Cef::default()
                .root_cache_path(&profile)
                .log_file(profile.join("cef.log")),
        )
        .manage(verification)
        .manage(shell::Shell::new(workspace, checking))
        .manage(engine)
        .manage(panels::PanelHost::default())
        .register_asynchronous_uri_scheme_protocol("mixcat-preview", panels::preview_protocol)
        .manage(std::sync::Mutex::new(workbench::Workbench::default()))
        .invoke_handler(tauri::generate_handler![
            verification::verification_enabled,
            verification::verification_engine_phase,
            verification::verification_panel,
            verification::complete_verification,
            engine_connection::engine_connected,
            engine_connection::engine_command,
            engine_connection::engine_inspect,
            engine_connection::engine_subscribe,
            engine_channels::engine_subscribe_feed,
            engine_channels::engine_channel,
            comfy::comfy_guest,
            shell::engine_autostart,
            shell::desktop_theme,
            shell::desktop_unsaved,
            shell::desktop_feed_unsaved,
            shell::desktop_external,
            shell::choose_directory,
            panels::panel_command,
            panels::choose_panel_file,
            panels::choose_attachments,
            panels::preview_attachment,
        ])
        .setup(move |app| {
            let bridge = comfy::desktop(
                app.handle().clone(),
                app.state::<engine_connection::EngineConnection>()
                    .inner()
                    .clone(),
            );
            app.manage(bridge.clone());
            if !checking {
                shell::install(app)?;
                bridge.start()?;
            }
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Mixcat")
                    .inner_size(1460.0, 960.0)
                    .min_inner_size(1100.0, 720.0)
                    .data_directory(profile.join("workbench"))
                    .use_https_scheme(true)
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .on_download(move |view, event| {
                        if checking
                            && matches!(
                                &event,
                                tauri::webview::DownloadEvent::Finished { success: true, .. }
                            )
                        {
                            view.state::<verification::Verification>().export_finished();
                        }
                        if let tauri::webview::DownloadEvent::Requested { destination, .. } = event
                        {
                            let Ok(target) = panels::files::download_target(
                                &download_root,
                                ".mixcat/canvases/exports",
                                destination,
                            ) else {
                                return false;
                            };
                            *destination = target;
                        }
                        true
                    })
                    .on_navigation(|url| {
                        url.scheme() == "https" && url.host_str() == Some("tauri.localhost")
                    })
                    .on_page_load(move |view, page| {
                        if page.event() == PageLoadEvent::Started {
                            let app = view.app_handle();
                            if let Err(error) = app.state::<panels::PanelHost>().unbind(app) {
                                eprintln!("Could not reset panel bindings: {error}");
                            }
                        }
                        if page.event() == PageLoadEvent::Finished
                            && page.url().host_str() == Some("tauri.localhost")
                        {
                            println!("workbench page loaded");
                        }
                    });
            // The bundled workbench is an application-owned view. Chrome style
            // adds a BrowserWindowFeatures hierarchy whose tab-drag service can
            // outlive Chromium 154's global manager during Windows shutdown.
            #[cfg(windows)]
            let window = window.browser_runtime_style(RuntimeStyle::Alloy);
            window.build()?;
            println!("desktop ready");
            Ok(())
        })
        .build(context)?
        .run(|app, event| {
            shell::handle_event(app, &event);
            if matches!(event, RunEvent::MainEventsCleared) {
                verification::finish_pending(app);
            }
        });
    Ok(())
}

#[tauri_runtime_cef::cef_entry_point]
fn main() {
    if let Err(error) = run() {
        eprintln!("Mixcat failed to start: {error}");
        std::process::exit(1);
    }
}
