use serde_json::{json, Value};
use std::collections::HashSet;

pub mod controls;

pub const RETRY_INSTRUCTION: &str =
    "用户已核对上次执行，请先检查已有成果，再继续；避免重复外部操作。";

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn id() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn validate_task(state: &Value, task_id: &str) -> Result<(), String> {
    let index = task_index(state, task_id)?;
    let task = &state["tasks"][index];
    let session_id = task["sessionId"]
        .as_str()
        .ok_or("任务会话编号不正确。")?;
    crate::session_model::validate_session(state, session_id)?;
    crate::session_model::validate_session_definition(state, &task["sessionSnapshot"])?;
    if let Some(session) = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
    {
        if session["kind"] == "issue" {
            if let Some(issue_id) = session["primaryIssueId"].as_str() {
                let archived = list(&state["management"], "items")
                    .iter()
                    .find(|item| item["id"] == issue_id && item["kind"] == "issue")
                    .is_some_and(|item| item["archived"] == true);
                if archived {
                    return Err("已归档的 Issue 不能启动或继续执行会话，请先恢复该 Issue。".into());
                }
            }
        }
    }
    let mut fixed = &[][..];
    if let Some(review_id) = task["input"]["reviewId"].as_str() {
        if let Some(review) = list(state, "humanReviews")
            .iter()
            .find(|r| r["id"] == review_id && r["sessionId"] == task["sessionId"])
        {
            fixed = list(review, "attachments");
        }
    }
    if let Some(parts) = task["nativeInput"].as_array() {
        crate::attachments::validate_inputs(state, parts, fixed)?;
    }
    if task["sessionSnapshot"]["id"] != session_id
        || !task["mode"]
            .as_str()
            .is_some_and(crate::agent_protocol::AgentId::is_valid_mode)
        || task["mode"] != state["project"]["mode"]
        || (!task["nativeInput"].is_null() && !task["nativeInput"].is_array())
    {
        return Err("此任务的执行模式或会话状态与当前项目不符。".into());
    }
    Ok(())
}

pub fn enqueue(state: &mut Value, command: &Value) -> Result<String, String> {
    if command["projectId"] != state["project"]["id"] {
        return Err("找不到项目。".into());
    }
    if !command["mode"]
        .as_str()
        .is_some_and(crate::agent_protocol::AgentId::is_valid_mode)
    {
        return Err("执行模式不正确。".into());
    }
    if state["project"]["mode"] != command["mode"]
        && (list(state, "humanReviews")
            .iter()
            .any(|review| review["status"] == "pending")
            || list(state, "tasks").iter().any(|task| {
                !["completed", "failed", "cancelled"]
                    .contains(&task["status"].as_str().unwrap_or(""))
            }))
    {
        return Err("请先完成当前任务，再切换执行模式。".into());
    }

    let now = crate::workflow::now();
    let explicit_session = command
        .get("sessionId")
        .filter(|v| !v.is_null() && *v != "");
    let explicit_issue = command
        .get("issueId")
        .filter(|v| !v.is_null() && *v != "");

    let session_id = match (explicit_session, explicit_issue) {
        (None, None) => return Err("请选择已有的执行会话。".into()),
        (None, Some(issue_val)) => {
            let issue_id = issue_val.as_str().ok_or("Issue 编号格式不正确。")?;
            crate::session_model::ensure_issue_session(state, issue_id, &now)?
        }
        (Some(session_val), maybe_issue) => {
            let sid = session_val.as_str().ok_or("请选择已有的执行会话。")?;
            let session = list(state, "sessions")
                .iter()
                .find(|s| s["id"] == sid)
                .ok_or("请选择已有的执行会话。")?;
            if let Some(issue_val) = maybe_issue {
                let issue_id = issue_val.as_str().ok_or("Issue 编号格式不正确。")?;
                if session["kind"] != "issue" || session["primaryIssueId"] != issue_id {
                    return Err("指定的会话与关联 Issue 不匹配。".into());
                }
            }
            if session["kind"] == "issue" {
                let issue_id = session["primaryIssueId"]
                    .as_str()
                    .ok_or("Issue 会话缺少绑定的 Issue 标识。")?;
                let issue = list(&state["management"], "items")
                    .iter()
                    .find(|item| item["id"] == issue_id && item["kind"] == "issue")
                    .ok_or("关联的 Issue 不存在。")?;
                if issue["archived"] == true {
                    return Err("已归档的 Issue 不能启动或继续执行会话，请先恢复该 Issue。".into());
                }
            }
            sid.to_owned()
        }
    };

    crate::session_model::validate_session(state, &session_id)?;
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
        .unwrap()
        .clone();

    let context = if let Some(raw_ctx) = command.get("work_context").filter(|v| !v.is_null()) {
        let mut parsed = crate::items::parse_context(raw_ctx)?;
        if session["kind"] == "issue" {
            if !parsed["primaryIssueId"].is_null()
                && parsed["primaryIssueId"] != session["primaryIssueId"]
            {
                return Err("Issue 专属会话的主工作关联不能指向其他 Issue。".into());
            }
            parsed["primaryIssueId"] = session["primaryIssueId"].clone();
        }
        Some(crate::items::capture_context(state, &parsed, false)?)
    } else if session["kind"] == "issue" {
        Some(crate::items::capture_context(
            state,
            &json!({
                "primaryIssueId": session["primaryIssueId"],
                "references": []
            }),
            false,
        )?)
    } else {
        None
    };

    let input = match command["type"].as_str() {
        Some("start") => {
            let instruction = command["instruction"]
                .as_str()
                .filter(|text| !text.trim().is_empty() && !text.contains('\0'))
                .ok_or("任务不能为空。")?;
            json!([{"type":"text","text":instruction,"text_elements":[]}])
        }
        Some("send_message") => {
            let items = command["input"]
                .as_array()
                .filter(|items| !items.is_empty())
                .ok_or("消息不能为空。")?;
            crate::attachments::validate_inputs(state, items, &[])?;
            command["input"].clone()
        }
        _ => return Err("任务命令不正确。".into()),
    };
    let instruction = content_text(&input);
    if instruction.trim().is_empty() || instruction.contains('\0') {
        return Err("消息不能为空。".into());
    }

    let snapshot = crate::session_model::session_snapshot(state, &session);
    let blocked_by = crate::reviews::pending_review_ids_for_session(state, &session_id);
    let status = if blocked_by.is_empty() {
        "queued"
    } else {
        "waiting_review"
    };
    let task_id = id()?;
    let run_id = id()?;
    let mut task = json!({
        "id": task_id,
        "sessionId": session_id,
        "instruction": instruction,
        "status": status,
        "turnId": null,
        "nativeThreadId": null,
        "attempt": 1,
        "input": if command["type"] == "send_message" { input.clone() } else { Value::Null },
        "result": null,
        "error": null,
        "createdAt": now,
        "finishedAt": null,
        "runId": run_id,
        "sessionSnapshot": snapshot,
        "mode": command["mode"],
        "blockedByReviewIds": blocked_by
    });
    if let Some(context) = context {
        task["workContext"] = context;
    }
    if command["type"] == "send_message" {
        task["nativeInput"] = input.clone();
    }
    let conversation = json!({
        "id": format!("input:{task_id}"),
        "seq": list(state, "conversation")
            .iter()
            .filter_map(|entry| entry["seq"].as_u64())
            .max()
            .unwrap_or(0)
            + 1,
        "sessionId": session_id,
        "taskId": task_id,
        "nativeThreadId": null,
        "turnId": null,
        "itemId": null,
        "direction": "input",
        "source": {"kind": "user"},
        "content": input,
        "text": instruction,
        "createdAt": now,
        "status": status
    });
    state["project"]["mode"] = command["mode"].clone();
    state["tasks"]
        .as_array_mut()
        .ok_or("项目任务格式不正确。")?
        .push(task);
    state["conversation"]
        .as_array_mut()
        .ok_or("项目会话格式不正确。")?
        .push(conversation);
    update_status(state);
    Ok(task_id)
}

