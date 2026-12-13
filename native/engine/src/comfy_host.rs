//! One workspace per registered project. The desktop owns the browser, while the
//! engine owns the database, credentials and accepted operations.
use crate::{
    comfy_artifacts::verified_path,
    comfy_runs::{ComfyRuns, RunHost},
    comfy_service::{ComfyService, ComfyServiceHost},
    comfy_store::{
        validation::{bounded, text, validate_request},
        ComfyStore,
    },
    comfy_vault::Vault,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
};

const CLOSED: &str = "Comfy 项目已关闭。";
mod maintenance;
mod native;
#[cfg(test)]
mod tests;
const BUSY: &str = "Comfy 正在准备、编辑或有待核对编辑，请处理后再关闭项目。";

pub struct Slot {
    bridge: Arc<crate::comfy_rpc::Bridge>,
    root: PathBuf,
    project_id: String,
    workspace: Mutex<Option<Arc<Workspace>>>,
    generation: AtomicU64,
}

impl Slot {
    pub fn new(root: &Path, id: &str, bridge: Arc<crate::comfy_rpc::Bridge>) -> Self {
        Self {
            bridge,
            root: root.into(),
            project_id: id.into(),
            workspace: Mutex::new(None),
            generation: AtomicU64::new(0),
        }
    }
    fn current(&self) -> Result<Arc<Workspace>, String> {
        // Summary, providers, runs and versions mount together. Let those
        // readers share the workspace being initialized by the first reader.
        let mut current = self.workspace.lock().map_err(|_| CLOSED)?;
        if let Some(active) = current.as_ref() {
            if active.host.maintenance {
                return Err(BUSY.into());
            }
            return Ok(active.clone());
        }
        let active = Arc::new(Workspace::open(
            &self.root,
            &self.project_id,
            self.bridge.clone(),
            false,
        )?);
        *current = Some(active.clone());
        Ok(active)
    }
    pub fn command(&self, command: &Value, settings: bool) -> Result<Value, String> {
        bounded(command)?;
        if settings {
            let workspace = self.current()?;
            let reply = workspace
                .host
                .vault
                .handle(command, |id, rev| workspace.runs.assert_mutable(id, rev))?;
            if command["op"] != "list" {
                if let Some(native) = workspace.host.running() {
                    let _ = native.runtime().connections_changed();
                }
            }
            return Ok(reply);
        }
        let result = match command["type"].as_str() {
            Some("bind") => json!({"generation":self.generation.fetch_add(1, Ordering::SeqCst)+1}),
            Some("layout") => self.layout(command)?,
            Some("close" | "retry") => {
                self.close(false)?;
                Value::Null
            }
            Some("versions") => {
                let workspace = self.current()?;
                let store = workspace.service.store.lock().map_err(|_| CLOSED)?;
                let recovery=store.recoverable_edits()?.iter().map(|v|json!({"requestId":v["requestId"],"beforeVersionId":v["beforeVersionId"]})).collect::<Vec<_>>();
                json!({"versions":store.list_versions()?,"recovery":recovery})
            }
            Some("runs") => self.current()?.runs.list(
                command.get("cursor").map(text).transpose()?,
                command.get("selectedRunId").map(text).transpose()?,
            )?,
            Some("feedback") => self
                .current()?
                .feedback(text(&command["runId"])?, text(&command["assetId"])?)?,
            Some("request") => {
                let request = &command["request"];
                if request["type"] == "apply_graph" {
                    return Err("Comfy 工作区操作不受支持。".into());
                }
                self.request(request, &json!({"kind":"user"}))?
            }
            _ => return Err("Comfy 工作区操作不受支持。".into()),
        };
        bounded(&result)?;
        Ok(result)
    }
    pub fn request(&self, request: &Value, actor: &Value) -> Result<Value, String> {
        validate_request(request)?;
        let workspace = self.current()?;
        let reply = match request["type"].as_str() {
            Some("summary") => {
                json!({"runtime":workspace.host.status(),"providers":workspace.host.vault.profiles()?,"recentRuns":workspace.runs.recent()?})
            }
            Some("inspect_nodes") => {
                let deadline = crate::comfy_rpc::now() + 30_000;
                let types = request["nodeTypes"]
                    .as_array()
                    .ok_or("Comfy 节点类型格式不正确。")?;
                if !(1..=50).contains(&types.len()) {
                    return Err("请提供 1–50 个原生节点类型。".into());
                }
                let names = types
                    .iter()
                    .map(|v| text(v).map(str::to_owned))
                    .collect::<Result<Vec<_>, _>>()?;
                workspace
                    .host
                    .open()?
                    .runtime()
                    .inspect_nodes(&names, deadline)?
            }
            Some("queue_graph") => {
                workspace
                    .runs
                    .queue(&request["expected"], text(&request["requestId"])?, actor)?
            }
            _ => workspace
                .service
                .handle(&self.project_id, request, actor, None)?,
        };
        bounded(&reply)?;
        Ok(reply)
    }
    pub fn close(&self, deleting: bool) -> Result<(), String> {
        let mut current = self.workspace.try_lock().map_err(|_| BUSY)?;
        if deleting && current.is_none() {
            *current = Some(Arc::new(Workspace::open(
                &self.root,
                &self.project_id,
                self.bridge.clone(),
                false,
            )?));
        }
        let Some(workspace) = current.as_ref() else {
            return Ok(());
        };
        if Arc::strong_count(workspace) != 1 || workspace.service.pending_mutations() > 0 {
            return Err(BUSY.into());
        }
        let instance = workspace.host.running();
        let instance = instance.as_ref().map_or("", |v| v.id());
        for run in workspace.runs.active_operations(Some(instance))?["runs"]
            .as_array()
            .into_iter()
            .flatten()
        {
            workspace.runs.reconcile(text(&run["id"])?)?;
        }
        if !workspace.runs.can_close(Some(instance))? {
            return Err("Comfy 有活动运行；请先停止等待，再关闭项目。".into());
        }
        if deleting {
            let retained = workspace.runs.active_operations(None)?;
            let store = workspace.service.store.lock().map_err(|_| CLOSED)?;
            if !store.recoverable_edits()?.is_empty() {
                return Err(BUSY.into());
            }
            if !store.active_runs()?.is_empty()
                || retained["retainedJobs"]
                    .as_array()
                    .is_some_and(|jobs| !jobs.is_empty())
            {
                return Err("Comfy 有未完成或状态待核对的运行；停止等待不会取消远端任务，请核对后再删除项目。".into());
            }
        }
        workspace.host.close_native(deleting)?;
        workspace.runs.suspend()?;
        workspace.service.close()?;
        *current = None;
        Ok(())
    }
}

