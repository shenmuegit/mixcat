use crate::state::{is_allowed_session_tool, COMFY_TOOLS, SESSION_TOOLS};
use serde_json::{json, Value};

const ACTIVE_SESSION_STATUSES: &[&str] = &["starting", "running", "pausing", "resuming"];
const UNFINISHED_TASK_STATUSES: &[&str] = &[
    "queued",
    "running",
    "paused",
    "waiting_review",
    "needs_reconciliation",
];

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

pub fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| {
        matches!(
            c,
            '\u{0009}'..='\u{000D}'
                | '\u{0020}'
                | '\u{00A0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        )
    })
}

pub fn is_valid_id(value: &Value, limit: usize) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= limit
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

fn bounded_text(value: &Value, label: &str, limit: usize) -> Result<String, String> {
    let raw = value
        .as_str()
        .filter(|s| {
            !js_trim(s).is_empty() && s.encode_utf16().count() <= limit && !s.contains('\0')
        })
        .ok_or_else(|| format!("{label}不能为空，且不能超过 {limit} 个字符。"))?;
    Ok(js_trim(raw).to_owned())
}

fn truncate_utf16(value: &str, limit: usize) -> String {
    let units: Vec<u16> = js_trim(value).encode_utf16().take(limit).collect();
    let bounded = String::from_utf16_lossy(&units);
    js_trim(&bounded).to_owned()
}

pub fn is_comfy_project(state: &Value) -> bool {
    state["project"]["template"] == "comfyui"
}

pub fn default_tools_for_session(kind: &str, comfy_project: bool) -> Vec<Value> {
    let mut tools: Vec<Value> = SESSION_TOOLS.iter().map(|t| json!(t)).collect();
    if kind == "comfy" || comfy_project {
        tools.extend(COMFY_TOOLS.iter().map(|t| json!(t)));
    }
    tools
}

fn collect_validated_tools(
    raw_tools: &Value,
    comfy_project: bool,
    deduplicate: bool,
    disallowed_error: impl Fn(&str) -> String,
) -> Result<Vec<Value>, String> {
    let items = raw_tools.as_array().ok_or("会话工具配置不正确。")?;
    let mut collected = Vec::with_capacity(items.len());
    for item in items {
        let tool_name = item.as_str().ok_or("会话工具配置不正确。")?;
        if !is_allowed_session_tool(tool_name, comfy_project) {
            return Err(disallowed_error(tool_name));
        }
        if !deduplicate || !collected.iter().any(|existing| existing == item) {
            collected.push(item.clone());
        }
    }
    Ok(collected)
}

pub fn validate_session_definition(state: &Value, session: &Value) -> Result<(), String> {
    let comfy = is_comfy_project(state);
    if !session["tools"].is_null() {
        collect_validated_tools(&session["tools"], comfy, false, |_| {
            "会话包含不适用于当前项目的工具，请核对配置。".into()
        })?;
    }
    crate::capabilities::selections(session, "skills", "path")?;
    crate::capabilities::selections(session, "plugins", "id")?;
    Ok(())
}

pub fn validate_session(state: &Value, session_id: &str) -> Result<(), String> {
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
        .ok_or("请选择已有的执行会话。")?;
    validate_session_definition(state, session)
}

pub fn has_active_work_for_session(state: &Value, session_id: &str) -> bool {
    let active_status = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
        .and_then(|s| s["status"].as_str())
        .is_some_and(|status| ACTIVE_SESSION_STATUSES.contains(&status));
    if active_status {
        return true;
    }
    let unfinished_task = list(state, "tasks").iter().any(|task| {
        task["sessionId"] == session_id
            && task["status"]
                .as_str()
                .is_some_and(|status| UNFINISHED_TASK_STATUSES.contains(&status))
    });
    if unfinished_task {
        return true;
    }
    list(state, "humanReviews")
        .iter()
        .any(|review| review["sessionId"] == session_id && review["status"] == "pending")
}

