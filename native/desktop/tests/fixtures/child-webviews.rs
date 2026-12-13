#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::json;
use std::{
    collections::BTreeSet,
    env, fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{
    utils::config::AppDirectoriesOverride, LogicalPosition, LogicalSize, Manager, RunEvent, State,
    Webview, WebviewBuilder, WebviewUrl,
};
use tauri_runtime_cef::{Cef, RuntimeStyle, WebviewBuilderCefExt};

const LABELS: [&str; 3] = ["probe-main", "probe-left", "probe-right"];
#[derive(Default)]
struct Probe {
    seen: Mutex<BTreeSet<String>>,
    sizes: Mutex<std::collections::BTreeMap<String, (u32, u32)>>,
    closing: AtomicBool,
}

#[tauri::command]
async fn probe_hello(webview: Webview) -> Result<String, String> {
    println!("child bridge request: {}", webview.label());
    if !LABELS.contains(&webview.label())
        || webview.url().map_err(|error| error.to_string())?.host_str() != Some("tauri.localhost")
    {
        return Err("Unexpected fixture webview".into());
    }
    Ok(format!("native:{}", webview.label()))
}
#[tauri::command]
fn engine_connected() -> bool {
    false
}
#[tauri::command]
fn verification_enabled() -> bool {
    false
}
#[tauri::command]
async fn probe_echo(
    webview: Webview,
    state: State<'_, Arc<Probe>>,
    echo: String,
    width: u32,
    height: u32,
    rendered: String,
) -> Result<(), String> {
    if !LABELS.contains(&webview.label())
        || echo != format!("native:{}", webview.label())
        || rendered != echo
        || width == 0
        || height == 0
    {
        return Err("Child webview roundtrip conflict".into());
    }
    state
        .sizes
        .lock()
        .unwrap()
        .insert(webview.label().into(), (width, height));
    state.seen.lock().unwrap().insert(webview.label().into());
    println!("child bridge roundtrip: {}", webview.label());
    Ok(())
}
fn directory(root: &Path, path: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if !path.starts_with(root)
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return Err("Fixture path outside project".into());
    }
    for ancestor in path.ancestors() {
        if let Ok(metadata) = fs::symlink_metadata(ancestor) {
            #[cfg(windows)]
            let linked = {
                use std::os::windows::fs::MetadataExt;
                metadata.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let linked = metadata.file_type().is_symlink();
            if linked {
                return Err("Fixture path cannot use directory links".into());
            }
        }
    }
    fs::create_dir_all(path)?;
    Ok(path.to_path_buf())
}
fn run() -> Result<(), Box<dyn std::error::Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()?;
    if root
        .to_string_lossy()
        .to_ascii_lowercase()
        .trim_start_matches(r"\\?\")
        .starts_with("c:")
    {
        return Err("Fixture requires a non-C project".into());
    }
    let suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    let profile = directory(
        &root,
        &root.join(format!(".runtime/verification/child-webviews/run-{suffix}")),
    )?;
    let temporary = directory(&root, &profile.join("temporary"))?;
    for name in ["TEMP", "TMP", "TMPDIR"] {
        env::set_var(name, &temporary);
    }
    let application = directory(&root, &profile.join("application"))?;
    let report = profile.join("receipt.json");
    let state = Arc::new(Probe::default());
    let observed = state.clone();
    let mut context = tauri::generate_context!();
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(application));
    tauri::Builder::default().runtime(Cef::default().root_cache_path(&profile).log_file(profile.join("cef.log"))).manage(state)
        .invoke_handler(tauri::generate_handler![probe_hello,probe_echo,engine_connected,verification_enabled])
        .setup(|app|{
            let window=tauri::Window::builder(app,"main").title("Mixcat child webview verification").inner_size(1000.0,600.0).build()?;
            for (index,label) in LABELS.iter().enumerate(){
                let script=r#"const verifyChild=async()=>{try{const button=document.createElement('button');button.style.cssText='position:fixed;top:0;left:0;z-index:999999';document.body.appendChild(button);const value=await window.__TAURI_INTERNALS__.invoke('probe_hello');button.textContent=value;button.onclick=()=>window.__TAURI_INTERNALS__.invoke('probe_echo',{echo:value,width:window.innerWidth,height:window.innerHeight,rendered:button.textContent});button.click();}catch(error){document.title=String(error);console.error(error);}};if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',verifyChild,{once:true});else verifyChild();"#;
                window.add_child(WebviewBuilder::new(*label,WebviewUrl::App("index.html".into())).position(LogicalPosition::new(index as f64*333.0,0.0)).size(LogicalSize::new(333.0,600.0)).use_https_scheme(true).browser_runtime_style(RuntimeStyle::Alloy).initialization_script(script))?;
                println!("child view created: {label}");
            }
            Ok(())
        }).build(context)?.run(move|app,event|{
            if matches!(event,RunEvent::MainEventsCleared)&&observed.seen.lock().unwrap().len()==LABELS.len()&&!observed.closing.swap(true,Ordering::SeqCst){
                let window=app.get_window("main").unwrap();let labels: BTreeSet<_>=window.webviews().iter().map(|view|view.label().to_string()).collect();
                let receipt=json!({"ok":labels.len()==3,"windows":app.windows().len(),"visible":window.is_visible().unwrap(),"children":labels,"roundtrips":observed.seen.lock().unwrap().clone(),"viewSizes":observed.sizes.lock().unwrap().clone(),"chromiumVersion":app.webview_version().unwrap(),"source":"tauri-add-child"});
                fs::write(&report,serde_json::to_vec_pretty(&receipt).unwrap()).unwrap();println!("child webview receipt: {}",report.display());app.exit(0);
            }
        });
    Ok(())
}
#[tauri_runtime_cef::cef_entry_point]
fn main() {
    if let Err(error) = run() {
        eprintln!("Child webview verification failed: {error}");
        std::process::exit(1);
    }
}
