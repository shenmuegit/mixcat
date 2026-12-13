#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod comfy;
mod engine_channels;
mod engine_connection;
mod launch;
mod maintenance;
mod panels;
mod review;
mod shell;
mod verification;
mod workbench;
mod workbench_protocol;

use std::io::Write;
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
    // Chromium appends paths like /LOCK. Windows verbatim paths reject '/'.
    Ok(dunce::simplified(&resolved).to_owned())
}

#[cfg(all(windows, test))]
#[test]
fn chromium_can_open_its_database_lock_with_forward_slashes() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .canonicalize()
        .unwrap();
    let directory = project_directory(
        &root,
        &root.join(format!(".runtime/cef-path-{}", std::process::id())),
    )
    .unwrap();
    let file = format!("{}/LOCK", directory.display());
    let lock = fs::File::create_new(&file).unwrap();
    drop(lock);
    fs::remove_file(file).unwrap();
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1).collect::<Vec<_>>();
    let selected = launch::take_root(&mut args, env::var_os("MIXCAT_ROOT"))?;
    let workspace = match selected {
        Some(path) => path,
        None => {
            let Some(path) = rfd::FileDialog::new()
                .set_title("选择 Mixcat 工作台目录")
                .pick_folder()
            else {
                return Ok(());
            };
            launch::take_root(&mut Vec::new(), Some(path.into_os_string()))?
                .ok_or("请选择工作台目录。")?
        }
    };
    panels::files::check_links(&workspace)?;
    let workspace = workspace.canonicalize()?;
    if !workspace.is_dir() {
        return Err("工作台目录不可用。".into());
    }
    if args.first().and_then(|s| s.to_str()) == Some("--boardui-review") {
        return review::run(
            &workspace,
            args.get(1)
                .and_then(|s| s.to_str())
                .ok_or("缺少评审构建编号。")?,
        );
    }
    let operator = maintenance::parse_args(&args)?;
    let cli = operator.is_some();
    let (report_cli, outcome) = std::sync::mpsc::sync_channel(1);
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
    if checking && operator.is_some() {
        return Err("维护命令不能与验证工作台同时运行。".into());
    }
    let mut ready_log = None;
    // Maintenance and the interactive desktop both own a canvas bridge. A
    // maintenance session cannot take over a running workbench's connection.
    let _owner = if checking {
        None
    } else {
        let folder = project_directory(&workspace, &workspace.join(".runtime/client/desktop"))?;
        let path = folder.join("workbench.lock");
        panels::files::check_links(&path)?;
        let owner = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        owner
            .try_lock()
            .map_err(|_| "Mixcat 工作台正在使用，请先从托盘退出工作台。")?;
        if operator.is_none() {
            let logs = project_directory(&workspace, &folder.join("logs"))?;
            let log = logs.join("desktop.log");
            panels::files::check_links(&log)?;
            ready_log = Some(fs::OpenOptions::new().append(true).create(true).open(log)?);
        }
        Some(owner)
    };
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
    } else if matches!(
        &operator,
        Some(maintenance::Request::Verify {
            early_exit: true,
            ..
        })
    ) {
        engine_connection::EngineConnection::from_environment()?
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
        .manage(shell::Shell::new(workspace, checking || operator.is_some()))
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
            if let Some(request) = operator {
                tauri::window::WindowBuilder::new(app, "main")
                    .title("Mixcat · ComfyUI")
                    .inner_size(1460.0, 960.0)
                    .visible(request.verification())
                    .build()?;
                bridge.start()?;
                let engine = app
                    .state::<engine_connection::EngineConnection>()
                    .inner()
                    .clone();
                maintenance::start(app.handle().clone(), engine, bridge, request, report_cli)?;
                return Ok(());
            }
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
                        if let tauri::webview::DownloadEvent::Finished { success, .. } = &event {
                            view.state::<shell::Shell>().finish_export();
                            if checking && *success {
                                view.state::<verification::Verification>().export_finished();
                            }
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
                            if !view.state::<shell::Shell>().start_export() {
                                return false;
                            }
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
            if let Some(mut file) = ready_log {
                writeln!(
                    file,
                    "{} desktop ready pid={} chromium={}",
                    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    std::process::id(),
                    app.handle().webview_version()?
                )?;
                file.flush()?;
            }
            println!("desktop ready");
            Ok(())
        })
        .build(context)?
        .run_return(move |app, event| {
            // CEF asks to close the empty CLI window as soon as the last
            // guest closes. Allow the handoff to finish before app.exit().
            if cli {
                if let RunEvent::WindowEvent {
                    event: tauri::WindowEvent::CloseRequested { api, .. },
                    ..
                } = &event
                {
                    if app.webviews().is_empty() {
                        api.prevent_close();
                    }
                }
            }
            shell::handle_event(app, &event);
            if matches!(event, RunEvent::MainEventsCleared) {
                verification::finish_pending(app);
            }
        });
    if cli {
        // The CEF event loop returns () even for an unsuccessful CLI request.
        let reply = outcome
            .try_recv()
            .map_err(|_| "维护程序退出前未完成结果确认。")??;
        println!("{reply}");
    }
    Ok(())
}

#[tauri_runtime_cef::cef_entry_point]
fn main() {
    if let Err(error) = run() {
        eprintln!("Mixcat: {error}");
        std::process::exit(1);
    }
}
