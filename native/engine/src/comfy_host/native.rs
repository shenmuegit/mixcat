use super::*;
use crate::{
    comfy_broker::ComfyBroker,
    comfy_runtime::{self, RuntimeOptions, SelectedRuntime},
    comfy_store::validation::validate_graph,
};
use std::{sync::atomic::AtomicBool, time::Duration};

pub(super) struct Native {
    pub(super) session: SelectedRuntime,
    alive: Arc<AtomicBool>,
    broker: Arc<Mutex<Option<ComfyBroker>>>,
    editor: Mutex<Option<String>>,
    monitoring: AtomicBool,
}
impl Native {
    pub(super) fn id(&self) -> &str {
        self.session.instance["instanceId"]
            .as_str()
            .expect("checked runtime instance")
    }
    pub(super) fn selected(&self) -> &Value {
        &self.session.selection
    }
    pub(super) fn runtime(&self) -> &comfy_runtime::ComfyRuntime {
        &self.session.runtime
    }
    fn keep_tracking(self: &Arc<Self>, runs: &Arc<ComfyRuns>) -> Result<(), String> {
        if self.monitoring.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let native = Arc::downgrade(self);
        let jobs = Arc::downgrade(runs);
        let worker = std::thread::Builder::new()
            .name("mixcat-comfy-outputs".into())
            .spawn(move || loop {
                {
                    let (Some(native), Some(runs)) = (native.upgrade(), jobs.upgrade()) else {
                        return;
                    };
                    if !native.alive.load(Ordering::Acquire) {
                        return;
                    }
                    if let Ok(active) = runs.active_operations(Some(native.id())) {
                        let waiting: Vec<_> = active["runs"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|run| run["promptId"].is_string())
                            .filter_map(|run| run["id"].as_str())
                            .collect();
                        if waiting.is_empty() {
                            native.monitoring.store(false, Ordering::Release);
                            return;
                        }
                        for id in waiting {
                            let _ = runs.reconcile(id);
                        }
                    }
                }
                std::thread::sleep(Duration::from_secs(1));
            });
        if let Err(error) = worker {
            self.monitoring.store(false, Ordering::Release);
            return Err(error.to_string());
        }
        Ok(())
    }
    fn ready(&self, epoch: &str) -> bool {
        self.alive.load(Ordering::Acquire)
            && self
                .editor
                .lock()
                .is_ok_and(|id| id.as_deref() == Some(epoch))
    }
    fn stop(&self) -> Result<(), String> {
        self.runtime().stop()?;
        if let Some(broker) = self.broker.lock().map_err(|_| CLOSED)?.as_mut() {
            broker.close()?
        }
        Ok(())
    }
}

pub(super) fn assets() -> Result<PathBuf, String> {
    let binary = std::env::current_exe().map_err(|e| e.to_string())?;
    let folder = binary.parent().ok_or("无法定位引擎目录。")?;
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources/comfy");
    for candidate in [
        folder.join("resources/comfy"),
        folder.join("../Resources/comfy"),
        source,
    ] {
        if candidate.join("runtime-manifest.json").is_file() {
            crate::paths::check_path(&candidate)?;
            let path = candidate.canonicalize().map_err(|e| e.to_string())?;
            #[cfg(windows)]
            let path = PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"));
            return Ok(path);
        }
    }
    Err("找不到 Comfy 运行环境资源。".into())
}

