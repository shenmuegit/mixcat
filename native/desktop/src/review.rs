//! Local BoardUI catalogue. It uses its own window without the workbench API.
use super::{is_link, project_directory};
use std::{error::Error, fs, path::Path};
use tauri::{
    http::Response, utils::config::AppDirectoriesOverride, WebviewUrl, WebviewWindowBuilder,
};
use tauri_runtime_cef::Cef;
#[cfg(windows)]
use tauri_runtime_cef::{RuntimeStyle, WebviewWindowBuilderCefExt};

const PAGE: &str = "http://mixcat-review.localhost/index.html";
const ASSETS: [(&str, &str); 3] = [
    ("index.html", "text/html; charset=utf-8"),
    ("renderer.js", "application/javascript; charset=utf-8"),
    ("renderer.css", "text/css; charset=utf-8"),
];

pub fn run(workspace: &Path, build: &str) -> Result<(), Box<dyn Error>> {
    let id = build
        .strip_prefix("build-")
        .ok_or("Invalid BoardUI build")?;
    if id.len() != 36 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err("Invalid BoardUI build".into());
    }
    let app = workspace.join(".runtime/boardui-review/app");
    let folder = app.join(build);
    if !folder.is_dir() {
        return Err("Build the BoardUI catalogue first".into());
    }
    let folder = project_directory(workspace, &folder)?;
    let mut assets = std::collections::HashMap::new();
    for (name, mime) in ASSETS {
        let file = folder.join(name);
        let meta = fs::symlink_metadata(&file)?;
        if !meta.is_file() || is_link(&meta) {
            return Err("Invalid BoardUI file".into());
        }
        assets.insert(format!("/{name}"), (mime, fs::read(file)?));
    }
    let profile = project_directory(workspace, &app.join("profile"))?;
    let mut context = tauri::generate_context!();
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(profile.join("application")));
    tauri::Builder::default()
        .runtime(
            Cef::default()
                .root_cache_path(&profile)
                .log_file(profile.join("cef.log")),
        )
        .register_uri_scheme_protocol("mixcat-review", move |_, request| {
            if request.method() == "GET" {
                if let Some((mime, body)) = assets.get(request.uri().path()) {
                    return Response::builder()
                        .header("Content-Type", *mime)
                        .body(body.clone())
                        .unwrap();
                }
            }
            Response::builder().status(404).body(Vec::new()).unwrap()
        })
        .setup(move |app| {
            let window =
                WebviewWindowBuilder::new(app, "review", WebviewUrl::External(PAGE.parse()?))
                    .title("Mixcat 设计评审")
                    .inner_size(1160., 820.)
                    .min_inner_size(480., 480.)
                    .data_directory(profile.join("view"))
                    .use_https_scheme(false)
                    .on_navigation(|url| url.as_str().split('#').next() == Some(PAGE))
                    .on_download(|_, _| false)
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
            #[cfg(windows)]
            let window = window.browser_runtime_style(RuntimeStyle::Alloy);
            window.build()?;
            println!("Mixcat 设计评审已就绪");
            Ok(())
        })
        .run(context)?;
    Ok(())
}
