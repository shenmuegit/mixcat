//! The maintenance command is native-only. It holds the same project writer and
//! lifecycle lease as the live workspace and never opens a provider session.
use super::*;
use crate::comfy_rpc::now;
use crate::comfy_runtime::{
    self,
    updates::{self, ComfyUpdates, UpdateDriver},
};
use std::fs;

const ACTIVE: &str = "Comfy 有活动或受理不明的任务，维护未开始。";
pub(super) fn idle(store: &ComfyStore) -> Result<(), String> {
    if !store.recoverable_edits()?.is_empty()
        || store.active_runs()?.iter().any(|run| {
            run["waiting"] != false
                || matches!(
                    run["status"].as_str(),
                    Some("submitting" | "submission_unknown")
                )
        })
        || store.provider_jobs(None)?.iter().any(|job| {
            !matches!(
                job["status"].as_str(),
                Some("succeeded" | "failed" | "cancelled")
            ) && (job["waiting"] == true
                || job["submissionUncertain"] == true
                || matches!(
                    job["status"].as_str(),
                    Some(
                        "submitting"
                            | "submission_unknown"
                            | "cancel_requested"
                            | "needs_reconciliation"
                    )
                ))
        })
    {
        return Err(ACTIVE.into());
    }
    Ok(())
}