fn material_error(state: &Value, task: &Value) -> Option<String> {
    let id = task["id"].as_str()?;
    if let Err(error) = validate_task(state, id) {
        return Some(error);
    }
    crate::reviews::task_material_error(state, task)
}

pub fn unavailable_materials(state: &Value, admitted: &HashSet<String>) -> Vec<(usize, String)> {
    list(state, "tasks")
        .iter()
        .enumerate()
        .filter_map(|(index, task)| {
            if task["status"] != "queued"
                || !admitted.contains(task["id"].as_str()?)
                || list(state, "tasks").iter().any(|other| {
                    other["sessionId"] == task["sessionId"] && other["status"] == "running"
                })
            {
                return None;
            }
            material_error(state, task).map(|reason| (index, reason))
        })
        .collect()
}

pub fn hold_for_materials(state: &mut Value, failures: Vec<(usize, String)>) {
    for (index, reason) in failures {
        let task = &mut state["tasks"][index];
        task["status"] = json!("waiting_review");
        task["error"] = json!(format!("等待人工核对材料：{reason}"));
        sync_input(state, index);
    }
    update_status(state);
}

pub fn next_task(state: &Value, admitted: &HashSet<String>) -> Option<String> {
    for session in list(state, "sessions") {
        if ["paused", "pausing"].contains(&session["status"].as_str().unwrap_or("")) {
            continue;
        }
        let tasks: Vec<_> = list(state, "tasks")
            .iter()
            .filter(|task| task["sessionId"] == session["id"])
            .collect();
        if tasks.iter().any(|task| {
            ["running", "needs_reconciliation"].contains(&task["status"].as_str().unwrap_or(""))
        }) {
            continue;
        }
        let candidate = tasks
            .iter()
            .find(|task| task["status"] == "paused")
            .or_else(|| {
                tasks.iter().find(|task| {
                    ["queued", "waiting_review"].contains(&task["status"].as_str().unwrap_or(""))
                })
            });
        let Some(task) = candidate else {
            continue;
        };
        let Some(id) = task["id"].as_str() else {
            continue;
        };
        if !admitted.contains(id)
            || crate::session_model::validate_session(
                state,
                session["id"].as_str().unwrap_or(""),
            )
            .is_err()
            || validate_task(state, id).is_err()
            || !crate::reviews::task_review_ready(state, task)
        {
            continue;
        }
        return Some(id.into());
    }
    None
}

pub(crate) fn update_status(state: &mut Value) {
    let tasks = list(state, "tasks").to_vec();
    let pending: HashSet<_> = list(state, "humanReviews")
        .iter()
        .filter(|r| r["status"] == "pending")
        .filter_map(|r| r["sessionId"].as_str().map(str::to_owned))
        .collect();
    for session in state["sessions"].as_array_mut().into_iter().flatten() {
        let owned: Vec<_> = tasks
            .iter()
            .filter(|task| task["sessionId"] == session["id"])
            .collect();
        if owned
            .iter()
            .any(|task| task["status"] == "needs_reconciliation" && task["steering"] != "sending")
        {
            session["status"] = json!("blocked");
            continue;
        }
        if ["paused", "pausing", "resuming"]
            .contains(&session["status"].as_str().unwrap_or(""))
        {
            continue;
        }
        let active = owned.iter().find(|task| task["status"] == "running");
        session["status"] = json!(if let Some(task) = active {
            if task["turnId"].is_null() {
                "starting"
            } else {
                "running"
            }
        } else if owned.iter().any(|task| task["status"] == "paused") {
            "paused"
        } else if pending.contains(session["id"].as_str().unwrap_or_default())
            || owned.iter().any(|task| task["status"] == "waiting_review")
        {
            "blocked"
        } else if owned.iter().any(|task| task["status"] == "queued") {
            "queued"
        } else if owned.last().is_some_and(|task| task["status"] == "failed") {
            "blocked"
        } else if owned
            .last()
            .is_some_and(|task| task["status"] == "completed")
        {
            "completed"
        } else {
            "idle"
        });
    }
    let sessions = list(state, "sessions");
    let status = if sessions.iter().any(|session| {
        ["running", "starting", "resuming"].contains(&session["status"].as_str().unwrap_or(""))
    }) {
        "running"
    } else if sessions.iter().any(|session| session["status"] == "pausing") {
        "pausing"
    } else if sessions.iter().any(|session| session["status"] == "blocked") {
        "blocked"
    } else if sessions.iter().any(|session| session["status"] == "queued") {
        "running"
    } else if tasks.iter().any(|task| task["status"] == "waiting_review")
        || !pending.is_empty()
    {
        "blocked"
    } else if sessions.iter().any(|session| session["status"] == "paused") {
        "paused"
    } else if tasks.is_empty()
        || tasks
            .iter()
            .all(|task| task["status"] == "cancelled")
    {
        "idle"
    } else {
        "completed"
    };
    state["project"]["status"] = json!(status);
    state["project"]["updatedAt"] = json!(crate::workflow::now());
}

