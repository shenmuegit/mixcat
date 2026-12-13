use super::preparation::file_hash;
use super::{directory, ensure_root, inside, PreparationIo};
use crate::comfy_store::ComfyStore;
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};
mod checkpoint;
pub const EXTENSION_FILES: [&str; 4] = [
    "__init__.py",
    "nodes.py",
    "web/bridge.js",
    "web/queue-projection.js",
];
pub trait UpdateDriver: Send + Sync {
    fn checkpoint(&self) -> Result<Value, String>;
    fn start(&self, selection: &Value, combination: &Value) -> Result<(), String>;
    fn stop(&self) -> Result<(), String>;
    fn qualify(&self, selection: &Value, combination: &Value) -> Result<(), String>;
}
pub struct CombinationCatalog {
    store: Arc<Mutex<ComfyStore>>,
    assets: PathBuf,
}
pub struct ComfyUpdates {
    pub catalog: CombinationCatalog,
    driver: Arc<dyn UpdateDriver>,
    io: Option<Arc<dyn PreparationIo>>,
}
impl ComfyUpdates {
    pub fn new(
        store: Arc<Mutex<ComfyStore>>,
        assets: impl AsRef<Path>,
        driver: Arc<dyn UpdateDriver>,
        io: Option<Arc<dyn PreparationIo>>,
    ) -> Self {
        Self {
            catalog: CombinationCatalog::new(store, assets),
            driver,
            io,
        }
    }
}

impl CombinationCatalog {
    pub fn new(store: Arc<Mutex<ComfyStore>>, assets: impl AsRef<Path>) -> Self {
        Self {
            store,
            assets: assets.as_ref().into(),
        }
    }
    pub fn selection(&self) -> Result<Value, String> {
        self.storage()?
            .runtime_record("selection")?
            .filter(|value| !value.is_null() && *value != false)
            .ok_or_else(|| "Comfy 尚未选择完整运行组合。".into())
    }
    pub fn combination(&self, id: &str) -> Result<Value, String> {
        let combination = self
            .storage()?
            .runtime_record(&format!("combination:{id}"))?
            .filter(|value| !value.is_null() && *value != false)
            .ok_or("Comfy 完整运行组合不存在。")?;
        verify_combination(&self.root()?, &combination)?;
        Ok(combination)
    }
    pub fn candidates(&self) -> Result<Vec<Value>, String> {
        match self.storage()?.runtime_record("candidates")? {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Array(values)) => Ok(values),
            _ => Err("Comfy 候选数据格式不正确。".into()),
        }
    }
    pub fn initialize(&self, manifest: &Value) -> Result<Value, String> {
        let existing = self.storage()?.runtime_record("selection")?;
        if let Some(existing) = existing.filter(|value| !value.is_null() && *value != false) {
            self.combination(existing["versionId"].as_str().unwrap_or_default())?;
            return Ok(existing);
        }
        let combination = self.pin(manifest)?;
        let root = self.root()?;
        let selection = json!({"versionId":combination["versionId"],"generationId":"legacy","data":relative(&root,&directory(&root,Path::new(".mixcat/comfy/data"))?)?,"browser":relative(&root,&directory(&root,Path::new(".mixcat/comfy/browser"))?)?,"home":".mixcat/comfy","port":self.storage()?.get_runtime_port()?.unwrap_or(0),"graphInitialized":self.storage()?.graph_initialized()?});
        self.storage()?
            .save_runtime_records(&json!({"selection":selection}))?;
        Ok(selection)
    }
    fn storage(&self) -> Result<MutexGuard<'_, ComfyStore>, String> {
        self.store.lock().map_err(|_| "Comfy 存储锁不可用。".into())
    }
    fn root(&self) -> Result<PathBuf, String> {
        Ok(self.storage()?.root.clone())
    }
    fn pin(&self, manifest: &Value) -> Result<Value, String> {
        let root = self.root()?;
        let mut extensions = json!({});
        for file in EXTENSION_FILES {
            extensions[file] = json!(file_hash(&self.assets.join("mixcat").join(file))?);
        }
        let identity = json!({"manifest":manifest,"extensions":extensions,"protocol":1});
        let id = crate::comfy_store::hash(&javascript_json(&identity, false));
        let location = directory(&root, &Path::new(".mixcat/comfy/combinations").join(&id))?;
        let mut combination = identity;
        combination["versionId"] = json!(id);
        combination["directory"] = json!(relative(&root, &location)?);
        for file in EXTENSION_FILES {
            let target = inside(&root, &location.join(file))?;
            if target.exists() {
                if file_hash(&target)? != extensions[file] {
                    return Err("Comfy 不可变扩展已损坏。".into());
                }
            } else {
                directory(&root, target.parent().unwrap())?;
                fs::copy(self.assets.join("mixcat").join(file), target)
                    .map_err(|error| error.to_string())?;
            }
        }
        let mut record = json!({});
        record[format!("combination:{}", combination["versionId"].as_str().unwrap())] =
            combination.clone();
        self.storage()?.save_runtime_records(&record)?;
        Ok(combination)
    }
}