impl Host {
    pub(super) fn launch(
        &self,
        start: impl FnOnce(RuntimeOptions) -> Result<SelectedRuntime, String>,
    ) -> Result<(), String> {
        let alive = Arc::new(AtomicBool::new(true));
        let broker = Arc::new(Mutex::new(None::<ComfyBroker>));
        let runs = Arc::downgrade(&self.runs()?);
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
        let options = RuntimeOptions {
            lifecycle_owned: true,
            admission_secret: Some(bytes.iter().map(|b| format!("{b:02x}")).collect()),
            before_spawn: Some(Arc::new({
                let broker = broker.clone();
                move |id| {
                    let service = ComfyBroker::start(runs.upgrade().ok_or(CLOSED)?, id)?;
                    let result = service.descriptor();
                    *broker.lock().map_err(|_| CLOSED)? = Some(service);
                    Ok(result)
                }
            })),
            on_exit: Some(Arc::new({
                let alive = alive.clone();
                let broker = broker.clone();
                move |_| {
                    alive.store(false, Ordering::Release);
                    if let Ok(mut server) = broker.lock() {
                        server.take();
                    }
                }
            })),
            ..Default::default()
        };
        let session = start(options)?;
        text(&session.instance["instanceId"])?;
        let native = Arc::new(Native {
            session,
            alive,
            broker,
            editor: Mutex::new(None),
            monitoring: AtomicBool::new(false),
        });
        *self.native.lock().map_err(|_| CLOSED)? = Some(native);
        Ok(())
    }
    pub(super) fn running(&self) -> Option<Arc<Native>> {
        self.native
            .lock()
            .ok()?
            .as_ref()
            .filter(|native| native.alive.load(Ordering::Acquire))
            .cloned()
    }
    pub(super) fn status(&self) -> Value {
        let Some(native) = self.running() else {
            return json!({"status":if self.starting.try_lock().is_err(){"preparing"}else{"unprepared"}});
        };
        let ready = self.bridge.generation().is_ok_and(|id| native.ready(&id));
        json!({"status":if ready{"ready"}else{"preparing"},"instanceId":native.id(),"versionId":native.selected()["versionId"]})
    }
    pub(super) fn open(&self) -> Result<Arc<Native>, String> {
        let _starting = self.starting.lock().map_err(|_| CLOSED)?;
        let epoch = self.bridge.generation()?;
        if self.running().is_none() {
            let store = self.service()?.store.clone();
            self.launch(|options| {
                comfy_runtime::start_selected_runtime(store, &assets()?, options, None)
            })?;
        }
        let native = self.running().ok_or(CLOSED)?;
        if !native.ready(&epoch) {
            let selection = native.selected();
            let key = format!("saved-workflow-tabs:{}", text(&selection["generationId"])?);
            let snapshot_key = format!("detached-workspace:{}", text(&selection["generationId"])?);
            let (tabs, detached, restoring) = {
                let service = self.service()?;
                let store = service.store.lock().map_err(|_| CLOSED)?;
                (
                    store.runtime_record(&key)?,
                    store
                        .runtime_record(&snapshot_key)?
                        .filter(|v| v.is_object()),
                    store
                        .runtime_record("intent")?
                        .is_some_and(|v| !v.is_null()),
                )
            };
            let browser = crate::comfy_artifacts::inside(
                &self.root,
                Path::new(text(&selection["browser"])?),
            )?;
            let mut request = json!({"type":"open_project","origin":native.session.instance["origin"],"browser":browser,
                "root":self.root,"generationId":selection["generationId"],"savedTabs":tabs});
            if restoring || self.maintenance && selection["workspace"].is_object() {
                request["workspace"] = selection["workspace"].clone();
            } else if let Some(snapshot) = &detached {
                request["workspace"] = snapshot.clone();
            }
            let result = self.bridge.call_for(
                &epoch,
                &self.id,
                native.id(),
                &request,
                Duration::from_secs(90),
            )?;
            if result["ready"] != true
                || result["instanceId"] != native.id()
                || self.bridge.generation()? != epoch
                || !native.alive.load(Ordering::Acquire)
            {
                return Err("Comfy 画布握手失效。".into());
            }
            let service = self.service()?;
            let store = service.store.lock().map_err(|_| CLOSED)?;
            store.mark_graph_initialized()?;
            let mut records = json!({});
            if detached.is_some() {
                records[snapshot_key] = Value::Null;
            }
            if let Some(mut current) = store.runtime_record("selection")? {
                if current["generationId"] == selection["generationId"] {
                    current["graphInitialized"] = json!(true);
                    records["selection"] = current;
                }
            }
            if restoring && !self.maintenance {
                records["intent"] = Value::Null;
            }
            store.save_runtime_records(&records)?;
            *native.editor.lock().map_err(|_| CLOSED)? = Some(epoch);
        }
        Ok(native)
    }
    pub(super) fn rpc(&self, request: &Value) -> Result<Value, String> {
        let native = self.open()?;
        let epoch = self.bridge.generation()?;
        if !native.ready(&epoch) {
            return Err(CLOSED.into());
        }
        if request.get("expected").is_some() && request["expected"]["instanceId"] != native.id() {
            return Err("Comfy 画布身份冲突。".into());
        }
        let reply = self.bridge.call_for(
            &epoch,
            &self.id,
            native.id(),
            request,
            Duration::from_secs(30),
        )?;
        if !native.ready(&epoch) || self.bridge.generation()? != epoch {
            return Err(CLOSED.into());
        }
        if matches!(request["type"].as_str(), Some("read_graph" | "apply_graph")) {
            validate_graph(&reply, &self.id, Some(native.id()))?;
        }
        Ok(reply)
    }
    pub(super) fn close_native(&self, deleting: bool) -> Result<(), String> {
        let _guard = self.starting.try_lock().map_err(|_| BUSY)?;
        let native = self.native.lock().map_err(|_| CLOSED)?.clone();
        if let Some(native) = native {
            if let Ok(epoch) = self.bridge.generation() {
                if native.ready(&epoch) {
                    let saved = self.bridge.call_for(
                        &epoch,
                        &self.id,
                        native.id(),
                        &json!({"type":"close_project","deleting":deleting}),
                        Duration::from_secs(30),
                    )?;
                    if !deleting {
                        let paths = saved["paths"]
                            .as_array()
                            .ok_or("Comfy 标签页快照格式不正确。")?;
                        for path in paths {
                            text(path)?;
                        }
                        if !saved["activePath"].is_null() && !paths.contains(&saved["activePath"]) {
                            return Err("Comfy 活动标签页失效。".into());
                        }
                        let key = format!(
                            "saved-workflow-tabs:{}",
                            text(&native.selected()["generationId"])?
                        );
                        self.service()?
                            .store
                            .lock()
                            .map_err(|_| CLOSED)?
                            .save_runtime_records(&json!({(key):saved}))?;
                    }
                    *native.editor.lock().map_err(|_| CLOSED)? = None;
                }
            }
            native.stop()?;
            *self.native.lock().map_err(|_| CLOSED)? = None;
        }
        Ok(())
    }
}