pub fn issue_context_for_session(state: &Value, session: &Value) -> Option<Value> {
    if session["kind"] != "issue" {
        return None;
    }
    let issue_id = session["primaryIssueId"].as_str()?;
    let item = list(&state["management"], "items")
        .iter()
        .find(|item| item["id"] == issue_id && item["kind"] == "issue")?;
    Some(json!({
        "id": item["id"],
        "number": item["number"],
        "identifier": format!("I-{}", item["number"].as_u64().unwrap_or(0)),
        "title": item["title"],
        "status": item["status"],
        "priority": item["priority"],
        "issueType": item["issueType"],
        "ownerId": item["ownerId"],
        "body": item["body"],
        "acceptance": item["acceptance"],
        "revision": item["revision"],
    }))
}

pub fn session_snapshot(state: &Value, session: &Value) -> Value {
    let mut snapshot = session.clone();
    if let Some(obj) = snapshot.as_object_mut() {
        obj.remove("threads");
        obj.remove("status");
        if let Some(issue) = issue_context_for_session(state, session) {
            obj.insert("issueContext".into(), issue);
        }
    }
    snapshot
}

fn find_active_issue<'a>(state: &'a Value, issue_id: &str) -> Result<&'a Value, String> {
    let item = list(&state["management"], "items")
        .iter()
        .find(|item| item["id"] == issue_id && item["kind"] == "issue")
        .ok_or("关联的 Issue 不存在。")?;
    if item["archived"] == true {
        return Err("已归档的 Issue 不能启动或继续执行会话，请先恢复该 Issue。".into());
    }
    Ok(item)
}