fn task_index(state: &Value, task_id: &str) -> Result<usize, String> {
    list(state, "tasks")
        .iter()
        .position(|task| task["id"] == task_id)
        .ok_or("找不到任务。".into())
}

fn input_entry_id(task: &Value) -> String {
    if task["resumeCount"].as_u64().unwrap_or(0) > 0 {
        format!(
            "continuation:{}:{}",
            task["id"].as_str().unwrap_or(""),
            task["resumeCount"]
        )
    } else {
        format!("input:{}", task["id"].as_str().unwrap_or(""))
    }
}

pub(crate) fn sync_input(state: &mut Value, task_index: usize) {
    let task = state["tasks"][task_index].clone();
    let id = input_entry_id(&task);
    if let Some(entries) = state["conversation"].as_array_mut() {
        for entry in entries {
            if entry["id"] == id {
                entry["nativeThreadId"] = task["nativeThreadId"].clone();
                entry["turnId"] = task["turnId"].clone();
                entry["status"] = task["status"].clone();
                if !task["finishedAt"].is_null() {
                    entry["completedAt"] = task["finishedAt"].clone();
                }
            }
        }
    }
}

pub fn begin(state: &mut Value, task_id: &str) -> Result<(), String> {
    let index = task_index(state, task_id)?;
    let task = &state["tasks"][index];
    let session_id = task["sessionId"]
        .as_str()
        .ok_or("任务会话编号不正确。")?
        .to_owned();
    validate_task(state, task_id)?;
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
        .unwrap();
    if ["paused", "pausing"].contains(&session["status"].as_str().unwrap_or("")) {
        return Err("会话仍在暂停中。".into());
    }
    if !["queued", "paused", "waiting_review"].contains(&task["status"].as_str().unwrap_or("")) {
        return Err("当前任务状态不能派发。".into());
    }
    if list(state, "tasks").iter().any(|other| {
        other["sessionId"] == session_id
            && ["running", "needs_reconciliation"].contains(&other["status"].as_str().unwrap_or(""))
    }) {
        return Err("会话已有执行中或待核对的任务。".into());
    }
    if !crate::reviews::task_review_ready(state, task) {
        return Err("等待人工核对，当前依据尚未通过或已变化。".into());
    }
    let thread = task["nativeThreadId"]
        .as_str()
        .or_else(|| session["threads"][task["mode"].as_str().unwrap()].as_str())
        .map(str::to_owned);
    let continuing = (task["status"] == "paused" && !task["turnId"].is_null())
        || !list(task, "previousTurnIds").is_empty();
    let task = &mut state["tasks"][index];
    if continuing {
        let old = task["turnId"].clone();
        if task["previousTurnIds"].is_null() {
            task["previousTurnIds"] = json!([]);
        }
        if !old.is_null() && !list(task, "previousTurnIds").contains(&old) {
            task["previousTurnIds"].as_array_mut().unwrap().push(old);
        }
        task["turnId"] = Value::Null;
        task["resumeCount"] = json!(task["resumeCount"].as_u64().unwrap_or(0) + 1);
    }
    task["nativeThreadId"] = json!(thread);
    task["status"] = json!("running");
    task["pauseRequested"] = json!(false);
    task["stopRequested"] = json!(false);
    task["error"] = Value::Null;
    task["finishedAt"] = Value::Null;
    for session in state["sessions"].as_array_mut().unwrap() {
        if session["id"] == session_id {
            session["status"] = json!("starting");
        }
    }
    sync_input(state, index);
    update_status(state);
    Ok(())
}

pub fn bind_thread(state: &mut Value, task_id: &str, thread_id: &str) -> Result<(), String> {
    if thread_id.is_empty() {
        return Err("原生会话缺少编号，需要核对。".into());
    }
    let index = task_index(state, task_id)?;
    let task = &state["tasks"][index];
    if task["status"] != "running" {
        return Err("任务已停止派发。".into());
    }
    if task["nativeThreadId"]
        .as_str()
        .is_some_and(|existing| existing != thread_id)
    {
        return Err("原生会话关联发生冲突，需要核对。".into());
    }
    let session_id = task["sessionId"].clone();
    let mode = task["mode"].as_str().ok_or("任务模式缺失。")?.to_owned();
    state["tasks"][index]["nativeThreadId"] = json!(thread_id);
    for session in state["sessions"].as_array_mut().unwrap() {
        if session["id"] == session_id {
            session["threads"][&mode] = json!(thread_id);
        }
    }
    sync_input(state, index);
    Ok(())
}

pub fn record_session(
    state: &mut Value,
    task_id: &str,
    provenance: Value,
    configuration: Option<Value>,
) -> Result<(), String> {
    let index = task_index(state, task_id)?;
    let task = &mut state["tasks"][index];
    let attempt = task["attempt"].as_u64().unwrap_or(1);
    let resume = task["resumeCount"].as_u64().unwrap_or(0);
    task["provenance"] = provenance.clone();
    let mut item = provenance;
    item["id"] = json!(format!("provenance:{task_id}:{attempt}:{resume}"));
    item["type"] = json!("executionProvenance");
    let runtime_label = item["native"]["displayName"]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or("Codex");
    item["text"] = json!(format!(
        "执行来源：请求模型 {}；原生模型回执 {}；{} {}。",
        item["requestedModel"].as_str().unwrap_or("原生默认"),
        item["actualModel"].as_str().unwrap_or("未知"),
        runtime_label,
        item["native"]["version"].as_str().unwrap_or("版本未知")
    ));
    record_item(state, index, &item, true);
    if let Some(mut configuration) = configuration {
        configuration["id"] = json!(format!("session:{task_id}:{attempt}:{resume}"));
        record_item(state, index, &configuration, true);
    }
    Ok(())
}