impl Workspace {
    fn backup_before_load(&self, native: &Native, cmd: &Value) -> Result<Value, String> {
        let generation = text(&native.selected()["generationId"])?;
        if cmd["generationId"] != generation {
            return Err(CLOSED.into());
        }
        let acquired = &cmd["acquired"];
        let invalid = "Comfy 工作流缓存格式不正确。";
        if !acquired.as_object().is_some_and(|map| map.len() == 2) {
            return Err(invalid.into());
        }
        let mut empty = true;
        for key in ["local", "session"] {
            let entries = acquired[key].as_object().ok_or(invalid)?;
            if !entries
                .iter()
                .all(|(k, v)| mixcat_connection::is_workflow_key(k) && v.is_string())
            {
                return Err(invalid.into());
            }
            empty &= entries.is_empty();
        }
        if !empty {
            let key = format!("legacy-workflow-backup:{generation}");
            let store = self.service.store.lock().map_err(|_| CLOSED)?;
            if store.runtime_record(&key)?.is_none() {
                store.save_runtime_records(&json!({(key):acquired}))?;
            }
        }
        Ok(json!({"ok":true}))
    }
}

impl Slot {
    pub fn detach(&self, epoch: &str, input: &Value) -> Result<(), String> {
        if self.bridge.generation()? != epoch || input["projectId"] != self.project_id {
            return Err(CLOSED.into());
        }
        let workspace = self
            .workspace
            .try_lock()
            .map_err(|_| BUSY)?
            .clone()
            .ok_or(CLOSED)?;
        let native = workspace.host.running().ok_or(CLOSED)?;
        if workspace.host.maintenance || workspace.service.pending_mutations() > 0 {
            return Err(BUSY.into());
        }
        if !native.ready(epoch) || input["instanceId"] != native.id() {
            return Err(CLOSED.into());
        }
        let snapshot = &input["snapshot"];
        Workspace::validate_snapshot(snapshot)?;
        let paths = snapshot["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tab| &tab["path"])
            .collect::<Vec<_>>();
        let saved = json!({"paths":paths,"activePath":snapshot["active"]["path"]});
        if input["savedTabs"] != saved {
            return Err("Comfy 工作流标签与快照不一致。".into());
        }
        let generation = text(&native.selected()["generationId"])?;
        let records = json!({(format!("saved-workflow-tabs:{generation}")):saved,(format!("detached-workspace:{generation}")):snapshot});
        {
            let store = workspace.service.store.lock().map_err(|_| CLOSED)?;
            if !store.recoverable_edits()?.is_empty() {
                return Err(BUSY.into());
            }
            store.save_runtime_records(&records)?;
        }
        native.keep_tracking(&workspace.runs)
    }
    pub fn guest(&self, cmd: &Value) -> Result<Value, String> {
        bounded(cmd)?;
        let epoch = self.bridge.generation()?;
        if cmd["generation"] != epoch || cmd["projectId"] != self.project_id {
            return Err(CLOSED.into());
        }
        let workspace = self
            .workspace
            .try_lock()
            .map_err(|_| BUSY)?
            .clone()
            .ok_or(CLOSED)?;
        let native = workspace.host.running().ok_or(CLOSED)?;
        if cmd["instanceId"] != native.id() {
            return Err(CLOSED.into());
        }
        if !native.ready(&epoch) {
            if cmd["type"] == "storage" {
                return workspace.backup_before_load(&native, cmd);
            }
            return Err(CLOSED.into());
        }
        if workspace.host.maintenance {
            return Err(BUSY.into());
        }
        match cmd["type"].as_str() {
            Some("admit") if cmd["source"]["instanceId"] == native.id() => {
                workspace
                    .service
                    .admit(text(&cmd["sessionId"])?, &cmd["source"], &cmd["payload"])
            }
            Some("queue")
                if cmd["request"]["type"] == "queue_graph"
                    && cmd["request"]["expected"]["instanceId"] == native.id() =>
            {
                workspace
                    .service
                    .native_queue(&self.project_id, &cmd["request"], &cmd["queue"])
            }
            _ => Err("Comfy 提交身份冲突。".into()),
        }
    }
    pub(super) fn layout(&self, command: &Value) -> Result<Value, String> {
        let generation = command["generation"]
            .as_u64()
            .filter(|n| (1..=9_007_199_254_740_991).contains(n))
            .ok_or("面板显示代次不正确。")?;
        if self.generation.load(Ordering::SeqCst) != generation {
            return Ok(Value::Null);
        }
        let bounds = command.get("bounds").ok_or("面板显示范围不正确。")?;
        let workspace = if bounds.is_null() {
            let Some(workspace) = self.workspace.lock().map_err(|_| CLOSED)?.clone() else {
                return Ok(Value::Null);
            };
            if workspace.host.running().is_none() {
                return Ok(Value::Null);
            }
            workspace
        } else {
            if ["x", "y", "width", "height"].iter().any(|k| {
                !bounds[*k]
                    .as_f64()
                    .is_some_and(|n| n.is_finite() && n >= 0.0)
            }) {
                return Err("面板显示范围不正确。".into());
            }
            let workspace = self.current()?;
            workspace.host.open()?;
            workspace
        };
        if self.generation.load(Ordering::SeqCst) == generation {
            workspace
                .host
                .rpc(&json!({"type":"layout","generation":generation,"bounds":bounds}))?;
        }
        Ok(Value::Null)
    }
}
