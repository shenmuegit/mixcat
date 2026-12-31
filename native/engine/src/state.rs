use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

pub const PROJECT_STATE_FILE: &str = ".mixcat/state/project.sqlite";
pub const PROJECT_SCHEMA_VERSION: i64 = 1;

pub const SESSION_TOOLS: &[&str] = &[
    "get_project_context",
    "read_history",
    "request_review",
    "get_review",
    "search_project_items",
    "get_project_item",
    "update_project_item",
];

pub const COMFY_TOOLS: &[&str] = &[
    "get_comfy_workflow",
    "apply_comfy_workflow",
    "restore_comfy_workflow",
    "inspect_comfy_nodes",
    "run_comfy_workflow",
    "get_comfy_run",
    "stop_comfy_run",
];

pub fn is_allowed_session_tool(tool_name: &str, comfy_project: bool) -> bool {
    SESSION_TOOLS.contains(&tool_name) || (comfy_project && COMFY_TOOLS.contains(&tool_name))
}

const COMFY_ASSISTANT_INSTRUCTIONS: &str = "根据用户需求搭建、运行和调试当前 ComfyUI 工作流，依据实际画布、运行状态和生成成果回答。需要用户补充信息、选择方案或确认结果时，由你主动用 request_review 提问（kind 为 question，在 content 中写清实际问题，使用稳定 request_id；多个选项按 A. 选项、B. 选项、C. 选项逐行列出），提交后正常结束本轮等待用户回答。";

const RETIRED_ROOT_FIELDS: &[&str] = &[
    "nodes",
    "archivedNodes",
    "edges",
    "edgeLayouts",
    "groups",
    "handoffs",
    "messages",
    "reviewPolicy",
    "workflowReceipts",
    "pauseSnapshot",
    "templateSetup",
];

const VALID_PROJECT_STATUSES: &[&str] = &[
    "idle",
    "running",
    "pausing",
    "paused",
    "blocked",
    "completed",
];

const VALID_SESSION_STATUSES: &[&str] = &[
    "idle",
    "starting",
    "running",
    "pausing",
    "resuming",
    "paused",
    "queued",
    "blocked",
    "completed",
];

pub fn initial_project_state(
    root: &Path,
    id: String,
    name: String,
    mode: &str,
    comfy: bool,
    now: &str,
) -> Value {
    let mut project = json!({
        "id": id,
        "name": name,
        "root": root,
        "status": "idle",
        "mode": mode,
        "updatedAt": now,
    });
    if comfy {
        project["template"] = json!("comfyui");
    }

    let initial_session = if comfy {
        let tools: Vec<&str> = SESSION_TOOLS
            .iter()
            .chain(COMFY_TOOLS.iter())
            .copied()
            .collect();
        json!({
            "id": "comfy-assistant",
            "kind": "comfy",
            "primaryIssueId": null,
            "name": "ComfyUI 助手",
            "instructions": COMFY_ASSISTANT_INSTRUCTIONS,
            "tools": tools,
            "revision": 1,
            "model": null,
            "reasoningEffort": null,
            "skills": [],
            "plugins": [],
            "threads": {},
            "status": "idle",
            "createdAt": now,
            "updatedAt": now,
        })
    } else {
        json!({
            "id": "default-session",
            "kind": "chat",
            "primaryIssueId": null,
            "name": "默认会话",
            "instructions": "",
            "tools": SESSION_TOOLS,
            "revision": 1,
            "model": null,
            "reasoningEffort": null,
            "skills": [],
            "plugins": [],
            "threads": {},
            "status": "idle",
            "createdAt": now,
            "updatedAt": now,
        })
    };

    json!({
        "project": project,
        "sessions": [initial_session],
        "tasks": [],
        "activities": [],
        "conversation": [],
        "humanReviews": [],
    })
}

pub fn decode(root: &Path, schema: i64, body: &str) -> Result<Value, String> {
    decode_project(root, schema, body)
}

fn reject_retired_root_fields(root_obj: &serde_json::Map<String, Value>) -> Result<(), String> {
    for retired in RETIRED_ROOT_FIELDS {
        if root_obj.contains_key(*retired) {
            return Err(format!("项目状态包含已废弃的旧工作流结构：{retired}"));
        }
    }
    Ok(())
}

