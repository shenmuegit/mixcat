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
    let issue_type = |value: &Value| {
        if value["kind"] == "todo" {
            value
                .get("legacyTodoType")
                .cloned()
                .unwrap_or_else(|| json!("task"))
        } else {
            value["issueType"].clone()
        }
    };
    item["body"] == material["body"]
        && item["acceptance"] == material["acceptance"]
        && issue_type(item) == issue_type(material)
}

use crate::paths::{check_path, check_root};

pub fn load_projects(root: &Path) -> Result<Catalog, String> {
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
        match Project::open(&path) {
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
                unavailable.push(json!({"id":format!("unavailable-{}",&digest[..24]),"root":path,"name":name,"status":"blocked","mode":"codex","updatedAt":"","unavailable":error}));
            }
        }
    }
    Ok(Catalog {
        projects,
        unavailable,
    })
}

pub fn has_unfinished_work(state: &Value) -> bool {
    let persisted = state["project"]["mode"].as_str().unwrap_or("codex");
    if persisted == "demo" {
        return false;
    }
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
    if persisted == "demo" {
        return "demo";
    }
    if has_unfinished_work(state) {
        persisted
    } else {
        active_agent.as_str()
    }
}

impl Project {
    pub(crate) fn open(root: &Path) -> Result<Self, String> {
        check_root(root)?;
        let file = root.join(crate::state::PROJECT_STATE_FILE);
        check_path(&file)?;
        if !file.exists() {
            return Err("项目状态缺失，请核对目录后重试。".into());
        }
        crate::files::database_paths(&file, true)?;
        let (schema, body) = crate::storage::read_project(&file, root)?;
        let mut state = crate::state::decode(root, schema, &body)?;
        crate::workflow_state::recover(&mut state);
        Ok(Self::Snapshot(state))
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
        project.insert(
            "mode".into(),
            json!(effective_mode(state, active_agent)),
        );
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
                if let Self::Owned(workflow) = self {
                    if session["threads"][mode]
                        .as_str()
                        .is_some_and(|id| workflow.history_pending(id))
                    {
                        result.insert("historyPending".into(), json!(true));
                    }
                }
                result.entry("status").or_insert_with(|| json!("idle"));
                Value::Object(result)
            })
            .collect();
        let nodes: Vec<Value> = state["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|node| {
                let mut result = node.as_object().cloned().unwrap_or_default();
                result.remove("threads");
                result.insert("threadId".into(), node["threads"][mode].clone());
                if let Self::Owned(workflow) = self {
                    if node["threads"][mode]
                        .as_str()
                        .is_some_and(|id| workflow.history_pending(id))
                    {
                        result.insert("historyPending".into(), json!(true));
                    }
                }
                result.entry("status").or_insert_with(|| json!("idle"));
                Value::Object(result)
            })
            .collect();
        let archived: Vec<Value> = state["archivedNodes"].as_array().into_iter().flatten().map(|node| json!({"id":node["id"],"name":node["name"],"threadId":node["threads"][mode]})).collect();
        let tasks: Vec<Value> = state["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| {
                let mut result = task.as_object().cloned().unwrap_or_default();
                for key in [
                    "nodeSnapshot",
                    "terminal",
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
                    if matches!(self,Self::Owned(owner) if owner.can_steer(task)) {
                        result.insert("canSteer".into(), json!(true));
                    }
                }
                Value::Object(result)
            })
            .collect();
        let messages: Vec<Value> = state["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|message| {
                let mut item = Map::new();
                for key in [
                    "message_id",
                    "target_task_id",
                    "accepted_at",
                    "sourceTaskId",
                    "fromNodeId",
                    "fromName",
                    "toNodeId",
                    "toName",
                    "edgeSnapshot",
                ] {
                    item.insert(key.into(), message[key].clone());
                }
                item.insert("replyTo".into(), message["request"]["reply_to"].clone());
                Value::Object(item)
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
                    "checkpointId",
                    "checkpointRevision",
                    "version",
                    "requestId",
                    "nodeId",
                    "taskId",
                    "threadId",
                    "turnId",
                    "callId",
                    "title",
                    "content",
                    "attachments",
                    "sourceFiles",
                    "upstreamDependencies",
                    "bundleHash",
                    "status",
                    "createdAt",
                    "decision",
                    "supersededBy",
                    "kind",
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
        for entry in &mut conversation {
            if entry["direction"] == "event" && entry["content"]["type"] == "messageSent" {
                if let Some(message) = state["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|message| {
                        message["message_id"] == entry["messageId"]
                            && message["fromNodeId"] == entry["nodeId"]
                    })
                {
                    entry["sentMessage"] = json!({"content":message["request"]["content"]});
                    entry["attachments"] = message["attachments"].clone();
                }
            }
        }
        conversation.sort_by_key(|entry| entry["seq"].as_u64().unwrap_or(0));
        let mut result = json!({
            "project":self.summary_for(active_agent),"managementRevision":state["management"]["revision"].as_u64().unwrap_or(0),
            "sessions":sessions,
            "nodes":nodes,"archivedNodes":archived,"tasks":tasks,"handoffs":state["handoffs"],"activities":state["activities"],
            "resumeNodeIds":state.get("pauseSnapshot").cloned().unwrap_or_else(|| json!([])),
            "reviewPolicy":state["reviewPolicy"],"humanReviews":reviews,"messages":messages,
            "edges":state.get("edges").cloned().unwrap_or_else(|| json!([])),
            "groups":state.get("groups").cloned().unwrap_or_else(|| json!([])),
            "edgeLayouts":state.get("edgeLayouts").cloned().unwrap_or_else(|| json!({})),
            "conversation":conversation,"requests":match self {Self::Owned(owner)=>owner.pending_requests(), _=>Vec::new()}
        });
        if let Some(progress) = state.get("templateSetup") {
            let mut progress = progress.clone();
            if progress["status"] == "partial"
                && progress["blocked"] != true
                && progress["items"].as_array().is_some_and(|items| {
                    !items.is_empty() && items.iter().all(|item| item["state"] == "skipped")
                })
            {
                progress["status"] = json!("complete");
            }
            result["templateSetup"] = progress;
        }
        result
    }
}
