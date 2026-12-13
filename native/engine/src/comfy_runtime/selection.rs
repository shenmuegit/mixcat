use super::{
    directory, ensure_root, inside, recover_dead_runtime_lock,
    updates::{install_combination, CombinationCatalog},
    ComfyRuntime, LifecycleLease, RuntimeOptions, SelectedRuntime,
};
use crate::comfy_store::ComfyStore;
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::TcpListener,
    path::Path,
    sync::{Arc, Mutex},
};
pub(super) fn start(
    store: Arc<Mutex<ComfyStore>>,
    assets: &Path,
    mut options: RuntimeOptions,
    selection_override: Option<&Value>,
) -> Result<SelectedRuntime, String> {
    if !assets.is_absolute() {
        return Err("Comfy 资源目录必须是绝对路径。".into());
    }
    let root = {
        let store = store.lock().map_err(|_| "Comfy 存储锁不可用。")?;
        ensure_root(&store.root)?
    };
    let lease = if options.lifecycle_owned {
        None
    } else {
        Some(LifecycleLease::acquire(&root)?)
    };
    recover_dead_runtime_lock(&root)?;
    let updates = CombinationCatalog::new(store.clone(), assets);
    let mut selection = if let Some(selection) = selection_override {
        selection.clone()
    } else {
        let manifest: Value = serde_json::from_slice(
            &fs::read(assets.join("runtime-manifest.json")).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        updates.initialize(&manifest)?
    };
    let combination = updates.combination(
        selection["versionId"]
            .as_str()
            .ok_or("Comfy 运行选择格式不正确。")?,
    )?;
    install_combination(&root, &selection, &combination)?;
    let data = selection["data"]
        .as_str()
        .ok_or("Comfy 运行选择格式不正确。")?
        .to_string();
    disable_native_workflow_drafts(&root, &data)?;
    let port = match selection["port"].as_u64() {
        Some(port) if port > 0 && port <= 65535 => port as u16,
        Some(0) => {
            if let Some(port) = options.port.filter(|port| *port > 0) {
                port
            } else {
                let listener =
                    TcpListener::bind(("127.0.0.1", 0)).map_err(|error| error.to_string())?;
                let port = listener
                    .local_addr()
                    .map_err(|error| error.to_string())?
                    .port();
                drop(listener);
                port
            }
        }
        _ => return Err("Comfy 持久端口格式不正确。".into()),
    };
    selection["port"] = json!(port);
    {
        let store = store.lock().map_err(|_| "Comfy 存储锁不可用。")?;
        if store
            .runtime_record("selection")?
            .is_some_and(|current| current["generationId"] == selection["generationId"])
        {
            store.save_runtime_records(&json!({"selection":selection}))?;
        }
    }
    options.port = Some(port);
    options.data = Some(data.clone());
    options.home = Some(
        selection["home"]
            .as_str()
            .ok_or("Comfy 运行选择格式不正确。")?
            .into(),
    );
    let before = options.before_spawn.take();
    let current_store = store.clone();
    options.before_spawn = Some(Arc::new(move |instance_id| {
        let mut records = json!({});
        records[format!("instance-data:{instance_id}")] = json!(data);
        current_store
            .lock()
            .map_err(|_| "Comfy 存储锁不可用。")?
            .save_runtime_records(&records)?;
        if let Some(callback) = &before {
            callback(instance_id)
        } else {
            Ok(Value::Null)
        }
    }));
    let runtime = Arc::new(ComfyRuntime::new_with_lease(options, lease));
    let instance = runtime.start(&root, &combination["manifest"])?;
    Ok(SelectedRuntime {
        runtime,
        selection,
        combination,
        instance,
    })
}
fn disable_native_workflow_drafts(root: &Path, data: &str) -> Result<(), String> {
    let folder = directory(root, &Path::new(data).join("user/default"))?;
    let path = inside(root, &folder.join("comfy.settings.json"))?;
    let mut settings = if let Some(mut file) = crate::files::checked_file(&path, false)
        .map_err(|_| "Comfy 设置必须是项目内无链接的普通文件。")?
    {
        let mut body = String::new();
        file.read_to_string(&mut body)
            .map_err(|error| error.to_string())?;
        let settings: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
        if !settings.is_object() {
            return Err("Comfy 设置文件格式不正确。".into());
        }
        settings
    } else {
        json!({})
    };
    if settings["Comfy.Workflow.Persist"] == false {
        return Ok(());
    }
    settings["Comfy.Workflow.Persist"] = json!(false);
    let temporary = inside(
        root,
        &folder.join(format!(
            ".mixcat-settings-{}.tmp",
            crate::registration::id()?
        )),
    )?;
    let result = (|| {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        file.write_all(javascript_json(&settings, true).as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, &path).map_err(|error| error.to_string())
    })();
    let _ = fs::remove_file(&temporary);
    result
}

#[cfg(test)]
mod tests {
    use crate::{
        comfy_runtime::{
            updates::{verify_installed_combination, EXTENSION_FILES},
            *,
        },
        comfy_store::ComfyStore,
    };
    use serde_json::{json, Value};
    use std::{
        fs,
        path::{Path, PathBuf},
        sync::{Arc, Mutex},
    };
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "runtime-selection-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        ensure_root(&path).unwrap()
    }
    fn options() -> RuntimeOptions {
        RuntimeOptions {
            preparation_io: Some(Arc::new(super::super::process::tests::FixtureIo)),
            launcher: Some(Arc::new(super::super::process::tests::Launcher)),
            startup_timeout_ms: 10_000,
            ..Default::default()
        }
    }
    struct Cleanup(Arc<ComfyRuntime>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.0.stop();
        }
    }
    #[test]
    fn selected_runtime_initializes_installs_current_combination_disables_drafts_and_reopens_without_bundle_upgrade(
    ) {
        let root = fixture();
        let assets = root.join("assets");
        let manifest = super::super::process::tests::manifest();
        fs::create_dir_all(&assets).unwrap();
        fs::write(assets.join("runtime-manifest.json"), manifest.to_string()).unwrap();
        for file in EXTENSION_FILES {
            let path = assets.join("mixcat").join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, file).unwrap();
        }
        let settings = root.join(".mixcat/comfy/data/user/default/comfy.settings.json");
        fs::create_dir_all(settings.parent().unwrap()).unwrap();
        fs::write(
            &settings,
            r#"{"Comfy.Workflow.Persist":true,"preference":"kept"}"#,
        )
        .unwrap();
        let store = Arc::new(Mutex::new(
            ComfyStore::open(&root, "selected-runtime").unwrap(),
        ));
        let first = start_selected_runtime(store.clone(), &assets, options(), None).unwrap();
        let _first_cleanup = Cleanup(first.runtime.clone());
        assert_eq!(first.runtime.health()["healthy"], true);
        verify_installed_combination(&root, &first.selection, &first.combination).unwrap();
        let preferences: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(
            preferences,
            json!({"Comfy.Workflow.Persist":false,"preference":"kept"})
        );
        assert!(LifecycleLease::acquire(&root).is_err());
        let current = store.lock().unwrap();
        assert_eq!(
            current.runtime_record("selection").unwrap().unwrap(),
            first.selection
        );
        assert_eq!(
            current
                .runtime_record(&format!(
                    "instance-data:{}",
                    first.instance["instanceId"].as_str().unwrap()
                ))
                .unwrap()
                .unwrap(),
            first.selection["data"]
        );
        drop(current);
        first.runtime.stop().unwrap();
        drop(LifecycleLease::acquire(&root).unwrap());
        let mut replacement = manifest.clone();
        replacement["id"] = json!("runtime-v2");
        fs::write(
            assets.join("runtime-manifest.json"),
            replacement.to_string(),
        )
        .unwrap();
        fs::write(assets.join("mixcat/nodes.py"), "new bundled adapter").unwrap();
        let second = start_selected_runtime(store.clone(), &assets, options(), None).unwrap();
        let _second_cleanup = Cleanup(second.runtime.clone());
        assert_eq!(first.selection["versionId"], second.selection["versionId"]);
        assert_eq!(first.selection["port"], second.selection["port"]);
        assert_ne!(first.instance["instanceId"], second.instance["instanceId"]);
        assert_eq!(
            fs::read_to_string(
                root.join(second.selection["data"].as_str().unwrap())
                    .join("custom_nodes/mixcat/nodes.py")
            )
            .unwrap(),
            "nodes.py"
        );
        second.runtime.stop().unwrap();
        let lock = root.join(".mixcat/comfy/instance.lock");
        let live=json!({"ownerPid":std::process::id(),"pid":std::process::id(),"instanceId":"00000000-0000-4000-8000-000000000001","origin":"http://127.0.0.1:43111"}).to_string();
        fs::write(&lock, &live).unwrap();
        assert!(start_selected_runtime(store, &assets, options(), None)
            .err()
            .unwrap()
            .contains("拒绝接管"));
        assert_eq!(fs::read_to_string(lock).unwrap(), live);
    }
    #[test]
    fn stale_runtime_lock_is_archived_only_after_both_processes_and_the_loopback_port_are_dead() {
        let root = fixture();
        let _lease = LifecycleLease::acquire(&root).unwrap();
        let node = std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into());
        let mut child = SystemRuntimeLauncher
            .spawn(
                Path::new(&node),
                &["-e".into(), "process.exit(0)".into()],
                &root,
                &runtime_environment(&root, None).unwrap(),
            )
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let id = "00000000-0000-4000-8000-000000000001";
        let body=json!({"ownerPid":pid,"pid":pid,"origin":format!("http://127.0.0.1:{port}"),"instanceId":id}).to_string();
        let lock = root.join(".mixcat/comfy/instance.lock");
        fs::write(&lock, &body).unwrap();
        assert!(recover_dead_runtime_lock(&root)
            .unwrap_err()
            .contains("保留实例锁"));
        assert_eq!(fs::read_to_string(&lock).unwrap(), body);
        drop(listener);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            match recover_dead_runtime_lock(&root) {
                Ok(()) => break,
                Err(error)
                    if error.contains("保留实例锁") && std::time::Instant::now() < deadline =>
                {
                    assert_eq!(fs::read_to_string(&lock).unwrap(), body);
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                Err(error) => panic!("{error}"),
            }
        }
        assert!(!lock.exists());
        assert_eq!(
            fs::read_to_string(
                root.join(".mixcat/comfy/logs")
                    .join(format!("dead-instance-{id}.json"))
            )
            .unwrap(),
            body
        );
    }
}