fn validate_project_summary(root: &Path, state: &Value) -> Result<bool, String> {
    let summary = state
        .get("project")
        .and_then(Value::as_object)
        .ok_or("项目摘要格式不正确，无法读取或保存。")?;
    for field in ["id", "name", "root", "status", "mode"] {
        if !summary
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.trim().is_empty() && !v.contains('\0'))
        {
            return Err("项目摘要格式不正确，无法读取或保存。".into());
        }
    }
    if !summary.get("updatedAt").is_some_and(Value::is_string) {
        return Err("项目摘要格式不正确，无法读取或保存。".into());
    }
    let project_status = summary["status"].as_str().unwrap();
    let project_mode = summary["mode"].as_str().unwrap();
    if !VALID_PROJECT_STATUSES.contains(&project_status)
        || !["codex", "antigravity"].contains(&project_mode)
    {
        return Err("项目摘要格式不正确，无法读取或保存。".into());
    }
    let is_comfy_project = match summary.get("template") {
        None | Some(Value::Null) => false,
        Some(Value::String(tpl)) if tpl == "comfyui" => true,
        _ => return Err("项目摘要格式不正确，无法读取或保存。".into()),
    };
    let stored_root = Path::new(summary["root"].as_str().unwrap());
    if stored_root.canonicalize().map_err(|e| e.to_string())?
        != root.canonicalize().map_err(|e| e.to_string())?
    {
        return Err("该项目数据记录了不同的原始目录。MVP 暂不支持复制或搬迁会话数据，请使用原目录或全新的项目目录。".into());
    }
    Ok(is_comfy_project)
}

fn validate_project_arrays(state: &Value) -> Result<(), String> {
    for field in [
        "sessions",
        "tasks",
        "activities",
        "conversation",
        "humanReviews",
    ] {
        let items = state
            .get(field)
            .and_then(Value::as_array)
            .ok_or_else(|| format!("Invalid project array: {field}"))?;
        if items.iter().any(|item| !item.is_object()) {
            return Err(format!("Invalid project record: {field}"));
        }
    }
    Ok(())
}

fn validate_session_identity_and_kind(
    session_obj: &serde_json::Map<String, Value>,
    is_comfy_project: bool,
    seen_session_ids: &mut HashSet<String>,
    seen_issue_ids: &mut HashSet<String>,
) -> Result<(), String> {
    for retired in ["position", "resultSchema"] {
        if session_obj.contains_key(retired) {
            return Err(format!("会话包含已废弃的旧节点字段：{retired}"));
        }
    }
    let id = session_obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or("会话标识格式不正确。")?;
    if !seen_session_ids.insert(id.to_owned()) {
        return Err("项目内存在重复的会话标识。".into());
    }
    let has_primary = session_obj.get("primaryIssueId").is_some_and(|v| !v.is_null());
    match session_obj.get("kind").and_then(Value::as_str) {
        None => Err("会话类型缺失或格式不正确。".into()),
        Some("chat") if has_primary => Err("临时会话不能绑定 primaryIssueId。".into()),
        Some("chat") => Ok(()),
        Some("comfy") if !is_comfy_project => Err("非 ComfyUI 项目不能包含 comfy 会话。".into()),
        Some("comfy") if has_primary => Err("ComfyUI 会话不能绑定 primaryIssueId。".into()),
        Some("comfy") => Ok(()),
        Some("issue") => {
            let issue_id = session_obj
                .get("primaryIssueId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('\0'))
                .ok_or("Issue 专属会话必须绑定有效的 primaryIssueId。")?;
            if !seen_issue_ids.insert(issue_id.to_owned()) {
                return Err("同一 Issue 只能绑定唯一一个专属执行会话。".into());
            }
            Ok(())
        }
        Some(_) => Err("不受支持的会话类型。".into()),
    }
}

fn validate_session_metadata(
    session_obj: &serde_json::Map<String, Value>,
    is_comfy_project: bool,
) -> Result<(), String> {
    if !session_obj
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0'))
    {
        return Err("会话名称格式不正确。".into());
    }
    if !session_obj.get("instructions").is_some_and(Value::is_string) {
        return Err("会话指令格式不正确。".into());
    }
    let tools = session_obj
        .get("tools")
        .and_then(Value::as_array)
        .ok_or("会话工具列表格式不正确。")?;
    for tool in tools {
        let Some(tool_name) = tool.as_str() else {
            return Err("会话工具名称格式不正确。".into());
        };
        if !is_allowed_session_tool(tool_name, is_comfy_project) {
            return Err(format!("会话包含不受支持或已废弃的工具：{tool_name}"));
        }
    }
    if !session_obj
        .get("revision")
        .and_then(Value::as_u64)
        .is_some_and(|r| (1..=9_007_199_254_740_991).contains(&r))
    {
        return Err("会话版本号格式不正确。".into());
    }
    for ts_field in ["createdAt", "updatedAt"] {
        if !session_obj
            .get(ts_field)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            return Err(format!("会话时间字段缺失或无效：{ts_field}"));
        }
    }
    Ok(())
}