pub fn bind_turn(state: &mut Value, task_id: &str, turn_id: &str) -> Result<(), String> {
    if turn_id.is_empty() {
        return Err("原生执行缺少轮次编号，需要核对。".into());
    }
    let index = task_index(state, task_id)?;
    let task = &state["tasks"][index];
    if !task["turnId"].is_null() && task["turnId"] != turn_id {
        return Err("原生轮次关联发生冲突，需要核对。".into());
    }
    if task["nativeThreadId"].is_null() {
        return Err("原生轮次缺少所属会话，需要核对。".into());
    }
    state["tasks"][index]["turnId"] = json!(turn_id);
    let task = state["tasks"][index].clone();
    if task["resumeCount"].as_u64().unwrap_or(0) > 0
        && !list(state, "conversation")
            .iter()
            .any(|entry| entry["id"] == input_entry_id(&task))
    {
        let message = "用户已继续这个暂停的会话。请基于当前会话历史继续尚未完成的任务，先核对已经执行的步骤和结果；不要从头重做，不要重复已经完成的工具或外部操作。";
        let entry = json!({
            "id": input_entry_id(&task),
            "seq": list(state, "conversation")
                .iter()
                .filter_map(|entry| entry["seq"].as_u64())
                .max()
                .unwrap_or(0)
                + 1,
            "sessionId": task["sessionId"],
            "taskId": task["id"],
            "nativeThreadId": task["nativeThreadId"],
            "turnId": turn_id,
            "itemId": null,
            "direction": "input",
            "source": {"kind": "system"},
            "controlActionId": task["resumeActionId"],
            "content": [{"type": "text", "text": message, "text_elements": []}],
            "text": message,
            "createdAt": crate::workflow::now(),
            "status": task["status"]
        });
        state["conversation"].as_array_mut().unwrap().push(entry);
    }
    if task["status"] == "running" {
        let pausing = list(state, "sessions")
            .iter()
            .any(|s| s["id"] == task["sessionId"] && s["status"] == "pausing");
        if pausing {
            state["tasks"][index]["pauseRequested"] = json!(true);
        }
        for session in state["sessions"].as_array_mut().unwrap() {
            if session["id"] == task["sessionId"]
                && !["pausing", "resuming"].contains(&session["status"].as_str().unwrap_or(""))
            {
                session["status"] = json!("running");
            }
        }
    }
    sync_input(state, index);
    update_status(state);
    Ok(())
}

pub fn control(state: &mut Value, command: &Value) -> Result<(), String> {
    let kind = command["type"].as_str().ok_or("会话控制格式不正确。")?;
    if !["pause_session", "resume_session", "stop_session"].contains(&kind) {
        return Err("会话控制不受支持。".into());
    }
    let session_id = command["sessionId"].as_str().ok_or("请选择已有会话。")?;
    if !list(state, "sessions").iter().any(|s| s["id"] == session_id) {
        return Err("会话不存在。".into());
    }
    if kind == "resume_session" {
        crate::session_model::validate_session(state, session_id)?;
        let tasks = list(state, "tasks").to_vec();
        if tasks.iter().any(|task| {
            task["sessionId"] == session_id
                && task["stopRequested"] == true
                && task["status"] == "running"
        }) {
            return Err("停止结果尚未确认，请先核对任务。".into());
        }
        for task in &tasks {
            if task["sessionId"] == session_id
                && ["queued", "paused", "waiting_review"]
                    .contains(&task["status"].as_str().unwrap_or(""))
            {
                validate_task(state, task["id"].as_str().ok_or("任务编号不正确。")?)?;
            }
        }
        let action = id()?;
        for task in state["tasks"].as_array_mut().unwrap() {
            if task["sessionId"] == session_id
                && (task["status"] == "paused" || task["pauseRequested"] == true)
            {
                task["resumeActionId"] = json!(action);
                if task["status"] == "running" && task["turnId"].is_null() {
                    task["pauseRequested"] = json!(false);
                }
            }
        }
        let updated_tasks = list(state, "tasks").to_vec();
        for session in state["sessions"].as_array_mut().unwrap() {
            if session["id"] != session_id {
                continue;
            }
            let owned: Vec<_> = updated_tasks
                .iter()
                .filter(|task| task["sessionId"] == session_id)
                .collect();
            let active = owned.iter().find(|task| task["status"] == "running");
            session["status"] = json!(if owned
                .iter()
                .any(|task| task["status"] == "needs_reconciliation")
            {
                "blocked"
            } else if let Some(task) = active {
                if task["pauseRequested"] == true {
                    "resuming"
                } else if task["turnId"].is_null() {
                    "starting"
                } else {
                    "running"
                }
            } else if owned.iter().any(|task| task["status"] == "paused") {
                "resuming"
            } else {
                "idle"
            });
        }
    } else if kind == "stop_session" {
        let now = crate::workflow::now();
        for task in state["tasks"].as_array_mut().unwrap() {
            if task["sessionId"] != session_id {
                continue;
            }
            if task["status"] == "running" {
                task["stopRequested"] = json!(true);
                task["pauseRequested"] = json!(true);
            } else if ["queued", "paused", "waiting_review"]
                .contains(&task["status"].as_str().unwrap_or(""))
            {
                task["status"] = json!("cancelled");
                task["finishedAt"] = json!(now);
                task["error"] = json!("用户停止会话，未派发任务已取消。");
            }
        }
        for review in state["humanReviews"].as_array_mut().into_iter().flatten() {
            if review["sessionId"] == session_id && review["status"] == "pending" {
                review["status"] = json!("withdrawn");
            }
        }
        let has_running = list(state, "tasks")
            .iter()
            .any(|task| task["sessionId"] == session_id && task["status"] == "running");
        for session in state["sessions"].as_array_mut().unwrap() {
            if session["id"] == session_id {
                session["status"] = json!(if has_running { "pausing" } else { "idle" });
            }
        }
    } else {
        for task in state["tasks"].as_array_mut().unwrap() {
            if task["sessionId"] == session_id
                && task["status"] == "running"
                && !task["turnId"].is_null()
            {
                task["pauseRequested"] = json!(true);
            }
        }
        let has_running = list(state, "tasks")
            .iter()
            .any(|task| task["sessionId"] == session_id && task["status"] == "running");
        for session in state["sessions"].as_array_mut().unwrap() {
            if session["id"] == session_id {
                session["status"] = json!(if has_running { "pausing" } else { "paused" });
            }
        }
    }
    for index in 0..list(state, "tasks").len() {
        if state["tasks"][index]["sessionId"] == session_id {
            sync_input(state, index);
        }
    }
    update_status(state);
    Ok(())
}

