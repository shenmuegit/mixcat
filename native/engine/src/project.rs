use crate::paths::{check_path, check_root};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub enum Project {
    Snapshot(Value),
    Owned(Box<crate::workflow::Workflow>),
}
pub struct Catalog {
    pub projects: Vec<Project>,
    pub unavailable: Vec<Value>,
}

fn material_matches(item: Option<&Value>, material: &Value) -> bool {
    let Some(item) = item else {
        return false;
    };
    if !item["deletedAt"].is_null() {
        return false;
    }
    if let Some(comment_id) = material["commentId"].as_str() {
        return item["comments"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|comment| comment["id"] == comment_id)
            .is_some_and(|comment| {
                comment["body"] == material["body"]
                    && comment["createdAt"] == material["createdAt"]
                    && comment["author"] == material["author"]
            });
    }
    if item["kind"] != material["kind"] {
        return false;
    }
    if item["kind"] == "document" {
        return item["fileHash"] == material["hash"];
    }
    item["body"] == material["body"]
        && item["acceptance"] == material["acceptance"]
        && item["issueType"] == material["issueType"]
}

pub fn load_projects_with_mode(root: &Path, default_mode: &str) -> Result<Catalog, String> {
    check_root(root)?;
    if !root.is_dir() {
        return Err("Workbench root does not exist".into());
    }
    let catalog = root.join(".runtime/client/projects.json");
    check_path(&catalog)?;
    if !catalog.exists() {
        return Ok(Catalog {
            projects: Vec::new(),
            unavailable: Vec::new(),
        });
    }
    let value: Value = serde_json::from_slice(&fs::read(catalog).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let roots = value.as_array().ok_or("项目索引格式损坏。")?;
    let mut projects = Vec::new();
    let mut unavailable = Vec::new();
    for value in roots {
        let path = PathBuf::from(value.as_str().ok_or("项目索引格式损坏。")?);
        match Project::open_with_mode(&path, default_mode) {
            Ok(project) => {
                if !projects
                    .iter()
                    .any(|existing: &Project| existing.id() == project.id())
                {
                    projects.push(project);
                }
            }
            Err(error) => {
                let lower = path.to_string_lossy().to_lowercase();
                let digest = format!("{:x}", Sha256::digest(lower.as_bytes()));
                let name = path
                    .file_name()
                    .map(|name| name.to_string_lossy())
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| path.to_string_lossy());
                unavailable.push(json!({
                    "id": format!("unavailable-{}", &digest[..24]),
                    "root": path,
                    "name": name,
                    "status": "blocked",
                    "mode": default_mode,
                    "updatedAt": "",
                    "unavailable": error
                }));
            }
        }
    }
    Ok(Catalog {
        projects,
        unavailable,
    })
}

pub fn has_unfinished_work(state: &Value) -> bool {
    let has_pending_reviews = state["humanReviews"]
        .as_array()
        .is_some_and(|reviews| reviews.iter().any(|r| r["status"] == "pending"));
    let has_unfinished_tasks = state["tasks"].as_array().is_some_and(|tasks| {
        tasks.iter().any(|task| {
            !matches!(
                task["status"].as_str(),
                Some("completed" | "failed" | "cancelled")
            )
        })
    });
    has_pending_reviews || has_unfinished_tasks
}

pub fn effective_mode(state: &Value, active_agent: crate::agent_protocol::AgentId) -> &str {
    let persisted = state["project"]["mode"].as_str().unwrap_or("codex");
    if has_unfinished_work(state) {
        persisted
    } else {
        active_agent.as_str()
    }
}

impl Project {
    fn read_existing_snapshot(root: &Path, missing_error: &str) -> Result<Self, String> {
        let file = root.join(crate::state::PROJECT_STATE_FILE);
        check_path(&file)?;
        if !file.exists() {
            return Err(missing_error.into());
        }
        crate::files::database_paths(&file, true)?;
        let (schema, body) = crate::storage::read_project(&file, root)?;
        let mut state = crate::state::decode(root, schema, &body)?;
        crate::workflow_state::recover(&mut state);
        Ok(Self::Snapshot(state))
    }

    pub(crate) fn open_readonly(root: &Path) -> Result<Self, String> {
        check_root(root)?;
        Self::read_existing_snapshot(
            root,
            "项目状态缺失（只读检查不会自动升级或改写旧版项目数据），请先在 Mixcat 中打开项目。",
        )
    }

