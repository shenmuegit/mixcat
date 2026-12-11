use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub struct Project {
    state: Value,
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

pub(crate) fn check_path(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(ancestor) {
            #[cfg(windows)]
            let linked = {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let linked = meta.is_symlink();
            if linked {
                return Err(format!(
                    "Directory links are not supported: {}",
                    ancestor.display()
                ));
            }
        }
    }
    Ok(())
}

fn check_root(root: &Path) -> Result<(), String> {
    let text = root.to_string_lossy();
    if !root.is_absolute()
        || text.to_ascii_lowercase().starts_with("c:")
        || text.starts_with("\\\\")
    {
        return Err("请选择非 C 盘的本地项目绝对路径。".into());
    }
    check_path(root)
}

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

impl Project {
    fn open(root: &Path) -> Result<Self, String> {
        check_root(root)?;
        let file = root.join(".mixcat/state/workflow.sqlite");
        check_path(&file)?;
        if !file.exists() {
            return Err("项目状态缺失，请核对目录后重试。".into());
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            check_path(&PathBuf::from(format!("{}{suffix}", file.display())))?;
        }
        let (schema, body) = crate::storage::read_project(&file, root)?;
        if !(1..=4).contains(&schema) {
            return Err("项目数据版本不受当前应用支持。".into());
        }
        let mut state: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        let summary = state
            .get("project")
            .and_then(Value::as_object)
            .ok_or("项目摘要格式不正确，无法读取或保存。")?;
        for field in ["id", "name", "root", "status", "mode", "updatedAt"] {
            if !summary.get(field).is_some_and(Value::is_string) {
                return Err("项目摘要格式不正确，无法读取或保存。".into());
            }
        }
        if ![
            "idle",
            "running",
            "pausing",
            "paused",
            "blocked",
            "completed",
        ]
        .contains(&state["project"]["status"].as_str().unwrap())
            || !["codex", "demo"].contains(&state["project"]["mode"].as_str().unwrap())
            || state["project"].get("template").is_some_and(|value| {
                ![
                    "research-analysis",
                    "content-creation",
                    "bug-fix",
                    "web-product",
                    "comfyui",
                ]
                .contains(&value.as_str().unwrap_or(""))
            })
        {
            return Err("项目摘要格式不正确，无法读取或保存。".into());
        }
        let stored_root = Path::new(state["project"]["root"].as_str().unwrap());
        if stored_root.canonicalize().map_err(|e| e.to_string())?
            != root.canonicalize().map_err(|e| e.to_string())?
        {
            return Err("该项目数据记录了不同的原始目录。MVP 暂不支持复制或搬迁会话数据，请使用原目录或全新的项目目录。".into());
        }
        if schema < 4 {
            if state["reviewPolicy"].is_null() {
                state["reviewPolicy"] = json!({"revision":0,"checkpoints":[]});
            }
            if state["humanReviews"].is_null() {
                state["humanReviews"] = json!([]);
            }
        }
        crate::history::migrate(&mut state)?;
        for field in [
            "nodes",
            "tasks",
            "handoffs",
            "activities",
            "conversation",
            "messages",
            "humanReviews",
        ] {
            if !state.get(field).is_some_and(Value::is_array) {
                return Err(format!("Invalid project array: {field}"));
            }
        }
        if !state["reviewPolicy"].is_object()
            || !state["reviewPolicy"]["revision"]
                .as_u64()
                .is_some_and(|revision| revision <= 9_007_199_254_740_991)
            || !state["reviewPolicy"]["checkpoints"].is_array()
        {
            return Err("项目核对数据缺失或格式不正确，无法读取或保存。".into());
        }
        Ok(Self { state })
    }

    pub fn id(&self) -> &str {
        self.state["project"]["id"].as_str().unwrap()
    }

    pub fn summary(&self) -> Value {
        let mut project = self.state["project"].as_object().unwrap().clone();
        project.remove("goal");
        Value::Object(project)
    }

    pub fn snapshot(&self) -> Value {
        let state = &self.state;
        let mode = state["project"]["mode"].as_str().unwrap();
        let nodes: Vec<Value> = state["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| {
                let mut result = node.as_object().cloned().unwrap_or_default();
                result.remove("threads");
                result.insert("threadId".into(), node["threads"][mode].clone());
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
                let can_show_user = (task["status"] == "queued"
                    || task["status"] == "needs_reconciliation" && !task["steering"].is_null())
                    && task["nativeInput"]
                        .as_array()
                        .is_some_and(|items| !items.is_empty())
                    && task["incomingMessageId"].is_null()
                    && !state["handoffs"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["id"] == task["id"])
                    && state["conversation"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|entry| {
                            entry["id"] == format!("input:{}", task["id"].as_str().unwrap())
                                && entry["source"]["kind"] == "user"
                        });
                if can_show_user {
                    result.insert("userMessage".into(), json!(true));
                }
                Value::Object(result)
            })
            .collect();
        let messages: Vec<Value> = state["messages"]
            .as_array()
            .unwrap()
            .iter()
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
                if let Some(message) =
                    state["messages"]
                        .as_array()
                        .unwrap()
                        .iter()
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
            "project":self.summary(),"managementRevision":state["management"]["revision"].as_u64().unwrap_or(0),
            "nodes":nodes,"archivedNodes":archived,"tasks":tasks,"handoffs":state["handoffs"],"activities":state["activities"],
            "resumeNodeIds":state.get("pauseSnapshot").cloned().unwrap_or_else(|| json!([])),
            "reviewPolicy":state["reviewPolicy"],"humanReviews":reviews,"messages":messages,
            "edges":state.get("edges").cloned().unwrap_or_else(|| json!([])),
            "groups":state.get("groups").cloned().unwrap_or_else(|| json!([])),
            "edgeLayouts":state.get("edgeLayouts").cloned().unwrap_or_else(|| json!({})),
            "conversation":conversation,"requests":[]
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