impl ComfyUpdates {
    pub fn prepare_candidate(&self, root: &Path, manifest: &Value) -> Result<Value, String> {
        checkpoint::prepare_candidate(self, root, manifest)
    }
    pub fn activate_version(&self, root: &Path, version_id: &str) -> Result<Value, String> {
        checkpoint::activate_version(self, root, version_id)
    }
    pub fn rollback_version(&self, root: &Path, version_id: &str) -> Result<Value, String> {
        checkpoint::rollback_version(self, root, version_id)
    }
}
fn relative(root: &Path, path: &Path) -> Result<String, String> {
    Ok(path
        .strip_prefix(root)
        .map_err(|_| "工作数据必须放在所属项目内部。")?
        .to_string_lossy()
        .into_owned())
}
pub fn verify_combination(root: &Path, combination: &Value) -> Result<(), String> {
    let root = ensure_root(root)?;
    let identity = json!({"manifest":combination["manifest"],"extensions":combination["extensions"],"protocol":combination["protocol"]});
    let keys = combination["extensions"]
        .as_object()
        .map(|fields| fields.keys().map(String::as_str).collect::<Vec<_>>())
        .unwrap_or_default();
    if combination["versionId"] != crate::comfy_store::hash(&javascript_json(&identity, false))
        || combination["protocol"].as_f64() != Some(1.0)
        || keys != EXTENSION_FILES
    {
        return Err("Comfy 完整组合身份不匹配。".into());
    }
    for file in EXTENSION_FILES {
        if file_hash(&inside(
            &root,
            &root
                .join(
                    combination["directory"]
                        .as_str()
                        .ok_or("Comfy 完整组合身份不匹配。")?,
                )
                .join(file),
        )?)? != combination["extensions"][file]
        {
            return Err("Comfy 扩展校验失败。".into());
        }
    }
    Ok(())
}
pub fn install_combination(
    root: &Path,
    selection: &Value,
    combination: &Value,
) -> Result<(), String> {
    let root = ensure_root(root)?;
    verify_combination(&root, combination)?;
    for file in EXTENSION_FILES {
        let target = inside(
            &root,
            &root
                .join(
                    selection["data"]
                        .as_str()
                        .ok_or("Comfy 运行选择格式不正确。")?,
                )
                .join("custom_nodes/mixcat")
                .join(file),
        )?;
        directory(&root, target.parent().unwrap())?;
        if target.exists() {
            crate::files::checked_file(&target, true)
                .map_err(|_| "Comfy 扩展目标不能是硬链接。")?;
        }
        fs::copy(
            inside(
                &root,
                &root
                    .join(combination["directory"].as_str().unwrap())
                    .join(file),
            )?,
            target,
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}
pub fn verify_installed_combination(
    root: &Path,
    selection: &Value,
    combination: &Value,
) -> Result<(), String> {
    let root = ensure_root(root)?;
    verify_combination(&root, combination)?;
    for file in EXTENSION_FILES {
        if file_hash(&inside(
            &root,
            &root
                .join(
                    selection["data"]
                        .as_str()
                        .ok_or("Comfy 运行选择格式不正确。")?,
                )
                .join("custom_nodes/mixcat")
                .join(file),
        )?)? != combination["extensions"][file]
        {
            return Err("Comfy 已加载扩展文件与选定组合不匹配。".into());
        }
    }
    Ok(())
}
pub fn native_workflow_content(value: &Value) -> Value {
    let mut value = value.clone();
    if let Some(extra) = value.get_mut("extra").and_then(Value::as_object_mut) {
        extra.shift_remove("ds");
    }
    value
}
pub fn workspace_content(value: &Value) -> Value {
    let tabs = value["tabs"]
        .as_array()
        .map(|tabs| {
            tabs.iter()
                .map(|tab| {
                    let mut tab = tab.clone();
                    tab["workflow"] = native_workflow_content(&tab["workflow"]);
                    tab["initialState"] = native_workflow_content(&tab["initialState"]);
                    tab
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    json!({"tabs":tabs,"active":value["active"]})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    struct Driver;
    impl UpdateDriver for Driver {
        fn checkpoint(&self) -> Result<Value, String> {
            Ok(json!({"local":{},"session":{},"tabs":[],"active":null}))
        }
        fn start(&self, _selection: &Value, _combination: &Value) -> Result<(), String> {
            Ok(())
        }
        fn stop(&self) -> Result<(), String> {
            Ok(())
        }
        fn qualify(&self, _selection: &Value, _combination: &Value) -> Result<(), String> {
            Ok(())
        }
    }
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "runtime-updates-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        super::super::ensure_root(&path).unwrap()
    }
    #[test]
    fn runtime_selection_immutable_combination_and_workspace_content_match_original_typescript() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runtime-oracle.ts",
            "updates-initialize",
            &fixture(),
        );
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let assets = root.join("assets");
        for (file, body) in expected["assetFiles"].as_object().unwrap() {
            let path = assets.join("mixcat").join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body.as_str().unwrap()).unwrap();
        }
        let store = Arc::new(Mutex::new(
            ComfyStore::open(root, "runtime-updates").unwrap(),
        ));
        let updates = ComfyUpdates::new(store.clone(), &assets, Arc::new(Driver), None);
        let selected = updates.catalog.initialize(&expected["manifest"]).unwrap();
        assert_eq!(selected, expected["selection"]);
        let combination = updates
            .catalog
            .combination(selected["versionId"].as_str().unwrap())
            .unwrap();
        assert_eq!(combination, expected["combination"]);
        install_combination(root, &selected, &combination).unwrap();
        verify_installed_combination(root, &selected, &combination).unwrap();
        fs::write(assets.join("mixcat/nodes.py"), "new bundled adapter").unwrap();
        let mut changed = expected["manifest"].clone();
        changed["id"] = json!("runtime-v2");
        assert_eq!(
            updates.catalog.initialize(&changed).unwrap(),
            expected["reopened"]
        );
        assert_eq!(
            native_workflow_content(&expected["graph"]),
            expected["graphContent"]
        );
        assert_eq!(
            workspace_content(&expected["workspace"]),
            expected["workspaceContent"]
        );
        let current = store.lock().unwrap();
        assert_eq!(
            json!({"selection":current.runtime_record("selection").unwrap(),"combination":current.runtime_record(&format!("combination:{}",selected["versionId"].as_str().unwrap())).unwrap()}),
            expected["records"]
        );
    }
    struct CycleDriver {
        root: PathBuf,
        preference: Mutex<String>,
        failure: Mutex<String>,
    }
    impl UpdateDriver for CycleDriver {
        fn checkpoint(&self) -> Result<Value, String> {
            Ok(
                json!({"local":{"preference":*self.preference.lock().unwrap(),"Comfy.FeatureUsage":"ignored"},"session":{"clientId":"native","Comfy.Workflow.OpenPaths:native":"{\"paths\":[\"a\"],\"activeIndex\":0}"},"tabs":[],"active":null}),
            )
        }
        fn start(&self, selection: &Value, combination: &Value) -> Result<(), String> {
            install_combination(&self.root, selection, combination)
        }
        fn stop(&self) -> Result<(), String> {
            Ok(())
        }
        fn qualify(&self, _selection: &Value, _combination: &Value) -> Result<(), String> {
            let failure = self.failure.lock().unwrap();
            if failure.is_empty() {
                Ok(())
            } else {
                Err(failure.clone())
            }
        }
    }
    fn bind(
        expected: &Value,
        actual: &Value,
        strings: &mut std::collections::HashMap<String, String>,
        ports: &mut std::collections::HashMap<u64, u64>,
    ) {
        if let (Some(expected), Some(actual)) = (
            expected.get("generationId").and_then(Value::as_str),
            actual.get("generationId").and_then(Value::as_str),
        ) {
            if expected != "legacy" {
                if let Some(prior) = strings.get(expected) {
                    assert_eq!(prior, actual)
                } else {
                    strings.insert(expected.into(), actual.into());
                }
            }
        }
        if let (Some(expected), Some(actual)) = (
            expected.get("port").and_then(Value::as_u64),
            actual.get("port").and_then(Value::as_u64),
        ) {
            if expected != 0 {
                if let Some(prior) = ports.get(&expected) {
                    assert_eq!(*prior, actual)
                } else {
                    ports.insert(expected, actual);
                }
            }
        }
        match expected {
            Value::Array(items) => {
                for (index, item) in items.iter().enumerate() {
                    bind(item, &actual[index], strings, ports)
                }
            }
            Value::Object(fields) => {
                for (key, value) in fields {
                    bind(value, &actual[key], strings, ports)
                }
            }
            _ => {}
        }
    }
    fn normalized(
        value: &Value,
        key: &str,
        strings: &std::collections::HashMap<String, String>,
        ports: &std::collections::HashMap<u64, u64>,
    ) -> Value {
        match value {
            Value::String(value) if key == "qualifiedAt" => json!("timestamp"),
            Value::String(value) => {
                let mut value = value.clone();
                for (from, to) in strings {
                    value = value.replace(from, to)
                }
                json!(value)
            }
            Value::Number(value) if key == "port" => value
                .as_u64()
                .and_then(|port| ports.get(&port))
                .map(|port| json!(port))
                .unwrap_or_else(|| Value::Number(value.clone())),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .map(|value| normalized(value, "", strings, ports))
                    .collect(),
            ),
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| (key.clone(), normalized(value, key, strings, ports)))
                    .collect(),
            ),
            _ => value.clone(),
        }
    }
    fn compare(
        expected: &Value,
        actual: &Value,
        strings: &mut std::collections::HashMap<String, String>,
        ports: &mut std::collections::HashMap<u64, u64>,
    ) {
        bind(expected, actual, strings, ports);
        assert_eq!(
            normalized(
                actual,
                "",
                &std::collections::HashMap::new(),
                &std::collections::HashMap::new()
            ),
            normalized(expected, "", strings, ports)
        );
    }
    #[test]
    fn native_candidate_activation_rollback_and_failed_qualification_match_typescript_and_reopen() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runtime-oracle.ts",
            "updates-cycle",
            &fixture(),
        );
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let assets = root.join("assets");
        for (file, body) in expected["assetFiles"].as_object().unwrap() {
            let path = assets.join("mixcat").join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body.as_str().unwrap()).unwrap();
        }
        let store = Arc::new(Mutex::new(
            ComfyStore::open(root, "runtime-updates").unwrap(),
        ));
        let driver = Arc::new(CycleDriver {
            root: root.into(),
            preference: Mutex::new("original".into()),
            failure: Mutex::new(String::new()),
        });
        let updates = ComfyUpdates::new(
            store.clone(),
            &assets,
            driver.clone(),
            Some(Arc::new(crate::comfy_runtime::process::tests::FixtureIo)),
        );
        let mut strings = std::collections::HashMap::new();
        let mut ports = std::collections::HashMap::new();
        let initial = updates.catalog.initialize(&expected["manifest"]).unwrap();
        compare(&expected["initial"], &initial, &mut strings, &mut ports);
        install_combination(
            root,
            &initial,
            &updates
                .catalog
                .combination(initial["versionId"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap();
        let source = root.join(initial["data"].as_str().unwrap());
        fs::write(source.join("workflow.json"), "old").unwrap();
        fs::create_dir_all(source.join("user/models")).unwrap();
        fs::write(source.join("user/models/kept.json"), "owned nested model").unwrap();
        let models = root.join(".mixcat/comfy/data/models");
        fs::create_dir_all(&models).unwrap();
        fs::write(models.join("shared.bin"), "shared initial").unwrap();
        let mut next = expected["manifest"].clone();
        next["id"] = json!("runtime-v2");
        let candidate = updates.prepare_candidate(root, &next).unwrap();
        compare(&expected["candidate"], &candidate, &mut strings, &mut ports);
        fs::write(models.join("shared.bin"), "shared updated").unwrap();
        let activated = updates
            .activate_version(root, candidate["selection"]["versionId"].as_str().unwrap())
            .unwrap();
        compare(&expected["activated"], &activated, &mut strings, &mut ports);
        fs::write(
            root.join(activated["data"].as_str().unwrap())
                .join("workflow.json"),
            "new",
        )
        .unwrap();
        let rolled_back = updates
            .rollback_version(root, initial["versionId"].as_str().unwrap())
            .unwrap();
        compare(
            &expected["rolledBack"],
            &rolled_back,
            &mut strings,
            &mut ports,
        );
        next["id"] = json!("runtime-v3");
        let stale = updates.prepare_candidate(root, &next).unwrap();
        compare(&expected["stale"], &stale, &mut strings, &mut ports);
        *driver.preference.lock().unwrap() = "changed".into();
        assert_eq!(
            updates
                .activate_version(root, stale["selection"]["versionId"].as_str().unwrap())
                .unwrap_err(),
            expected["staleError"].as_str().unwrap()
        );
        *driver.failure.lock().unwrap() = "frontend mismatch".into();
        next["id"] = json!("runtime-v4");
        assert_eq!(
            updates.prepare_candidate(root, &next).unwrap_err(),
            expected["qualificationError"].as_str().unwrap()
        );
        let final_state = json!({"selection":updates.catalog.selection().unwrap(),"candidates":updates.catalog.candidates().unwrap(),"intent":store.lock().unwrap().runtime_record("intent").unwrap(),"old":fs::read_to_string(root.join(rolled_back["data"].as_str().unwrap()).join("workflow.json")).unwrap(),"new":fs::read_to_string(root.join(activated["data"].as_str().unwrap()).join("workflow.json")).unwrap(),"nested":fs::read_to_string(root.join(rolled_back["data"].as_str().unwrap()).join("user/models/kept.json")).unwrap(),"shared":fs::read_to_string(models.join("shared.bin")).unwrap()});
        compare(&expected["final"], &final_state, &mut strings, &mut ports);
        store.lock().unwrap().close().unwrap();
        let reopened = ComfyStore::open(root, "runtime-updates").unwrap();
        assert_eq!(
            reopened.runtime_record("selection").unwrap().unwrap(),
            final_state["selection"]
        );
    }
    struct FailedStopDriver {
        root: PathBuf,
        initial_stop_succeeds: bool,
        stops: std::sync::atomic::AtomicUsize,
    }
    impl UpdateDriver for FailedStopDriver {
        fn checkpoint(&self) -> Result<Value, String> {
            Ok(
                json!({"local":{"native-draft":"captured bytes"},"session":{"clientId":"owned"},"tabs":[],"active":null}),
            )
        }
        fn start(&self, selection: &Value, combination: &Value) -> Result<(), String> {
            install_combination(&self.root, selection, combination)
        }
        fn stop(&self) -> Result<(), String> {
            let attempt = self.stops.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.initial_stop_succeeds && attempt == 0 {
                Ok(())
            } else {
                Err("owned process termination unverified".into())
            }
        }
        fn qualify(&self, _selection: &Value, _combination: &Value) -> Result<(), String> {
            Err("extension did not load".into())
        }
    }
    #[test]
    fn failed_initial_stop_and_failed_recovery_preserve_source_data_and_durable_recovery_intents() {
        for initial_stop_succeeds in [false, true] {
            let root = fixture();
            let assets = root.join("assets");
            for file in EXTENSION_FILES {
                let path = assets.join("mixcat").join(file);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, file).unwrap();
            }
            let store = Arc::new(Mutex::new(
                ComfyStore::open(&root, "runtime-updates").unwrap(),
            ));
            let driver = Arc::new(FailedStopDriver {
                root: root.clone(),
                initial_stop_succeeds,
                stops: std::sync::atomic::AtomicUsize::new(0),
            });
            let updates = ComfyUpdates::new(
                store.clone(),
                &assets,
                driver.clone(),
                Some(Arc::new(crate::comfy_runtime::process::tests::FixtureIo)),
            );
            let manifest = crate::comfy_runtime::process::tests::manifest();
            let selected = updates.catalog.initialize(&manifest).unwrap();
            let kept = root
                .join(selected["data"].as_str().unwrap())
                .join("kept.txt");
            fs::write(&kept, "original data").unwrap();
            let mut next = manifest.clone();
            next["id"] = json!("runtime-v2");
            let error = updates.prepare_candidate(&root, &next).unwrap_err();
            let current = store.lock().unwrap();
            let selection = current.runtime_record("selection").unwrap().unwrap();
            assert_eq!(selection["versionId"], selected["versionId"]);
            assert_eq!(selection["workspace"], driver.checkpoint().unwrap());
            let intent = current.runtime_record("intent").unwrap().unwrap();
            if initial_stop_succeeds {
                assert_eq!(
                    error,
                    "Comfy 切换失败且旧环境恢复失败；保留全部环境与数据，请重试安全关闭。"
                );
                assert_eq!(intent["state"], "recovery_failed");
                assert_eq!(intent["reason"], "Error: extension did not load");
                assert_eq!(
                    intent["recovery"],
                    "Error: owned process termination unverified"
                );
            } else {
                assert_eq!(error, "owned process termination unverified");
                assert_eq!(intent["state"], "preparing");
            }
            assert_eq!(intent["source"]["workspace"], driver.checkpoint().unwrap());
            assert_eq!(fs::read_to_string(&kept).unwrap(), "original data");
            drop(current);
            assert!(updates.catalog.candidates().unwrap().is_empty());
            store.lock().unwrap().close().unwrap();
            let reopened = ComfyStore::open(&root, "runtime-updates").unwrap();
            assert_eq!(reopened.runtime_record("intent").unwrap().unwrap(), intent);
        }
    }
}