pub fn ensure_issue_session(
    state: &mut Value,
    issue_id: &str,
    now: &str,
) -> Result<String, String> {
    if !is_valid_id(&json!(issue_id), 128) {
        return Err("Issue 编号格式不正确。".into());
    }
    let issue = find_active_issue(state, issue_id)?.clone();
    if let Some(existing) = list(state, "sessions")
        .iter()
        .find(|s| s["kind"] == "issue" && s["primaryIssueId"] == issue_id)
    {
        return existing["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| "会话标识格式不正确。".into());
    }

    let session_id = format!("issue-{}", crate::registration::id()?);
    let raw_name = format!(
        "I-{} {}",
        issue["number"].as_u64().unwrap_or(0),
        issue["title"].as_str().unwrap_or("")
    );
    let mut name = truncate_utf16(&raw_name, 80);
    if name.is_empty() {
        name = format!("I-{}", issue["number"].as_u64().unwrap_or(0));
    }
    let created = json!({
        "id": session_id,
        "kind": "issue",
        "primaryIssueId": issue_id,
        "name": name,
        "instructions": "",
        "tools": default_tools_for_session("issue", is_comfy_project(state)),
        "revision": 1,
        "model": null,
        "reasoningEffort": null,
        "skills": [],
        "plugins": [],
        "threads": {},
        "status": "idle",
        "createdAt": now,
        "updatedAt": now,
    });
    if !state["sessions"].is_array() {
        state["sessions"] = json!([]);
    }
    state["sessions"].as_array_mut().unwrap().push(created);
    crate::workflow_state::activity(
        state,
        json!(session_id),
        Value::Null,
        "definition",
        &format!("已为 Issue {name} 创建专属执行会话。"),
    );
    Ok(session_id)
}

struct ResolvedSessionSpec {
    id: String,
    kind: String,
    primary_issue_id: Value,
    name: String,
    instructions: String,
    tools: Vec<Value>,
    model: Value,
    reasoning_effort: Value,
    skills: Value,
    plugins: Value,
}

fn resolve_session_id(input: &Value) -> Result<String, String> {
    match input.get("id").filter(|v| !v.is_null() && *v != "") {
        Some(raw) => {
            if !is_valid_id(raw, 100) {
                return Err("会话标识不正确。".into());
            }
            Ok(raw.as_str().unwrap().to_owned())
        }
        None => crate::registration::id(),
    }
}

fn resolve_session_kind(
    input: &Value,
    existing: Option<&Value>,
    comfy_project: bool,
) -> Result<String, String> {
    let kind = match (existing, input.get("kind").filter(|v| !v.is_null())) {
        (Some(old), None) => old["kind"].as_str().unwrap_or("chat").to_owned(),
        (Some(old), Some(requested)) => {
            if *requested != old["kind"] {
                return Err("已有会话不能更改会话类型。".into());
            }
            old["kind"].as_str().unwrap_or("chat").to_owned()
        }
        (None, None) => "chat".to_owned(),
        (None, Some(Value::String(k))) if matches!(k.as_str(), "chat" | "issue" | "comfy") => {
            k.clone()
        }
        _ => return Err("不受支持的会话类型。".into()),
    };
    if kind == "comfy" && !comfy_project {
        return Err("非 ComfyUI 项目不能包含 comfy 会话。".into());
    }
    Ok(kind)
}

fn resolve_primary_issue_id(
    state: &Value,
    input: &Value,
    existing: Option<&Value>,
    kind: &str,
) -> Result<Value, String> {
    if matches!(kind, "chat" | "comfy") {
        if input.get("primaryIssueId").is_some_and(|v| !v.is_null()) {
            return Err("非 Issue 会话不能绑定 primaryIssueId。".into());
        }
        return Ok(Value::Null);
    }
    let requested = input
        .get("primaryIssueId")
        .or_else(|| existing.map(|old| &old["primaryIssueId"]))
        .filter(|v| !v.is_null())
        .ok_or("Issue 专属会话必须绑定有效的 primaryIssueId。")?;
    if !is_valid_id(requested, 128) {
        return Err("Issue 编号格式不正确。".into());
    }
    let issue_str = requested.as_str().unwrap();
    if let Some(old) = existing {
        if old["primaryIssueId"] != *requested {
            return Err("已有 Issue 会话不能更换绑定的 Issue。".into());
        }
    } else {
        find_active_issue(state, issue_str)?;
        if list(state, "sessions")
            .iter()
            .any(|s| s["kind"] == "issue" && s["primaryIssueId"] == issue_str)
        {
            return Err("同一 Issue 只能绑定唯一一个专属执行会话。".into());
        }
    }
    Ok(json!(issue_str))
}

fn resolve_session_tools(
    input: &Value,
    existing: Option<&Value>,
    kind: &str,
    comfy_project: bool,
) -> Result<Vec<Value>, String> {
    match (input.get("tools"), existing) {
        (Some(raw), _) => collect_validated_tools(raw, comfy_project, true, |tool_name| {
            format!("会话包含不受支持或已废弃的工具：{tool_name}")
        }),
        (None, Some(old)) => Ok(old["tools"].as_array().cloned().unwrap_or_default()),
        (None, None) => Ok(default_tools_for_session(kind, comfy_project)),
    }
}

fn resolve_optional_bounded_field(
    input: &Value,
    existing: Option<&Value>,
    field: &str,
    label: &str,
) -> Result<Value, String> {
    match (input.get(field), existing) {
        (Some(v), _) if v.is_null() || v == "" => Ok(Value::Null),
        (Some(v), _) => bounded_text(v, label, 200).map(Value::String),
        (None, Some(old)) => Ok(old.get(field).cloned().unwrap_or(Value::Null)),
        (None, None) => Ok(Value::Null),
    }
}

fn resolve_capability_selections(
    input: &Value,
    existing: Option<&Value>,
    field: &str,
    key: &str,
) -> Result<Value, String> {
    if input.get(field).is_none() {
        return Ok(existing
            .and_then(|old| old.get(field))
            .cloned()
            .unwrap_or_else(|| json!([])));
    }
    let items = crate::capabilities::selections(input, field, key)?;
    let normalized = items
        .iter()
        .map(|item| {
            let mut sel = json!({ "name": item["name"] });
            sel[key] = item[key].clone();
            sel
        })
        .collect();
    Ok(Value::Array(normalized))
}

fn resolve_session_spec(
    state: &Value,
    input: &Value,
    existing: Option<&Value>,
    id: String,
) -> Result<ResolvedSessionSpec, String> {
    let comfy_project = is_comfy_project(state);
    let kind = resolve_session_kind(input, existing, comfy_project)?;
    let primary_issue_id = resolve_primary_issue_id(state, input, existing, &kind)?;
    let name = match (input.get("name"), existing) {
        (Some(raw), _) => bounded_text(raw, "会话名称", 80)?,
        (None, Some(old)) => old["name"].as_str().unwrap_or("会话").to_owned(),
        (None, None) => return Err("会话名称不能为空。".into()),
    };
    let instructions = match (input.get("instructions"), existing) {
        (Some(Value::String(s)), _) if !s.contains('\0') => s.clone(),
        (Some(_), _) => return Err("会话指令格式不正确。".into()),
        (None, Some(old)) => old["instructions"].as_str().unwrap_or("").to_owned(),
        (None, None) => String::new(),
    };
    let tools = resolve_session_tools(input, existing, &kind, comfy_project)?;
    let model = resolve_optional_bounded_field(input, existing, "model", "模型")?;
    let reasoning_effort =
        resolve_optional_bounded_field(input, existing, "reasoningEffort", "思考强度")?;
    let skills = resolve_capability_selections(input, existing, "skills", "path")?;
    let plugins = resolve_capability_selections(input, existing, "plugins", "id")?;
    Ok(ResolvedSessionSpec {
        id,
        kind,
        primary_issue_id,
        name,
        instructions,
        tools,
        model,
        reasoning_effort,
        skills,
        plugins,
    })
}

fn build_session_record(
    spec: ResolvedSessionSpec,
    revision: u64,
    threads: Value,
    status: Value,
    created_at: Value,
    updated_at: &str,
) -> Value {
    json!({
        "id": spec.id,
        "kind": spec.kind,
        "primaryIssueId": spec.primary_issue_id,
        "name": spec.name,
        "instructions": spec.instructions,
        "tools": spec.tools,
        "revision": revision,
        "model": spec.model,
        "reasoningEffort": spec.reasoning_effort,
        "skills": spec.skills,
        "plugins": spec.plugins,
        "threads": threads,
        "status": status,
        "createdAt": created_at,
        "updatedAt": updated_at,
    })
}

fn update_existing_session(
    state: &mut Value,
    idx: usize,
    old: &Value,
    input: &Value,
    spec: ResolvedSessionSpec,
    now: &str,
) -> Result<(), String> {
    let old_rev = old["revision"].as_u64().unwrap_or(1);
    if let Some(provided_rev) = input.get("revision").filter(|v| !v.is_null()) {
        let rev_num = provided_rev.as_u64().ok_or("会话版本号格式不正确。")?;
        if rev_num != old_rev {
            return Err("REVISION_CONFLICT: 会话配置已经变更，请刷新后再保存。".into());
        }
    }
    let changed = old["name"] != spec.name
        || old["instructions"] != spec.instructions
        || old["tools"] != Value::Array(spec.tools.clone())
        || old["model"] != spec.model
        || old["reasoningEffort"] != spec.reasoning_effort
        || old["skills"] != spec.skills
        || old["plugins"] != spec.plugins;
    if changed {
        let (id, name) = (spec.id.clone(), spec.name.clone());
        let threads = old.get("threads").cloned().unwrap_or_else(|| json!({}));
        let status = old.get("status").cloned().unwrap_or_else(|| json!("idle"));
        state["sessions"][idx] =
            build_session_record(spec, old_rev + 1, threads, status, old["createdAt"].clone(), now);
        crate::workflow_state::activity(
            state,
            json!(id),
            Value::Null,
            "definition",
            &format!("已更新会话「{name}」配置。"),
        );
    }
    Ok(())
}

fn insert_new_session(
    state: &mut Value,
    input: &Value,
    spec: ResolvedSessionSpec,
    now: &str,
) -> Result<(), String> {
    if let Some(provided_rev) = input.get("revision").filter(|v| !v.is_null()) {
        let rev_num = provided_rev.as_u64().ok_or("会话版本号格式不正确。")?;
        if rev_num > 1 {
            return Err("REVISION_CONFLICT: 会话不存在或已被删除，请刷新后重试。".into());
        }
    }
    let (id, name) = (spec.id.clone(), spec.name.clone());
    let created = build_session_record(spec, 1, json!({}), json!("idle"), json!(now), now);
    if !state["sessions"].is_array() {
        state["sessions"] = json!([]);
    }
    state["sessions"].as_array_mut().unwrap().push(created);
    crate::workflow_state::activity(
        state,
        json!(id),
        Value::Null,
        "definition",
        &format!("已新建会话「{name}」。"),
    );
    Ok(())
}

pub fn save_session(state: &mut Value, command: &Value, now: &str) -> Result<String, String> {
    let input = command
        .get("session")
        .filter(|v| v.is_object())
        .ok_or("会话配置格式不正确。")?;
    let id = resolve_session_id(input)?;
    let existing_index = list(state, "sessions").iter().position(|s| s["id"] == id);
    let existing = existing_index.map(|idx| state["sessions"][idx].clone());
    if existing.is_some() && has_active_work_for_session(state, &id) {
        return Err("会话仍有活动或待处理任务，请处理完后修改配置。".into());
    }
    let spec = resolve_session_spec(state, input, existing.as_ref(), id.clone())?;
    if let Some((idx, old)) = existing_index.zip(existing) {
        update_existing_session(state, idx, &old, input, spec, now)?;
    } else {
        insert_new_session(state, input, spec, now)?;
    }
    Ok(id)
}

pub fn delete_session(state: &mut Value, session_id: &str) -> Result<(), String> {
    let index = list(state, "sessions")
        .iter()
        .position(|s| s["id"] == session_id)
        .ok_or("会话不存在。")?;
    let session = state["sessions"][index].clone();
    if session["kind"] == "comfy" {
        return Err("ComfyUI 项目的内置助手会话不能删除。".into());
    }
    if has_active_work_for_session(state, session_id) {
        return Err("该会话正在运行或仍有未完成任务、待处理核对事项，请先停止或处理后再删除。".into());
    }
    let name = session["name"].as_str().unwrap_or(session_id).to_owned();
    state["sessions"].as_array_mut().unwrap().remove(index);
    for field in ["tasks", "conversation", "humanReviews", "activities"] {
        if let Some(entries) = state[field].as_array_mut() {
            entries.retain(|entry| entry["sessionId"] != session_id);
        }
    }
    crate::workflow_state::activity(
        state,
        Value::Null,
        Value::Null,
        "definition",
        &format!("已删除会话「{name}」。"),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn sample_state() -> Value {
        let mut state = crate::state::initial_project_state(
            Path::new("G:\\code\\mixcat"),
            "proj-1".into(),
            "测试项目".into(),
            "codex",
            false,
            "2026-12-31T00:00:00.000Z",
        );
        state["management"] = json!({
            "revision": 1,
            "items": [
                {
                    "id": "issue-1",
                    "kind": "issue",
                    "number": 1,
                    "title": "实现单会话模型",
                    "body": "正文内容",
                    "acceptance": "验收标准",
                    "status": "open",
                    "priority": "normal",
                    "ownerId": null,
                    "parentId": null,
                    "position": 0,
                    "issueType": "task",
                    "path": null,
                    "archived": false,
                    "revision": 1,
                    "createdAt": "2026-12-31T00:00:00.000Z",
                    "updatedAt": "2026-12-31T00:00:00.000Z",
                    "comments": []
                },
                {
                    "id": "issue-archived",
                    "kind": "issue",
                    "number": 2,
                    "title": "已归档",
                    "body": "",
                    "acceptance": "",
                    "status": "done",
                    "priority": "low",
                    "ownerId": null,
                    "parentId": null,
                    "position": 1,
                    "issueType": "task",
                    "path": null,
                    "archived": true,
                    "revision": 1,
                    "createdAt": "2026-12-31T00:00:00.000Z",
                    "updatedAt": "2026-12-31T00:00:00.000Z",
                    "comments": []
                }
            ],
            "events": [],
            "receipts": []
        });
        state
    }

    #[test]
    fn ensure_issue_session_enforces_one_to_one_and_rejects_missing_or_archived_issues() {
        let mut state = sample_state();
        assert!(ensure_issue_session(&mut state, "missing", "2026-12-31T01:00:00.000Z").is_err());
        assert!(
            ensure_issue_session(&mut state, "issue-archived", "2026-12-31T01:00:00.000Z").is_err()
        );

        let first =
            ensure_issue_session(&mut state, "issue-1", "2026-12-31T01:00:00.000Z").unwrap();
        let second =
            ensure_issue_session(&mut state, "issue-1", "2026-12-31T01:05:00.000Z").unwrap();
        assert_eq!(first, second);
        let matches: Vec<_> = state["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["kind"] == "issue" && s["primaryIssueId"] == "issue-1")
            .collect();
        assert_eq!(matches.len(), 1);
    }

    #[test]
    fn delete_session_blocks_active_sessions_and_preserves_bound_issue_when_idle() {
        let mut state = sample_state();
        let sid = ensure_issue_session(&mut state, "issue-1", "2026-12-31T01:00:00.000Z").unwrap();
        state["tasks"].as_array_mut().unwrap().push(json!({
            "id": "t1",
            "sessionId": sid,
            "status": "running",
        }));
        assert!(delete_session(&mut state, &sid).is_err());

        state["tasks"][0]["status"] = json!("completed");
        delete_session(&mut state, &sid).unwrap();
        assert!(state["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["id"] != sid));
        assert!(state["tasks"].as_array().unwrap().is_empty());
        assert_eq!(state["management"]["items"][0]["id"], "issue-1");
    }

    #[test]
    fn comfy_project_issue_and_saved_sessions_include_comfy_tools_by_default() {
        let mut comfy_state = crate::state::initial_project_state(
            Path::new("G:\\code\\mixcat"),
            "proj-comfy".into(),
            "生图工作台".into(),
            "codex",
            true,
            "2026-12-31T00:00:00.000Z",
        );
        comfy_state["management"] = sample_state()["management"].clone();
        assert!(is_comfy_project(&comfy_state));

        let expected_comfy_tools: Vec<Value> = SESSION_TOOLS
            .iter()
            .chain(COMFY_TOOLS.iter())
            .map(|t| json!(t))
            .collect();

        let issue_sid =
            ensure_issue_session(&mut comfy_state, "issue-1", "2026-12-31T01:00:00.000Z").unwrap();
        let issue_session = comfy_state["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == issue_sid)
            .unwrap();
        assert_eq!(issue_session["tools"], Value::Array(expected_comfy_tools.clone()));

        let chat_sid = save_session(
            &mut comfy_state,
            &json!({
                "session": {
                    "id": "comfy-extra-chat",
                    "kind": "chat",
                    "name": "辅助生图讨论"
                }
            }),
            "2026-12-31T01:05:00.000Z",
        )
        .unwrap();
        let chat_session = comfy_state["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == chat_sid)
            .unwrap();
        assert_eq!(chat_session["tools"], Value::Array(expected_comfy_tools));
    }
}
