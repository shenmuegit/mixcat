use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};

pub const PROJECT_STATE_FILE: &str = ".mixcat/state/project.sqlite";
pub const PROJECT_SCHEMA_VERSION: i64 = 1;

#[allow(dead_code)]
pub const SESSION_TOOLS: &[&str] = &[
    "get_project_context",
    "read_history",
    "request_review",
    "get_review",
    "search_project_items",
    "get_project_item",
    "update_project_item",
];

#[allow(dead_code)]
pub const COMFY_TOOLS: &[&str] = &[
    "get_comfy_workflow",
    "apply_comfy_workflow",
    "restore_comfy_workflow",
    "inspect_comfy_nodes",
    "run_comfy_workflow",
    "get_comfy_run",
    "stop_comfy_run",
];

const COMFY_ASSISTANT_INSTRUCTIONS: &str = "根据用户需求搭建、运行和调试当前 ComfyUI 工作流，依据实际画布、运行状态和生成成果回答。需要用户补充信息、选择方案或确认结果时，由你主动用 request_review 提问（kind 为 question，在 content 中写清实际问题，使用稳定 request_id；多个选项按 A. 选项、B. 选项、C. 选项逐行列出），提交后正常结束本轮等待用户回答。";

#[allow(dead_code)]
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

pub fn decode_project(root: &Path, schema: i64, body: &str) -> Result<Value, String> {
    if schema != PROJECT_SCHEMA_VERSION {
        return Err("项目数据版本不受当前应用支持。".into());
    }
    let mut state: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
    let root_obj = state
        .as_object()
        .ok_or("项目状态格式不正确，无法读取或保存。")?;

    for retired in [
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
    ] {
        if root_obj.contains_key(retired) {
            return Err(format!("项目状态包含已废弃的旧工作流结构：{retired}"));
        }
    }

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
    if !["idle", "running", "pausing", "paused", "blocked", "completed"].contains(&project_status)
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

    let mut seen_session_ids = HashSet::new();
    let mut seen_issue_ids = HashSet::new();
    for session in state["sessions"].as_array_mut().unwrap().iter_mut() {
        let session_obj = session.as_object().unwrap();
        for retired_field in ["position", "resultSchema"] {
            if session_obj.contains_key(retired_field) {
                return Err(format!("会话包含已废弃的旧节点字段：{retired_field}"));
            }
        }
        let id = session_obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
            .ok_or("会话标识格式不正确。")?
            .to_owned();
        if !seen_session_ids.insert(id) {
            return Err("项目内存在重复的会话标识。".into());
        }

        let kind = session_obj
            .get("kind")
            .and_then(Value::as_str)
            .ok_or("会话类型缺失或格式不正确。")?;
        match kind {
            "chat" => {
                if session_obj
                    .get("primaryIssueId")
                    .is_some_and(|v| !v.is_null())
                {
                    return Err("临时会话不能绑定 primaryIssueId。".into());
                }
            }
            "comfy" => {
                if !is_comfy_project {
                    return Err("非 ComfyUI 项目不能包含 comfy 会话。".into());
                }
                if session_obj
                    .get("primaryIssueId")
                    .is_some_and(|v| !v.is_null())
                {
                    return Err("ComfyUI 会话不能绑定 primaryIssueId。".into());
                }
            }
            "issue" => {
                let issue_id = session_obj
                    .get("primaryIssueId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !s.contains('\0'))
                    .ok_or("Issue 专属会话必须绑定有效的 primaryIssueId。")?
                    .to_owned();
                if !seen_issue_ids.insert(issue_id) {
                    return Err("同一 Issue 只能绑定唯一一个专属执行会话。".into());
                }
            }
            _ => return Err("不受支持的会话类型。".into()),
        }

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
            let allowed = SESSION_TOOLS.contains(&tool_name)
                || (is_comfy_project && COMFY_TOOLS.contains(&tool_name));
            if !allowed {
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

        let needs_default_primary_issue = session.get("primaryIssueId").is_none();
        if needs_default_primary_issue {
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
            Some(Value::String(status))
                if [
                    "idle",
                    "starting",
                    "running",
                    "pausing",
                    "resuming",
                    "paused",
                    "queued",
                    "blocked",
                    "completed",
                ]
                .contains(&status.as_str()) => {}
            _ => return Err("会话状态格式不正确。".into()),
        }
    }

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

    Ok(state)
}