fn content_text(value: &Value) -> String {
    if matches!(value["type"].as_str(), Some("image" | "localImage")) {
        return value["path"]
            .as_str()
            .or_else(|| value["url"].as_str())
            .unwrap_or("图片")
            .to_owned();
    }
    if let Some(text) = value.as_str() {
        return text.into();
    }
    if let Some(items) = value.as_array() {
        return items
            .iter()
            .map(content_text)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
    }
    if value.is_null() {
        return String::new();
    }
    if value["type"] == "reasoning" {
        for field in ["summary", "content"] {
            let text = list(value, field)
                .iter()
                .filter_map(Value::as_str)
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            if !text.is_empty() {
                return text;
            }
        }
    }
    if let Some(text) = value["text"].as_str() {
        return text.into();
    }
    if !value["content"].is_null() {
        return content_text(&value["content"]);
    }
    if value["type"] == "commandExecution" {
        let mut text = value["command"].as_str().unwrap_or("执行命令").to_owned();
        if let Some(output) = value["aggregatedOutput"]
            .as_str()
            .filter(|text| !text.is_empty())
        {
            text.push('\n');
            text.push_str(output);
        }
        return text;
    }
    if value["type"] == "fileChange" {
        let mut text = list(value, "changes")
            .iter()
            .filter_map(|change| change["path"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if let Some(output) = value["aggregatedOutput"]
            .as_str()
            .filter(|text| !text.is_empty())
        {
            text.push('\n');
            text.push_str(output);
        }
        return text;
    }
    serde_json::to_string_pretty(value).unwrap_or_default()
}

fn record_item(state: &mut Value, index: usize, item: &Value, completed: bool) -> bool {
    let Some(item_id) = item["id"].as_str().filter(|id| !id.is_empty()) else {
        return false;
    };
    let task = state["tasks"][index].clone();
    let conversation = list(state, "conversation");
    let mut position = conversation.iter().position(|entry| {
        entry["nativeThreadId"] == task["nativeThreadId"]
            && entry["turnId"] == task["turnId"]
            && entry["itemId"] == item_id
    });
    if position.is_none() && item["type"] == "userMessage" {
        position = conversation
            .iter()
            .position(|entry| entry["id"] == input_entry_id(&task) && entry["itemId"].is_null());
    }
    if position.is_some_and(|position| {
        !completed
            && (!conversation[position]["completedAt"].is_null()
                || conversation[position]["status"] == "completed")
    }) {
        return false;
    }
    let mut entry = position
        .map(|position| conversation[position].clone())
        .unwrap_or_else(|| {
            let kind = item["type"].as_str().unwrap_or("");
            json!({
                "id": format!(
                    "native:{}:{}:{item_id}",
                    task["nativeThreadId"].as_str().unwrap_or(""),
                    task["turnId"].as_str().unwrap_or("")
                ),
                "seq": conversation
                    .iter()
                    .filter_map(|entry| entry["seq"].as_u64())
                    .max()
                    .unwrap_or(0)
                    + 1,
                "sessionId": task["sessionId"],
                "taskId": task["id"],
                "nativeThreadId": task["nativeThreadId"],
                "turnId": task["turnId"],
                "itemId": item_id,
                "direction": if kind == "userMessage" {
                    "input"
                } else if ["agentMessage", "reasoning"].contains(&kind) {
                    "output"
                } else {
                    "event"
                },
                "source": if kind == "userMessage" {
                    json!({"kind": "unknown"})
                } else {
                    json!({
                        "kind": "session",
                        "sessionId": task["sessionId"],
                        "name": task["sessionSnapshot"]["name"]
                    })
                },
                "createdAt": crate::workflow::now()
            })
        });
    entry["nativeThreadId"] = task["nativeThreadId"].clone();
    entry["turnId"] = task["turnId"].clone();
    entry["itemId"] = json!(item_id);
    entry["nativeRole"] = json!(if item["type"] == "userMessage" {
        "user"
    } else if item["type"] == "agentMessage" || item["type"] == "reasoning" {
        "assistant"
    } else {
        "tool"
    });
    entry["rawItem"] = item.clone();
    if entry["id"] == input_entry_id(&task) {
        if entry["source"]["kind"] != "session" && entry["content"]["type"] != "reviewDecision" {
            let content = entry["content"].clone();
            entry["content"] = json!({
                "input": if content.is_array() { content } else { content["input"].clone() },
                "native": item
            });
        }
    } else {
        entry["content"] = item.clone();
        entry["text"] = json!(content_text(item));
    }
    entry["status"] = item
        .get("status")
        .cloned()
        .unwrap_or_else(|| json!(if completed { "completed" } else { "inProgress" }));
    if completed && entry["completedAt"].is_null() {
        entry["completedAt"] = json!(crate::workflow::now());
    }
    if let Some(position) = position {
        if state["conversation"][position] == entry {
            return false;
        }
        state["conversation"][position] = entry;
    } else {
        state["conversation"].as_array_mut().unwrap().push(entry);
    }
    true
}

fn record_plan(state: &mut Value, index: usize, params: &Value) -> bool {
    let task = &state["tasks"][index];
    let item_id = format!("plan:{}", task["turnId"].as_str().unwrap_or(""));
    let previous = list(state, "conversation")
        .iter()
        .find(|entry| {
            entry["nativeThreadId"] == task["nativeThreadId"]
                && entry["turnId"] == task["turnId"]
                && entry["itemId"] == item_id
        })
        .cloned();
    if previous
        .as_ref()
        .is_some_and(|entry| !entry["completedAt"].is_null() || entry["status"] == "completed")
    {
        return false;
    }
    let item = json!({"id":item_id,"type":"plan","plan":params["plan"],"explanation":params["explanation"]});
    let changed = record_item(state, index, &item, false);
    let mut receipts = Vec::new();
    let old = previous
        .as_ref()
        .map(|entry| list(entry, "planStepReceipts"))
        .unwrap_or(&[]);
    for step in list(params, "plan") {
        let Some(name) = step["step"].as_str().filter(|name| !name.trim().is_empty()) else {
            continue;
        };
        if list(params, "plan")
            .iter()
            .filter(|other| other["step"] == name)
            .count()
            > 1
        {
            continue;
        }
        let raw_status = step["status"].as_str().unwrap_or("");
        let status = match raw_status {
            "error" => "failed",
            "pending" | "inProgress" | "completed" | "failed" => raw_status,
            _ => "unknown",
        };
        let mut receipt = json!({"step":name,"status":status});
        if status == "failed" {
            if let Some(reason) = step["error"]["message"]
                .as_str()
                .or_else(|| step["error"].as_str())
                .or_else(|| step["reason"]["message"].as_str())
                .or_else(|| step["reason"].as_str())
                .filter(|text| !text.trim().is_empty())
            {
                receipt["reason"] = json!(reason.trim());
            }
        }
        let old = old.iter().find(|old| {
            old["step"] == name && old["status"] == status && old["reason"] == receipt["reason"]
        });
        receipt["observedAt"] = old
            .map(|old| old["observedAt"].clone())
            .unwrap_or_else(|| json!(crate::workflow::now()));
        receipts.push(receipt);
    }
    let turn_id = state["tasks"][index]["turnId"].clone();
    let thread_id = state["tasks"][index]["nativeThreadId"].clone();
    if let Some(entry) = state["conversation"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|entry| {
            entry["nativeThreadId"] == thread_id
                && entry["turnId"] == turn_id
                && entry["itemId"] == item_id
        })
    {
        entry["planStepReceipts"] = json!(receipts);
    }
    changed
}

fn stream_item(state: &mut Value, index: usize, method: &str, params: &Value) -> bool {
    let Some(item_id) = params["itemId"].as_str().filter(|id| !id.is_empty()) else {
        return false;
    };
    let task = &state["tasks"][index];
    let previous = list(state, "conversation").iter().find(|entry| {
        entry["nativeThreadId"] == task["nativeThreadId"]
            && entry["turnId"] == task["turnId"]
            && entry["itemId"] == item_id
    });
    if previous
        .is_some_and(|entry| !entry["completedAt"].is_null() || entry["status"] == "completed")
    {
        return false;
    }
    let kind = method.split('/').nth(1).unwrap_or("");
    let mut item = previous
        .map(|entry| entry["rawItem"].clone())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({"id":item_id,"type":kind}));
    let delta = params["delta"].as_str().unwrap_or("");
    if kind == "reasoning" {
        let summary = method != "item/reasoning/textDelta";
        let Some(part) = params[if summary {
            "summaryIndex"
        } else {
            "contentIndex"
        }]
        .as_u64()
        .and_then(|index| usize::try_from(index).ok()) else {
            return false;
        };
        let field = if summary { "summary" } else { "content" };
        if !item[field].is_array() {
            item[field] = json!([]);
        }
        let parts = item[field].as_array_mut().unwrap();
        if part > parts.len() {
            return false;
        }
        if part == parts.len() {
            parts.push(json!(""));
        }
        parts[part] = json!(format!("{}{delta}", parts[part].as_str().unwrap_or("")));
    } else {
        let field = if method.ends_with("outputDelta") {
            "aggregatedOutput"
        } else {
            "text"
        };
        item[field] = json!(format!("{}{delta}", item[field].as_str().unwrap_or("")));
    }
    record_item(state, index, &item, false)
}

pub fn notification(state: &mut Value, method: &str, params: &Value) -> bool {
    let Some(thread_id) = params["threadId"].as_str() else {
        return false;
    };
    let turn_id = params["turnId"]
        .as_str()
        .or_else(|| params["turn"]["id"].as_str())
        .map(str::to_owned)
        .or_else(|| {
            if method == "error" {
                list(state, "tasks")
                    .iter()
                    .find(|task| {
                        task["status"] == "running" && task["nativeThreadId"] == thread_id
                    })
                    .and_then(|task| task["turnId"].as_str().map(str::to_owned))
            } else {
                None
            }
        });
    let Some(turn_id) = turn_id.as_deref().filter(|id| !id.is_empty()) else {
        return false;
    };
    if matches!(method, "item/started" | "item/completed")
        && params["item"]["type"] == "userMessage"
        && params["item"]["clientId"].is_string()
    {
        let steered = list(state, "tasks").iter().find(|t| {
            !t["steering"].is_null()
                && t["id"] == params["item"]["clientId"]
                && t["nativeThreadId"] == thread_id
                && t["turnId"] == turn_id
        });
        if let Some(session) = steered
            .and_then(|t| list(state, "sessions").iter().find(|s| s["id"] == t["sessionId"]))
            .cloned()
        {
            let entry = json!({
                "turnId": turn_id,
                "item": params["item"],
                "startedAtMs": chrono::Utc::now().timestamp_millis()
            });
            if crate::session_queries::import_item(state, &session, thread_id, &entry).is_ok() {
                update_status(state);
                return true;
            }
        }
    }
    let task = list(state, "tasks")
        .iter()
        .position(|task| {
            task["status"] == "running"
                && task["nativeThreadId"] == thread_id
                && task["turnId"] == turn_id
        })
        .or_else(|| {
            if list(state, "tasks").iter().any(|task| {
                task["nativeThreadId"] == thread_id
                    && (task["turnId"] == turn_id
                        || list(task, "previousTurnIds").iter().any(|id| id == turn_id))
            }) {
                return None;
            }
            list(state, "tasks").iter().position(|task| {
                task["status"] == "running"
                    && task["nativeThreadId"] == thread_id
                    && task["turnId"].is_null()
            })
        });
    let Some(index) = task else {
        return false;
    };
    let supported = method == "error"
        || method == "turn/started"
        || method == "turn/completed"
        || method == "item/started"
        || method == "item/completed"
        || method == "turn/plan/updated"
        || [
            "item/agentMessage/delta",
            "item/plan/delta",
            "item/reasoning/summaryTextDelta",
            "item/reasoning/summaryPartAdded",
            "item/reasoning/textDelta",
            "item/commandExecution/outputDelta",
            "item/fileChange/outputDelta",
        ]
        .contains(&method);
    if !supported {
        return false;
    }
    let task_id = state["tasks"][index]["id"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    if state["tasks"][index]["turnId"].is_null() && bind_turn(state, &task_id, turn_id).is_err() {
        return false;
    }
    if method == "turn/started" {
        return true;
    }
    if method == "error" {
        let Some(message) = params["error"]["message"]
            .as_str()
            .or_else(|| params["error"].as_str())
            .filter(|message| !message.is_empty())
        else {
            return false;
        };
        state["tasks"][index]["error"] = json!(message);
        let changed = record_item(
            state,
            index,
            &json!({"id":format!("error:{turn_id}"),"type":"nativeError","text":message,"error":params["error"],"willRetry":params["willRetry"]}),
            true,
        );
        update_status(state);
        return changed;
    }
    if method == "item/started" || method == "item/completed" {
        return record_item(state, index, &params["item"], method == "item/completed");
    }
    if method == "turn/plan/updated" {
        return record_plan(state, index, params);
    }
    if method != "turn/completed" {
        return stream_item(state, index, method, params);
    }
    for item in list(&params["turn"], "items") {
        record_item(state, index, item, true);
    }
    let task = &state["tasks"][index];
    let session_id = task["sessionId"].clone();
    let interrupted = params["turn"]["status"] == "interrupted";
    let stopped = task["stopRequested"] == true;
    let paused = interrupted && task["pauseRequested"] == true && !stopped;
    let successful = params["turn"]["status"] == "completed" && params["turn"]["error"].is_null();
    let session_status = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
        .map(|s| s["status"].as_str().unwrap_or(""))
        .unwrap_or("")
        .to_owned();
    let task = &mut state["tasks"][index];
    task["finishedAt"] = if paused {
        Value::Null
    } else {
        json!(crate::workflow::now())
    };
    task["pauseRequested"] = json!(false);
    task["status"] = json!(if successful {
        "completed"
    } else if paused {
        "paused"
    } else if interrupted && stopped {
        "cancelled"
    } else {
        "failed"
    });
    task["error"] = if successful || paused {
        Value::Null
    } else if interrupted && stopped {
        json!("用户停止会话，原生轮次已确认中断。")
    } else {
        params["turn"]["error"]["message"]
            .as_str()
            .map(Value::from)
            .unwrap_or_else(|| json!("原生轮次失败，请核对成果。"))
    };
    if successful {
        let result = list(state, "conversation")
            .iter()
            .rev()
            .find(|entry| entry["taskId"] == task_id && entry["rawItem"]["type"] == "agentMessage")
            .map(|entry| entry["text"].clone())
            .unwrap_or(Value::Null);
        state["tasks"][index]["result"] = result;
    }
    for session in state["sessions"].as_array_mut().unwrap() {
        if session["id"] == session_id {
            session["status"] = json!(if successful {
                if session_status == "pausing" && !stopped {
                    "paused"
                } else {
                    "idle"
                }
            } else if paused {
                if session_status == "resuming" {
                    "resuming"
                } else {
                    "paused"
                }
            } else if interrupted && stopped {
                "idle"
            } else {
                "blocked"
            });
        }
    }
    sync_input(state, index);
    update_status(state);
    true
}

pub(crate) fn activity(
    state: &mut Value,
    session_id: Value,
    task_id: Value,
    kind: &str,
    text: &str,
) {
    let next = list(state, "activities")
        .iter()
        .filter_map(|entry| entry["id"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    if !state["activities"].is_array() {
        state["activities"] = json!([]);
    }
    state["activities"].as_array_mut().unwrap().push(json!({
        "id": next,
        "sessionId": session_id,
        "taskId": task_id,
        "kind": kind,
        "text": text,
        "createdAt": crate::workflow::now()
    }));
}

pub fn fail(state: &mut Value, task_id: &str, reason: &str, unknown: bool) {
    let Ok(index) = task_index(state, task_id) else {
        return;
    };
    let task = &mut state["tasks"][index];
    if ["completed", "cancelled"].contains(&task["status"].as_str().unwrap_or("")) {
        return;
    }
    task["status"] = json!(if unknown {
        "needs_reconciliation"
    } else {
        "failed"
    });
    task["error"] = json!(reason);
    if !unknown {
        task["finishedAt"] = json!(crate::workflow::now());
    }
    let session_id = task["sessionId"].clone();
    for session in state["sessions"].as_array_mut().unwrap() {
        if session["id"] == session_id {
            session["status"] = json!("blocked");
        }
    }
    activity(state, session_id, json!(task_id), "error", reason);
    sync_input(state, index);
    update_status(state);
}

pub fn recover(state: &mut Value) -> bool {
    let mut changed = false;
    for task in state["tasks"].as_array_mut().into_iter().flatten() {
        let uncertain = task["status"] == "running"
            || (task["status"] == "queued"
                && (!task["turnId"].is_null() || !list(task, "previousTurnIds").is_empty()));
        if uncertain || task["steering"] == "sending" {
            task["status"] = json!("needs_reconciliation");
            task["error"] = json!("引擎曾退出或原生连接中断，请先核对原生会话后再明确重试。");
            if task["steering"] == "sending" {
                task["steering"] = json!("unknown");
            }
            changed = true;
        }
    }
    let tasks = list(state, "tasks").to_vec();
    for session in state["sessions"].as_array_mut().into_iter().flatten() {
        if session["status"] == "resuming"
            && tasks
                .iter()
                .any(|task| task["sessionId"] == session["id"] && task["status"] == "paused")
        {
            session["status"] = json!("paused");
            changed = true;
        }
    }
    if !changed {
        return false;
    }
    for session in state["sessions"].as_array_mut().into_iter().flatten() {
        if tasks.iter().any(|task| {
            task["sessionId"] == session["id"] && task["status"] == "needs_reconciliation"
        }) {
            session["status"] = json!("blocked");
        }
    }
    for index in 0..tasks.len() {
        sync_input(state, index);
    }
    activity(
        state,
        Value::Null,
        Value::Null,
        "recovery",
        if tasks
            .iter()
            .any(|task| task["status"] == "needs_reconciliation")
        {
            "发现未确认执行，已停止自动派发。"
        } else {
            "已恢复暂停任务，等待明确继续。"
        },
    );
    update_status(state);
    true
}

pub fn halt_before_turn(state: &mut Value, task_id: &str) -> bool {
    let Ok(index) = task_index(state, task_id) else {
        return true;
    };
    let task = &state["tasks"][index];
    if task["status"] != "running" {
        return true;
    }
    let session_id = task["sessionId"].clone();
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id);
    let stopped = task["stopRequested"] == true;
    let paused = task["pauseRequested"] == true
        || session.is_some_and(|s| {
            ["pausing", "paused"].contains(&s["status"].as_str().unwrap_or(""))
        });
    let problem = material_error(state, task);
    let waiting = problem.is_some() || !crate::reviews::task_review_ready(state, task);
    if !stopped && !paused && !waiting {
        return false;
    }
    let task = &mut state["tasks"][index];
    task["status"] = json!(if stopped {
        "cancelled"
    } else if paused || !list(task, "previousTurnIds").is_empty() {
        "paused"
    } else {
        "waiting_review"
    });
    if stopped {
        task["finishedAt"] = json!(crate::workflow::now());
        task["error"] = json!("用户在原生轮次启动前停止会话。");
    } else if let Some(reason) = problem {
        task["error"] = json!(format!("等待人工核对材料：{reason}"));
    }
    let next_session_status = if stopped {
        "idle"
    } else if waiting {
        "blocked"
    } else {
        "paused"
    };
    for session in state["sessions"].as_array_mut().unwrap() {
        if session["id"] == session_id {
            session["status"] = json!(next_session_status);
        }
    }
    sync_input(state, index);
    update_status(state);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Value {
        json!({
            "project": {"id": "project", "status": "idle", "mode": "codex", "updatedAt": "original"},
            "sessions": [
                {
                    "id": "one",
                    "kind": "chat",
                    "primaryIssueId": null,
                    "name": "One",
                    "instructions": "Read and reply",
                    "tools": [],
                    "skills": [],
                    "plugins": [],
                    "model": null,
                    "reasoningEffort": null,
                    "revision": 1,
                    "threads": {"codex": "old-thread"},
                    "status": "idle",
                    "createdAt": "2026-12-31T00:00:00.000Z",
                    "updatedAt": "2026-12-31T00:00:00.000Z"
                },
                {
                    "id": "two",
                    "kind": "chat",
                    "primaryIssueId": null,
                    "name": "Two",
                    "instructions": "Check the answer",
                    "tools": [],
                    "skills": [],
                    "plugins": [],
                    "model": null,
                    "reasoningEffort": null,
                    "revision": 1,
                    "threads": {},
                    "status": "idle",
                    "createdAt": "2026-12-31T00:00:00.000Z",
                    "updatedAt": "2026-12-31T00:00:00.000Z"
                }
            ],
            "tasks": [],
            "conversation": [],
            "activities": [],
            "humanReviews": []
        })
    }

    fn command(session: &str, text: &str) -> Value {
        json!({
            "type": "send_message",
            "projectId": "project",
            "sessionId": session,
            "mode": "codex",
            "input": [{"type": "text", "text": text, "text_elements": []}]
        })
    }

    #[test]
    fn accepted_input_is_stored_once_and_only_admitted_work_can_run() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "第一条输入")).unwrap();
        assert_eq!(state["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(state["tasks"][0]["status"], "queued");
        assert_eq!(state["tasks"][0]["sessionId"], "one");
        assert_eq!(state["tasks"][0]["nativeInput"][0]["text"], "第一条输入");
        assert_eq!(state["tasks"][0]["sessionSnapshot"]["name"], "One");
        assert!(state["tasks"][0]["sessionSnapshot"].get("threads").is_none());
        assert_eq!(state["conversation"][0]["id"], format!("input:{id}"));
        assert_eq!(state["conversation"][0]["sessionId"], "one");
        assert_eq!(state["conversation"][0]["source"], json!({"kind":"user"}));
        assert_eq!(next_task(&state, &HashSet::new()), None);
        assert_eq!(next_task(&state, &HashSet::from([id.clone()])), Some(id));
    }

    #[test]
    fn pause_resume_and_stop_session_isolate_target_session_without_affecting_sibling() {
        let mut state = state();
        let t1 = enqueue(&mut state, &command("one", "keep original")).unwrap();
        let t1_queued = enqueue(&mut state, &command("one", "later")).unwrap();
        let t2 = enqueue(&mut state, &command("two", "sibling work")).unwrap();
        begin(&mut state, &t1).unwrap();
        bind_turn(&mut state, &t1, "turn-1").unwrap();
        begin(&mut state, &t2).unwrap();
        bind_thread(&mut state, &t2, "thread-two").unwrap();
        bind_turn(&mut state, &t2, "turn-two").unwrap();

        let admitted = HashSet::from([t1.clone(), t1_queued.clone(), t2.clone()]);
        control(&mut state, &json!({"type":"pause_session","sessionId":"one"})).unwrap();
        assert_eq!(state["tasks"][0]["pauseRequested"], true);
        assert_eq!(state["sessions"][0]["status"], "pausing");
        assert_eq!(state["sessions"][1]["status"], "running");

        control(&mut state, &json!({"type":"resume_session","sessionId":"one"})).unwrap();
        assert_eq!(state["sessions"][0]["status"], "resuming");
        assert!(notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"interrupted","items":[]}})
        ));
        assert_eq!(state["tasks"][0]["status"], "paused");
        assert_eq!(next_task(&state, &admitted), Some(t1.clone()));

        begin(&mut state, &t1).unwrap();
        bind_turn(&mut state, &t1, "turn-2").unwrap();

        control(&mut state, &json!({"type":"stop_session","sessionId":"one"})).unwrap();
        assert_eq!(state["tasks"][0]["stopRequested"], true);
        assert_eq!(state["tasks"][1]["status"], "cancelled");
        assert_eq!(state["tasks"][2]["status"], "running");
        assert_eq!(state["tasks"][2]["stopRequested"], false);

        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-2","status":"interrupted","items":[]}}),
        );
        assert_eq!(state["tasks"][0]["status"], "cancelled");
        assert_eq!(state["sessions"][0]["status"], "idle");
        assert_eq!(state["sessions"][1]["status"], "running");
        assert_eq!(state["project"]["status"], "running");
    }

    #[test]
    fn streaming_and_recovery_emit_session_id_and_native_thread_id() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "original")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        assert!(notification(
            &mut state,
            "item/started",
            &json!({"threadId":"old-thread","turnId":"turn-1","item":{"id":"answer","type":"agentMessage","text":""}})
        ));
        notification(
            &mut state,
            "item/agentMessage/delta",
            &json!({"threadId":"old-thread","turnId":"turn-1","itemId":"answer","delta":"hello"}),
        );
        assert_eq!(state["conversation"][1]["text"], "hello");
        assert_eq!(state["conversation"][1]["sessionId"], "one");
        assert_eq!(state["conversation"][1]["nativeThreadId"], "old-thread");
        assert_eq!(state["conversation"][1]["source"]["kind"], "session");

        assert!(recover(&mut state));
        assert_eq!(state["tasks"][0]["status"], "needs_reconciliation");
        assert_eq!(state["sessions"][0]["status"], "blocked");
        assert!(state["activities"][0].get("nodeId").is_none());
    }
}