impl Workspace {
    fn capture(&self) -> Result<Value, String> {
        let snapshot = self.host.rpc(&json!({"type":"snapshot_workspace"}))?;
        Self::validate_snapshot(&snapshot)?;
        Ok(snapshot)
    }
    pub(super) fn validate_snapshot(snapshot: &Value) -> Result<(), String> {
        bounded(snapshot)?;
        for key in ["local", "session"] {
            if !snapshot[key]
                .as_object()
                .is_some_and(|obj| obj.values().all(Value::is_string))
            {
                return Err("Comfy 工作区缓存格式不正确。".into());
            }
        }
        let tabs = snapshot["tabs"]
            .as_array()
            .filter(|tabs| tabs.len() <= 1000)
            .ok_or("Comfy 标签页快照格式不正确。")?;
        for tab in tabs {
            text(&tab["path"])?;
            if tab["temporary"] != false
                || tab["modified"] != false
                || !tab["workflow"].is_object()
                || updates::native_workflow_content(&tab["workflow"])
                    != updates::native_workflow_content(&tab["initialState"])
            {
                return Err("Comfy 工作流尚未保存，请保存后重试。".into());
            }
        }
        let active = &snapshot["active"];
        if !active.is_null() && !tabs.iter().any(|tab| tab["path"] == active["path"]) {
            return Err("Comfy 活动标签页失效。".into());
        }
        Ok(())
    }
    fn maintain(self: &Arc<Self>, input: &Value) -> Result<Value, String> {
        let assets = native::assets()?;
        let store = self.service.store.clone();
        idle(&*store.lock().map_err(|_| CLOSED)?)?;
        let driver = ComfyUpdates::new(store.clone(), &assets, self.clone(), None);
        let operation = text(&input["operation"])?;
        let target = if operation == "prepare" {
            let manifest = &input["manifest"];
            comfy_runtime::validate_manifest(manifest)?;
            if input["tag"] != manifest["backend"]["tag"]
                || input["sha"] != manifest["backend"]["commit"]
                || input["tag"] != format!("v{}", text(&manifest["backend"]["version"])?)
                || !regex::Regex::new(r"^v\d+\.\d+\.\d+$")
                    .unwrap()
                    .is_match(text(&input["tag"])?)
            {
                return Err("已审查清单与明确 tag/SHA 不匹配。".into());
            }
            manifest.clone()
        } else {
            let id = text(&input["versionId"])?;
            if id.len() != 64
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            {
                return Err("激活或回退必须提供精确的完整组合 SHA-256 标识。".into());
            }
            match operation {
                "activate" => {
                    if !driver.catalog.candidates()?.iter().any(|v| {
                        v["selection"]["versionId"] == id
                            && v["qualifiedAt"]
                                .as_str()
                                .is_some_and(|t| chrono::DateTime::parse_from_rfc3339(t).is_ok())
                    }) {
                        return Err("指定完整组合没有已验证的候选。".into());
                    }
                }
                "rollback" => {
                    if !store
                        .lock()
                        .map_err(|_| CLOSED)?
                        .runtime_record(&format!("checkpoint:{id}"))?
                        .is_some_and(|v| v["workspace"].is_object())
                    {
                        return Err("指定完整组合没有兼容回退检查点。".into());
                    }
                }
                _ => return Err("Comfy 维护操作不正确。".into()),
            }
            let target = store
                .lock()
                .map_err(|_| CLOSED)?
                .runtime_record(&format!("combination:{id}"))?
                .filter(|value| !value.is_null())
                .ok_or("Comfy 完整组合记录不存在。")?;
            updates::verify_combination(&self.host.root, &target)?;
            for file in updates::EXTENSION_FILES {
                let path = assets.join("mixcat").join(file);
                crate::paths::check_path(&path)?;
                use sha2::{Digest, Sha256};
                if target["extensions"][file]
                    != format!(
                        "{:x}",
                        Sha256::digest(fs::read(path).map_err(|e| e.to_string())?)
                    )
                {
                    return Err(
                        "请求的完整组合与当前构建的适配层不同，请先准备并审查匹配的完整组合。"
                            .into(),
                    );
                }
            }
            target["manifest"].clone()
        };
        self.host.open()?;
        let root = &self.host.root;
        let mut candidate = None;
        let selection = match operation {
            "activate" => {
                let upgraded = driver.prepare_candidate(root, &target)?;
                if upgraded["selection"]["versionId"] != input["versionId"] {
                    return Err("重新验证产生的完整组合与请求 ID 不同。".into());
                }
                driver.activate_version(root, text(&input["versionId"])?)?
            }
            "rollback" => driver.rollback_version(root, text(&input["versionId"])?)?,
            _ => {
                let prepared = driver.prepare_candidate(root, &target)?;
                candidate = Some(prepared.clone());
                prepared["selection"].clone()
            }
        };
        let mut output = json!({"operation":operation,"projectId":self.host.id,"versionId":selection["versionId"],
            "generationId":selection["generationId"],"data":selection["data"]});
        if operation == "activate" {
            output["requalified"] = json!(true)
        }
        if let Some(candidate) = candidate {
            output["qualifiedAt"] = candidate["qualifiedAt"].clone();
            output["sourceVersionId"] = candidate["source"]["versionId"].clone();
        }
        Ok(output)
    }
}
impl UpdateDriver for Workspace {
    fn checkpoint(&self) -> Result<Value, String> {
        if self.service.pending_mutations() != 0 || !self.runs.can_close(None)? {
            return Err(ACTIVE.into());
        }
        idle(&*self.service.store.lock().map_err(|_| CLOSED)?)?;
        let snapshot = self.capture()?;
        self.runs.drain()?;
        idle(&*self.service.store.lock().map_err(|_| CLOSED)?)?;
        Ok(snapshot)
    }
    fn stop(&self) -> Result<(), String> {
        self.host.close_native(false)
    }
    fn start(&self, selection: &Value, combination: &Value) -> Result<(), String> {
        if self.host.running().is_some() || selection["versionId"] != combination["versionId"] {
            return Err(BUSY.into());
        }
        self.host.launch(|options| {
            comfy_runtime::start_selected_runtime(
                self.service.store.clone(),
                &native::assets()?,
                options,
                Some(selection),
            )
        })?;
        self.host.open()?;
        Ok(())
    }
    fn qualify(&self, selection: &Value, combination: &Value) -> Result<(), String> {
        let native = self.host.running().ok_or(CLOSED)?;
        if native.runtime().health()["healthy"] != true
            || native.session.combination["versionId"] != combination["versionId"]
        {
            return Err("Comfy 候选原生运行未就绪。".into());
        }
        let names = ["MixcatAPIText", "MixcatAPIImage", "MixcatAPIVideo"].map(String::from);
        let schema = native.runtime().inspect_nodes(&names, now() + 30_000)?;
        if !schema["nodes"].as_array().is_some_and(|nodes| {
            nodes.len() == names.len()
                && nodes.iter().any(|node| {
                    node["classType"] == "MixcatAPIVideo"
                        && node["outputs"]
                            .as_array()
                            .is_some_and(|types| types.contains(&json!("VIDEO")))
                })
        }) {
            return Err("Comfy 候选节点或 VIDEO 类型不兼容。".into());
        }
        let snapshot = self.capture()?;
        if !selection["workspace"].is_null()
            && updates::workspace_content(&snapshot)
                != updates::workspace_content(&selection["workspace"])
        {
            return Err("Comfy 候选的已保存工作流、标签页或子图不匹配。请重新准备候选。".into());
        }
        updates::verify_installed_combination(&self.host.root, selection, combination)
    }
}

impl Slot {
    pub fn maintain(&self, input: &Value) -> Result<Value, String> {
        let mut current = self.workspace.try_lock().map_err(|_| BUSY)?;
        if current.is_some() {
            return Err("Comfy 项目仍在使用，请先安全关闭画布。".into());
        }
        let workspace = Arc::new(Workspace::open(
            &self.root,
            &self.project_id,
            self.bridge.clone(),
            true,
        )?);
        *current = Some(workspace.clone());
        // Opening the candidate waits for the desktop to archive workflow storage.
        // The maintenance workspace rejects other operations while this call is in flight.
        drop(current);
        let result = workspace.maintain(input);
        let mut current = self.workspace.lock().map_err(|_| CLOSED)?;
        if !current
            .as_ref()
            .is_some_and(|value| Arc::ptr_eq(&workspace, value))
        {
            return Err(CLOSED.into());
        }
        workspace.host.close_native(false)?;
        workspace.service.close()?;
        *current = None;
        result
    }
}