fn normalize_session_runtime_fields(session: &mut Value) -> Result<(), String> {
    if session.get("primaryIssueId").is_none() {
        session["primaryIssueId"] = Value::Null;
    }
    match session.get("threads") {
        None | Some(Value::Null) => {
            session["threads"] = json!({});
        }
        Some(Value::Object(map)) => {
            if map.values().any(|v| !v.is_null() && !v.is_string()) {
                return Err("会话原生线程映射格式不正确。".into());
            }
        }
        _ => return Err("会话原生线程映射格式不正确。".into()),
    }
    match session.get("status") {
        None | Some(Value::Null) => {
            session["status"] = json!("idle");
        }
        Some(Value::String(status)) if VALID_SESSION_STATUSES.contains(&status.as_str()) => {}
        _ => return Err("会话状态格式不正确。".into()),
    }
    Ok(())
}

fn validate_project_records(state: &Value) -> Result<(), String> {
    for task in state["tasks"].as_array().unwrap() {
        let obj = task.as_object().unwrap();
        if obj.contains_key("nodeId")
            || !obj.get("id").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
            || !obj
                .get("sessionId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        {
            return Err("Invalid project task".into());
        }
    }
    for activity in state["activities"].as_array().unwrap() {
        let obj = activity.as_object().unwrap();
        let valid_session_id = match obj.get("sessionId") {
            None | Some(Value::Null) => true,
            Some(Value::String(s)) => !s.is_empty(),
            _ => false,
        };
        if obj.contains_key("nodeId")
            || !obj
                .get("id")
                .is_some_and(|v| v.as_u64().is_some() || v.as_i64().is_some())
            || !valid_session_id
        {
            return Err("Invalid project activity".into());
        }
    }
    for entry in state["conversation"].as_array().unwrap() {
        let obj = entry.as_object().unwrap();
        if obj.contains_key("nodeId")
            || !obj.get("id").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
        {
            return Err("Invalid conversation entry".into());
        }
    }
    for review in state["humanReviews"].as_array().unwrap() {
        let obj = review.as_object().unwrap();
        if obj.contains_key("nodeId")
            || obj.contains_key("checkpointId")
            || !obj.get("id").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
        {
            return Err("Invalid human review entry".into());
        }
    }
    Ok(())
}

pub fn decode_project(root: &Path, schema: i64, body: &str) -> Result<Value, String> {
    if schema != PROJECT_SCHEMA_VERSION {
        return Err("项目数据版本不受当前应用支持。".into());
    }
    let mut state: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
    let root_obj = state
        .as_object()
        .ok_or("项目状态格式不正确，无法读取或保存。")?;
    reject_retired_root_fields(root_obj)?;
    let is_comfy_project = validate_project_summary(root, &state)?;
    validate_project_arrays(&state)?;

    let mut seen_session_ids = HashSet::new();
    let mut seen_issue_ids = HashSet::new();
    for session in state["sessions"].as_array_mut().unwrap().iter_mut() {
        let session_obj = session.as_object().unwrap();
        validate_session_identity_and_kind(
            session_obj,
            is_comfy_project,
            &mut seen_session_ids,
            &mut seen_issue_ids,
        )?;
        validate_session_metadata(session_obj, is_comfy_project)?;
        normalize_session_runtime_fields(session)?;
    }

    validate_project_records(&state)?;
    Ok(state)
}