struct Workspace {
    host: Arc<Host>,
    service: Arc<ComfyService>,
    runs: Arc<ComfyRuns>,
    _lease: Mutex<crate::comfy_runtime::LifecycleLease>,
}

impl Workspace {
    fn open(
        root: &Path,
        id: &str,
        bridge: Arc<crate::comfy_rpc::Bridge>,
        maintenance: bool,
    ) -> Result<Self, String> {
        crate::paths::check_root(root)?;
        crate::deletion::require_project_directory_writable(root)?;
        let lease = crate::comfy_runtime::LifecycleLease::acquire(root)?;
        let store = ComfyStore::open(root, id)?;
        if maintenance {
            maintenance::idle(&store)?;
        }
        let store = Arc::new(Mutex::new(store));
        let host = Arc::new(Host {
            maintenance,
            bridge,
            native: Mutex::new(None),
            starting: Mutex::new(()),
            root: root.into(),
            id: id.into(),
            vault: Vault::new(root),
            runs: OnceLock::new(),
            service: OnceLock::new(),
        });
        let runs = ComfyRuns::new(store.clone(), host.clone())?;
        let service = Arc::new(ComfyService::new(store, host.clone()));
        host.runs.set(Arc::downgrade(&runs)).map_err(|_| CLOSED)?;
        host.service
            .set(Arc::downgrade(&service))
            .map_err(|_| CLOSED)?;
        if !maintenance {
            runs.recover()?;
        }
        Ok(Self {
            host,
            runs,
            service,
            _lease: Mutex::new(lease),
        })
    }