    pub(crate) fn open_with_mode(root: &Path, default_mode: &str) -> Result<Self, String> {
        check_root(root)?;
        if root.is_dir() {
            if let Some(store) =
                crate::registration::upgrade_legacy_if_needed(root, default_mode)?
            {
                let mut state = store.current().clone();
                drop(store);
                crate::workflow_state::recover(&mut state);
                return Ok(Self::Snapshot(state));
            }
        }
        Self::read_existing_snapshot(root, "项目状态缺失，请核对目录后重试。")
    }

    pub fn state(&self) -> &Value {
        match self {
            Self::Snapshot(state) => state,
            Self::Owned(workflow) => workflow.state(),
        }
    }

    pub fn id(&self) -> &str {
        self.state()["project"]["id"].as_str().unwrap()
    }

    pub fn is_busy_for_runtime_switch(&self) -> bool {
        match self {
            Self::Snapshot(state) => has_unfinished_work(state),
            Self::Owned(workflow) => workflow.is_busy_for_runtime_switch(),
        }
    }

    pub fn summary_for(&self, active_agent: crate::agent_protocol::AgentId) -> Value {
        let state = self.state();
        let mut project = state["project"].as_object().unwrap().clone();
        project.remove("goal");
        project.insert("mode".into(), json!(effective_mode(state, active_agent)));
        Value::Object(project)
    }

    pub fn snapshot_for(&self, active_agent: crate::agent_protocol::AgentId) -> Value {
        let state = self.state();
        let mode = effective_mode(state, active_agent);
        let sessions: Vec<Value> = state["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|session| {
                let mut result = session.as_object().cloned().unwrap_or_default();
                result.remove("threads");
                result.insert("nativeThreadId".into(), session["threads"][mode].clone());
                let history_pending = matches!(
                    self,
                    Self::Owned(workflow)
                        if session["threads"][mode]
                            .as_str()
                            .is_some_and(|id| workflow.history_pending(id))
                );
                result.insert("historyPending".into(), json!(history_pending));
                result.entry("status").or_insert_with(|| json!("idle"));
                Value::Object(result)
            })
            .collect();
        let tasks: Vec<Value> = state["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| {
                let mut result = task.as_object().cloned().unwrap_or_default();
                for key in [
                    "sessionSnapshot",
                    "runId",
                    "nativeInput",
                    "mode",
                    "stopRequested",
                    "pauseRequested",
                    "previousTurnIds",
                    "resumeCount",
                ] {
                    result.remove(key);
                }
                if (task["status"] == "queued"
                    || task["status"] == "needs_reconciliation" && !task["steering"].is_null())
                    && crate::workflow_state::controls::is_user_message(state, task)
                {
                    result.insert("userMessage".into(), json!(true));
                    if matches!(self, Self::Owned(owner) if owner.can_steer(task)) {
                        result.insert("canSteer".into(), json!(true));
                    }
                }
                Value::Object(result)
            })
            .collect();
        let reviews: Vec<Value> = state["humanReviews"]
            .as_array()
            .unwrap()
            .iter()
            .map(|review| {
                let mut item = Map::new();
                for key in [
                    "id",
                    "projectId",
                    "kind",
                    "reviewKey",
                    "version",
                    "requestId",
                    "sessionId",
                    "taskId",
                    "nativeThreadId",
                    "turnId",
                    "callId",
                    "title",
                    "content",
                    "attachments",
                    "sourceFiles",
                    "bundleHash",
                    "status",
                    "createdAt",
                    "decision",
                    "supersededBy",
                    "itemMaterials",
                ] {
                    if let Some(value) = review.get(key) {
                        item.insert(key.into(), value.clone());
                    }
                }
                if let (Some(materials), Some(items)) = (
                    review["itemMaterials"].as_array(),
                    state["management"]["items"].as_array(),
                ) {
                    item.insert(
                        "materialsCurrent".into(),
                        json!(materials.iter().all(|material| material_matches(
                            items.iter().find(|item| item["id"] == material["id"]),
                            material
                        ))),
                    );
                }
                Value::Object(item)
            })
            .collect();
        let mut conversation = state["conversation"].as_array().unwrap().clone();
        conversation.sort_by_key(|entry| entry["seq"].as_u64().unwrap_or(0));
        json!({
            "project": self.summary_for(active_agent),
            "managementRevision": state["management"]["revision"].as_u64().unwrap_or(0),
            "sessions": sessions,
            "tasks": tasks,
            "activities": state["activities"],
            "humanReviews": reviews,
            "conversation": conversation,
            "requests": match self {
                Self::Owned(owner) => owner.pending_requests(),
                _ => Vec::new(),
            },
        })
    }
}