    fn feedback(&self, id: &str, asset_id: &str) -> Result<Value, String> {
        let run = self.runs.read(id)?;
        let find = |key: &str| run[key].as_array()?.iter().find(|a| a["id"] == asset_id);
        let output = find("assets");
        let artifact = output
            .or_else(|| find("recoveredAssets"))
            .ok_or("该成果不属于指定运行。")?;
        let path = verified_path(&self.host.root, artifact)?;
        let label = if output.is_some() {
            "原生工作流成果"
        } else {
            "恢复的供应商中间产物，原生后处理未完成"
        };
        let relative = text(&artifact["relativePath"])?;
        let body=format!("请依据这次实际输出继续修改并按我的反馈创建一次新的运行。\nComfy 运行：{id}（{}）\n{label}：{relative}\nSHA256：{}\n工作流上下文：{}",
            text(&run["status"])?,text(&artifact["sha256"])?,run["observation"]);
        let attachment = if artifact["mime"]
            .as_str()
            .is_some_and(|v| v.starts_with("image/"))
        {
            json!({"type":"localImage","path":path})
        } else {
            json!({"type":"text","text":format!("附件：{relative}\n项目内文件：{}",path.display()),"text_elements":[]})
        };
        Ok(json!({"path":path,"text":body,"attachments":[attachment]}))
    }
}

struct Host {
    maintenance: bool,
    bridge: Arc<crate::comfy_rpc::Bridge>,
    native: Mutex<Option<Arc<native::Native>>>,
    starting: Mutex<()>,
    root: PathBuf,
    id: String,
    vault: Vault,
    runs: OnceLock<Weak<ComfyRuns>>,
    service: OnceLock<Weak<ComfyService>>,
}
impl Host {
    fn runs(&self) -> Result<Arc<ComfyRuns>, String> {
        self.runs.get().and_then(Weak::upgrade).ok_or(CLOSED.into())
    }
    fn service(&self) -> Result<Arc<ComfyService>, String> {
        self.service
            .get()
            .and_then(Weak::upgrade)
            .ok_or(CLOSED.into())
    }
}
impl RunHost for Host {
    fn profiles(&self) -> Result<Value, String> {
        self.vault.profiles()
    }
    fn with_credential(
        &self,
        id: &str,
        revision: u64,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Value> {
        if self.maintenance {
            return Err(
                json!({"code":"configuration","message":"维护宿主不能调用供应商凭据或执行模型。","outcome":"not_submitted"}),
            );
        }
        self.vault.with_credential(id, revision, action)
    }
    fn native_queue(
        &self,
        expected: &Value,
        request_id: &str,
        actor: &Value,
    ) -> Result<Value, String> {
        self.service()?.handle(
            &self.id,
            &json!({"type":"queue_graph","expected":expected,"requestId":request_id}),
            actor,
            None,
        )
    }
    fn native_inspect(&self, id: &str) -> Result<Value, String> {
        match self.running() {
            Some(n) => n.runtime().inspect(id),
            None => Ok(json!({})),
        }
    }
    fn native_stop(&self, id: &str) -> Result<Value, String> {
        let Some(native) = self.running() else {
            return Ok(Value::Null);
        };
        let current = self
            .service()?
            .store
            .lock()
            .map_err(|_| CLOSED)?
            .run_for_prompt(id)?;
        if !current.is_some_and(|run| run["observation"]["instanceId"] == native.id()) {
            return Ok(Value::Null);
        }
        native.runtime().stop_prompt(id)
    }
    fn native_data(&self) -> Option<String> {
        self.running()?.selected()["data"]
            .as_str()
            .map(str::to_owned)
    }
}
impl ComfyServiceHost for Host {
    fn graph(&self, request: Value) -> Result<Value, String> {
        self.rpc(&request)
    }
    fn queue_available(&self) -> bool {
        true
    }
    fn prepare(&self, request: Value) -> Result<Value, String> {
        self.rpc(&request)
    }
    fn submit(&self, payload: Value) -> Result<Value, String> {
        self.running().ok_or(CLOSED)?.runtime().submit(&payload)
    }
    fn reconcile(&self, id: &str) -> Result<Option<String>, String> {
        Ok(self.native_inspect(id)?["status"]
            .as_str()
            .map(str::to_owned))
    }
    fn validate(&self, payload: &Value) -> Result<(), String> {
        self.runs()?.validate_prompt(payload)
    }
    fn read_run(&self, id: &str) -> Option<Result<Value, String>> {
        Some(self.runs().and_then(|runs| runs.read(id)))
    }
    fn stop_run(&self, id: &str, action: &str) -> Option<Result<Value, String>> {
        Some(self.runs().and_then(|runs| runs.stop(id, action)))
    }
    fn close_runs(&self) -> Result<(), String> {
        self.runs()?.close()
    }
}
