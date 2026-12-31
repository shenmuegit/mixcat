use crate::mcp::{identifier, invalid};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn error(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message})
}

fn id() -> Result<String, Value> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| error("STORAGE_UNAVAILABLE", "无法生成核对编号。"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn hash(bundle: &str) -> String {
    format!("{:x}", Sha256::digest(bundle.as_bytes()))
}

fn receipt(review: &Value) -> Value {
    json!({
        "accepted": true,
        "review_id": review["id"],
        "kind": review["kind"],
        "review_key": review["reviewKey"],
        "version": review["version"],
        "accepted_at": review["createdAt"]
    })
}

fn view(review: &Value) -> Value {
    let mut result = serde_json::Map::new();
    for field in [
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
        if let Some(value) = review.get(field) {
            result.insert(field.to_owned(), value.clone());
        }
    }
    Value::Object(result)
}

fn conversation(state: &mut Value, mut entry: Value) {
    entry["seq"] = json!(
        list(state, "conversation")
            .iter()
            .filter_map(|item| item["seq"].as_u64())
            .max()
            .unwrap_or(0)
            + 1
    );
    if !state["conversation"].is_array() {
        state["conversation"] = json!([]);
    }
    state["conversation"].as_array_mut().unwrap().push(entry);
}

fn identifiers(value: &Value) -> bool {
    value.as_array().is_some_and(|ids| {
        let mut unique = HashSet::new();
        ids.iter()
            .all(|id| identifier(id, 100) && unique.insert(id.as_str().unwrap()))
    })
}

pub fn pending_review_ids_for_session(state: &Value, session_id: &str) -> Vec<Value> {
    list(state, "humanReviews")
        .iter()
        .filter(|review| review["sessionId"] == session_id && review["status"] == "pending")
        .map(|review| review["id"].clone())
        .collect()
}

pub fn session_has_pending_review(state: &Value, session_id: &str) -> bool {
    list(state, "humanReviews")
        .iter()
        .any(|review| review["sessionId"] == session_id && review["status"] == "pending")
}

fn resolve_latest_review<'a>(state: &'a Value, mut review_id: &'a str) -> Option<&'a Value> {
    let reviews = list(state, "humanReviews");
    let mut seen = HashSet::new();
    loop {
        if !seen.insert(review_id.to_owned()) {
            return None;
        }
        let review = reviews.iter().find(|r| r["id"] == review_id)?;
        if review["status"] == "superseded" {
            if let Some(next_id) = review["supersededBy"].as_str().filter(|s| !s.is_empty()) {
                review_id = next_id;
                continue;
            }
        }
        return Some(review);
    }
}

fn review_dependency_resolved(state: &Value, review_id: &str) -> bool {
    let Some(review) = resolve_latest_review(state, review_id) else {
        return false;
    };
    matches!(
        review["status"].as_str(),
        Some("approved" | "changes_requested")
    ) && !review["decision"].is_null()
        && review["decision"]["reviewId"] == review["id"]
        && review["decision"]["version"] == review["version"]
        && review["decision"]["bundleHash"] == review["bundleHash"]
        && crate::attachments::validate_review(state, review, "核对事项").is_ok()
}

pub fn task_review_ready(state: &Value, task: &Value) -> bool {
    let Some(session_id) = task["sessionId"].as_str() else {
        return false;
    };
    if session_has_pending_review(state, session_id) {
        return false;
    }
    list(task, "blockedByReviewIds")
        .iter()
        .all(|id| id.as_str().is_some_and(|rid| review_dependency_resolved(state, rid)))
}

pub fn task_material_error(state: &Value, task: &Value) -> Option<String> {
    for id in list(task, "blockedByReviewIds") {
        let Some(rid) = id.as_str() else { continue };
        if let Some(review) = resolve_latest_review(state, rid) {
            if let Err(reason) = crate::attachments::validate_review(state, review, "核对事项")
            {
                return Some(reason);
            }
        }
    }
    None
}

fn reconcile(state: &mut Value) -> Vec<String> {
    for index in 0..list(state, "tasks").len() {
        let task = &state["tasks"][index];
        if !["queued", "waiting_review"].contains(&task["status"].as_str().unwrap_or(""))
            || !task["turnId"].is_null()
            || !list(task, "previousTurnIds").is_empty()
        {
            continue;
        }
        if task["error"]
            .as_str()
            .is_some_and(|err| err.starts_with("等待人工核对材料："))
        {
            continue;
        }
        let session_id = task["sessionId"].as_str().unwrap_or("").to_owned();
        let mut blocked_by = list(task, "blockedByReviewIds").to_vec();
        for pending_id in pending_review_ids_for_session(state, &session_id) {
            if !blocked_by.contains(&pending_id) {
                blocked_by.push(pending_id);
            }
        }
        state["tasks"][index]["blockedByReviewIds"] = json!(blocked_by);
        let ready = task_review_ready(state, &state["tasks"][index]);
        state["tasks"][index]["status"] = json!(if ready { "queued" } else { "waiting_review" });
    }
    list(state, "tasks")
        .iter()
        .filter(|task| task["status"] == "queued")
        .filter_map(|task| task["id"].as_str().map(str::to_owned))
        .collect()
}

fn current_review(state: &Value, command: &Value) -> Result<usize, String> {
    let index = list(state, "humanReviews")
        .iter()
        .position(|review| review["id"] == command["reviewId"])
        .ok_or("REVISION_CONFLICT: 核对版本、材料或状态已经变化，请刷新后操作。")?;
    let review = &state["humanReviews"][index];
    let has_newer_version = !review["reviewKey"].is_null()
        && list(state, "humanReviews").iter().any(|candidate| {
            candidate["sessionId"] == review["sessionId"]
                && candidate["reviewKey"] == review["reviewKey"]
                && candidate["version"].as_u64().unwrap_or(0)
                    > review["version"].as_u64().unwrap_or(0)
        });
    if review["version"] != command["version"]
        || review["bundleHash"] != command["bundleHash"]
        || !review["bundle"]
            .as_str()
            .is_some_and(|bundle| review["bundleHash"] == hash(bundle))
        || review["status"] != "pending"
        || !review["supersededBy"].is_null()
        || has_newer_version
    {
        return Err("REVISION_CONFLICT: 核对版本、材料或状态已经变化，请刷新后操作。".into());
    }
    Ok(index)
}

fn validate_materials(state: &Value, review: &Value) -> Result<(), String> {
    if !review["bundle"]
        .as_str()
        .is_some_and(|bundle| review["bundleHash"] == hash(bundle))
    {
        return Err("REVISION_CONFLICT: 核对材料摘要已经变化，请重新提交。".into());
    }
    crate::attachments::validate_review(state, review, "本事项")
}

fn activity(state: &mut Value, session_id: &Value, task: &Value, text: &str) {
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
        "taskId": task,
        "kind": "review",
        "text": text,
        "createdAt": crate::workflow::now()
    }));
}

fn decide(state: &mut Value, command: &Value, action_id: &str) -> Result<Vec<String>, String> {
    if !identifier(&json!(action_id), 128) {
        return Err("人工决定必须提供有效的持久命令编号。".into());
    }
    let decision = command["decision"].as_str().unwrap_or("");
    let comment = command["comment"]
        .as_str()
        .ok_or("修改请求必须填写原始意见，意见不能超过 20000 个字符。")?;
    if !["approved", "changes_requested"].contains(&decision)
        || comment.contains('\0')
        || comment.encode_utf16().count() > 20000
        || (decision == "changes_requested" && comment.trim().is_empty())
    {
        return Err("修改请求必须填写原始意见，意见不能超过 20000 个字符。".into());
    }
    let saved = list(state, "humanReviews")
        .iter()
        .find(|review| review["decision"]["commandId"] == action_id)
        .or_else(|| {
            list(state, "humanReviews")
                .iter()
                .find(|review| review["id"] == command["reviewId"] && !review["decision"].is_null())
        });
    if let Some(saved) = saved {
        if ["reviewId", "version", "bundleHash", "decision", "comment"]
            .iter()
            .any(|field| saved["decision"][*field] != command[*field])
        {
            return Err("REQUEST_CONFLICT: 决定命令编号或已保存决定内容冲突。".into());
        }
        return Ok(list(state, "tasks")
            .iter()
            .filter(|task| task["status"] == "queued")
            .filter_map(|task| task["id"].as_str().map(str::to_owned))
            .collect());
    }
    let index = current_review(state, command)?;
    let review = state["humanReviews"][index].clone();
    if review["kind"] == "question" && (decision != "approved" || comment.trim().is_empty()) {
        return Err("请填写回答后再提交。".into());
    }
    let has_earlier_pending = list(state, "humanReviews")
        .iter()
        .take(index)
        .any(|earlier| {
            earlier["sessionId"] == review["sessionId"] && earlier["status"] == "pending"
        });
    if has_earlier_pending {
        return Err("REVISION_CONFLICT: 同会话存在更早提交的待处理核对事项，请按顺序先处理前置事项。".into());
    }
    validate_materials(state, &review)?;
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == review["sessionId"])
        .cloned()
        .ok_or("TARGET_UNAVAILABLE: 核对来源执行会话不存在。")?;
    let source = list(state, "tasks")
        .iter()
        .find(|task| task["id"] == review["taskId"])
        .cloned()
        .ok_or("TARGET_UNAVAILABLE: 核对来源执行会话不存在。")?;
    let body = if review["kind"] == "question" {
        format!(
            "用户回答「{}」（{}）：\n{}",
            review["title"].as_str().unwrap_or(""),
            review["id"].as_str().unwrap(),
            comment
        )
    } else {
        format!(
            "系统投递：用户{}人工核对「{}」版本 {}（{}）。\n原始用户意见：\n{}",
            if decision == "approved" {
                "通过"
            } else {
                "提出修改"
            },
            review["title"].as_str().unwrap_or(""),
            review["version"],
            review["id"].as_str().unwrap(),
            comment
        )
    };
    let next_id = id().map_err(|failure| {
        failure["message"]
            .as_str()
            .unwrap_or("无法生成任务编号。")
            .to_owned()
    })?;
    let created = crate::workflow::now();
    let snapshot = crate::session_model::session_snapshot(state, &session);
    let input = json!({
        "reviewId": review["id"],
        "version": review["version"],
        "decision": decision,
        "comment": comment
    });

    let saved_decision = json!({
        "commandId": action_id,
        "reviewId": review["id"],
        "version": review["version"],
        "bundleHash": review["bundleHash"],
        "decision": decision,
        "comment": comment,
        "createdAt": created,
        "continuationTaskId": next_id
    });
    state["humanReviews"][index]["status"] = json!(decision);
    state["humanReviews"][index]["decision"] = saved_decision.clone();

    let session_id_str = session["id"].as_str().unwrap_or("");
    let remaining_pending = pending_review_ids_for_session(state, session_id_str);
    let initial_status = if remaining_pending.is_empty() {
        "queued"
    } else {
        "waiting_review"
    };
    let mut next = json!({
        "id": next_id,
        "sessionId": session["id"],
        "instruction": body,
        "status": initial_status,
        "turnId": null,
        "nativeThreadId": review["nativeThreadId"],
        "attempt": 1,
        "input": input,
        "result": null,
        "error": null,
        "createdAt": created,
        "finishedAt": null,
        "runId": source["runId"],
        "sessionSnapshot": snapshot,
        "mode": source.get("mode").unwrap_or(&state["project"]["mode"]),
        "blockedByReviewIds": remaining_pending,
        "nativeInput": [{
            "type": "text",
            "text": format!("{}\n\n核对正文：\n{}", body, javascript_json(&review["content"], true)),
            "text_elements": []
        }]
    });
    if let Some(work_context) = source.get("workContext").cloned() {
        next["workContext"] = work_context;
    }
    next["nativeInput"]
        .as_array_mut()
        .unwrap()
        .extend(crate::attachments::native_inputs(
            state,
            list(&review, "attachments"),
        )?);
    state["tasks"].as_array_mut().unwrap().push(next);

    let admitted = reconcile(state);
    let mut content = saved_decision;
    content["type"] = json!("reviewDecision");
    let next_status = list(state, "tasks")
        .iter()
        .find(|task| task["id"] == next_id)
        .map(|task| task["status"].clone())
        .unwrap_or(json!(initial_status));
    conversation(
        state,
        json!({
            "id": format!("input:{next_id}"),
            "sessionId": session["id"],
            "taskId": next_id,
            "nativeThreadId": review["nativeThreadId"],
            "turnId": null,
            "itemId": null,
            "direction": "input",
            "source": {"kind": "system"},
            "controlActionId": action_id,
            "content": content,
            "text": body,
            "attachments": review["attachments"],
            "createdAt": created,
            "status": next_status
        }),
    );
    activity(state, &session["id"], &json!(next_id), &body);
    Ok(admitted)
}

pub fn edit(state: &mut Value, command: &Value, action_id: &str) -> Result<Vec<String>, String> {
    if command["type"] == "decide_review" {
        return decide(state, command, action_id);
    }
    if command["type"] == "withdraw_review" {
        let index = current_review(state, command)?;
        let review = state["humanReviews"][index].clone();
        state["humanReviews"][index]["status"] = json!("withdrawn");
        let admitted = reconcile(state);
        activity(
            state,
            &review["sessionId"],
            &review["taskId"],
            &format!(
                "撤回核对「{}」版本 {}",
                review["title"].as_str().unwrap_or(""),
                review["version"]
            ),
        );
        return Ok(admitted);
    }
    if command["type"] == "cancel_review_task" {
        let index = list(state, "tasks")
            .iter()
            .position(|task| task["id"] == command["taskId"] && task["status"] == "waiting_review")
            .ok_or("只能单独取消等待人工核对的任务。")?;
        let task = state["tasks"][index].clone();
        state["tasks"][index]["status"] = json!("cancelled");
        state["tasks"][index]["finishedAt"] = json!(crate::workflow::now());
        crate::workflow_state::sync_input(state, index);
        activity(
            state,
            &task["sessionId"],
            &task["id"],
            "用户取消等待人工核对的任务。",
        );
        return Ok(list(state, "tasks")
            .iter()
            .filter(|task| task["status"] == "queued")
            .filter_map(|task| task["id"].as_str().map(str::to_owned))
            .collect());
    }
    Err("人工核对命令不正确。".into())
}

pub fn tool(
    state: &mut Value,
    source: &str,
    name: &str,
    args: &Value,
    thread: &str,
    turn: &str,
    call: &str,
) -> Result<Value, Value> {
    if name == "get_review" {
        if !thread.is_empty() || !turn.is_empty() {
            crate::delivery::source_index(state, source, thread, turn)?;
        }
        let fields = args
            .as_object()
            .ok_or_else(|| invalid("请只提供 review_id 或本会话的 request_id。"))?;
        if fields.len() != 1
            || !["review_id", "request_id"]
                .iter()
                .any(|field| identifier(&args[*field], 128))
        {
            return Err(invalid("请只提供 review_id 或本会话的 request_id。"));
        }
        let review = list(state, "humanReviews")
            .iter()
            .find(|review| {
                if fields.contains_key("review_id") {
                    review["id"] == args["review_id"]
                } else {
                    review["sessionId"] == source && review["requestId"] == args["request_id"]
                }
            })
            .ok_or_else(|| error("TARGET_UNAVAILABLE", "找不到核对事项。"))?;
        return Ok(view(review));
    }
    if name != "request_review" {
        return Err(invalid("人工核对工具不正确。"));
    }
    let fields = args
        .as_object()
        .ok_or_else(|| invalid("核对提交必须是对象。"))?;
    if fields.keys().any(|key| {
        ![
            "request_id",
            "kind",
            "review_key",
            "title",
            "content",
            "attachments",
            "item_ids",
            "comment_ids",
        ]
        .contains(&key.as_str())
    }) || !identifier(&args["request_id"], 128)
        || !args["title"].as_str().is_some_and(|title| {
            !title.trim().is_empty() && title.encode_utf16().count() <= 80 && !title.contains('\0')
        })
        || !fields.contains_key("content")
    {
        return Err(invalid("核对请求编号、标题或 JSON content 不正确。"));
    }
    let kind = match fields.get("kind").filter(|v| !v.is_null()) {
        None => "review",
        Some(Value::String(k)) if matches!(k.as_str(), "review" | "question") => k.as_str(),
        Some(_) => return Err(invalid("kind 必须是 review 或 question。")),
    };
    let review_key = match fields.get("review_key").filter(|v| !v.is_null()) {
        None => Value::Null,
        Some(val) if identifier(val, 100) => val.clone(),
        Some(_) => return Err(invalid("review_key 格式不正确。")),
    };
    let mut files = crate::attachments::inputs(args).map_err(|e| invalid(&e))?;
    for field in ["item_ids", "comment_ids"] {
        if fields
            .get(field)
            .is_some_and(|items| !identifiers(items) || items.as_array().unwrap().len() > 50)
        {
            return Err(invalid(if field == "item_ids" {
                "核对工作项编号不正确或超过 50 项。"
            } else {
                "核对评论编号不正确或超过 50 项。"
            }));
        }
    }
    if call.trim().is_empty() {
        return Err(error(
            "PERMISSION_DENIED",
            "提交核对需要原生会话、轮次和调用标识。",
        ));
    }
    let index = crate::delivery::source_index(state, source, thread, turn)?;
    let mut input = args.clone();
    input["content"] = serde_json::from_str(&javascript_json(&args["content"], false))
        .map_err(|_| invalid("content 必须是 JSON 值。"))?;
    input["attachments"] = json!(files);
    input["kind"] = json!(kind);
    input["review_key"] = review_key.clone();

    let matches_call = |review: &Value| {
        let matches = |saved: &Value| {
            saved["nativeThreadId"] == thread && saved["turnId"] == turn && saved["callId"] == call
        };
        matches(review) || list(review, "replayCalls").iter().any(matches)
    };
    if list(state, "humanReviews").iter().any(|review| {
        review["sessionId"] == source
            && matches_call(review)
            && review["requestId"] != input["request_id"]
    }) {
        return Err(error(
            "REQUEST_CONFLICT",
            "同一次原生调用不能更换核对请求编号。",
        ));
    }
    if let Some(saved) = list(state, "humanReviews").iter().position(|review| {
        review["sessionId"] == source && review["requestId"] == input["request_id"]
    }) {
        let review = &mut state["humanReviews"][saved];
        if review["request"] != input {
            return Err(error("REQUEST_CONFLICT", "请求编号已经用于不同核对提交。"));
        }
        if !matches_call(review) {
            if !review["replayCalls"].is_array() {
                review["replayCalls"] = json!([]);
            }
            review["replayCalls"]
                .as_array_mut()
                .unwrap()
                .push(json!({"nativeThreadId":thread,"turnId":turn,"callId":call}));
        }
        return Ok(receipt(review));
    }
    crate::delivery::require_active(state, index, source, turn)?;
    let task = state["tasks"][index].clone();
    let materials = crate::items::capture_materials(
        state,
        list(&input, "item_ids"),
        list(&input, "comment_ids"),
    )
    .map_err(|e| invalid(&e))?;
    for material in materials.iter().filter(|m| m["kind"] == "document") {
        let item = list(&state["management"], "items")
            .iter()
            .find(|item| item["id"] == material["id"])
            .ok_or_else(|| invalid("核对材料中的文档已不存在。"))?;
        files.push(json!({"path":item["path"]}));
    }
    let attachments = crate::attachments::prepare(state, &files)
        .map_err(|e| invalid(&format!("附件准备失败：{e}")))?;
    let sources = files
        .iter()
        .zip(&attachments)
        .filter(|(file, _)| file["path"].is_string())
        .map(|(file, saved)| {
            json!({"path":file["path"],"sha256":saved["sha256"],"size":saved["size"]})
        })
        .collect::<Vec<_>>();
    let mut bundle_value = json!({
        "kind": kind,
        "reviewKey": review_key,
        "title": input["title"],
        "content": input["content"],
        "attachments": attachments,
        "sourceFiles": sources
    });
    if !materials.is_empty() {
        bundle_value["itemMaterials"] = json!(materials);
    }
    let bundle = javascript_json(&bundle_value, false);
    let version = if let Some(key_str) = review_key.as_str() {
        list(state, "humanReviews")
            .iter()
            .filter(|review| review["sessionId"] == source && review["reviewKey"] == key_str)
            .filter_map(|review| review["version"].as_u64())
            .max()
            .unwrap_or(0)
            + 1
    } else {
        1
    };
    let mut review = json!({
        "id": id()?,
        "projectId": state["project"]["id"],
        "kind": kind,
        "reviewKey": review_key,
        "version": version,
        "requestId": input["request_id"],
        "request": input,
        "sessionId": source,
        "taskId": task["id"],
        "nativeThreadId": thread,
        "turnId": turn,
        "callId": call,
        "title": input["title"],
        "content": input["content"],
        "attachments": attachments,
        "sourceFiles": sources,
        "bundleHash": hash(&bundle),
        "bundle": bundle,
        "status": "pending",
        "createdAt": crate::workflow::now(),
        "decision": null,
        "supersededBy": null
    });
    if !materials.is_empty() {
        review["itemMaterials"] = json!(materials);
    }
    crate::attachments::validate_review(state, &review, "本事项").map_err(|e| invalid(&e))?;
    if !state["humanReviews"].is_array() {
        state["humanReviews"] = json!([]);
    }
    if let Some(key_str) = review["reviewKey"].as_str() {
        for previous in state["humanReviews"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .filter(|previous| {
                previous["sessionId"] == source
                    && previous["reviewKey"] == key_str
                    && previous["status"] == "pending"
                    && previous["supersededBy"].is_null()
            })
        {
            previous["supersededBy"] = review["id"].clone();
            previous["status"] = json!("superseded");
        }
    }
    state["humanReviews"]
        .as_array_mut()
        .unwrap()
        .push(review.clone());
    reconcile(state);
    conversation(
        state,
        json!({
            "id": format!("review:{}", review["id"].as_str().unwrap()),
            "sessionId": source,
            "taskId": task["id"],
            "nativeThreadId": thread,
            "turnId": turn,
            "itemId": null,
            "direction": "event",
            "source": {
                "kind": "session",
                "sessionId": source,
                "name": task["sessionSnapshot"]["name"]
            },
            "content": {"type": "reviewSubmitted", "review": view(&review)},
            "text": if kind == "question" {
                format!("向用户提问「{}」，等待回答。", args["title"].as_str().unwrap())
            } else {
                format!("提交人工核对「{}」版本 {}，等待用户决定。", args["title"].as_str().unwrap(), version)
            },
            "attachments": review["attachments"],
            "createdAt": review["createdAt"],
            "status": "completed"
        }),
    );
    Ok(receipt(&review))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> Value {
        json!({
            "project": {"id": "project", "root": "G:\\code\\mixcat", "mode": "codex"},
            "sessions": [
                {
                    "id": "owner",
                    "kind": "chat",
                    "primaryIssueId": null,
                    "name": "Owner",
                    "instructions": "",
                    "revision": 1,
                    "status": "running",
                    "threads": {"codex": "thread"},
                    "tools": ["request_review", "get_review"],
                    "skills": [],
                    "plugins": [],
                    "model": null,
                    "reasoningEffort": null,
                    "createdAt": "2026-12-31T00:00:00.000Z",
                    "updatedAt": "2026-12-31T00:00:00.000Z"
                },
                {
                    "id": "worker",
                    "kind": "chat",
                    "primaryIssueId": null,
                    "name": "Worker",
                    "instructions": "",
                    "revision": 1,
                    "status": "idle",
                    "threads": {},
                    "tools": [],
                    "skills": [],
                    "plugins": [],
                    "model": null,
                    "reasoningEffort": null,
                    "createdAt": "2026-12-31T00:00:00.000Z",
                    "updatedAt": "2026-12-31T00:00:00.000Z"
                }
            ],
            "tasks": [
                {
                    "id": "source",
                    "sessionId": "owner",
                    "nativeThreadId": "thread",
                    "turnId": "turn",
                    "status": "running",
                    "runId": "run",
                    "mode": "codex",
                    "sessionSnapshot": {
                        "id": "owner",
                        "name": "Owner",
                        "revision": 1,
                        "tools": ["request_review", "get_review"]
                    },
                    "blockedByReviewIds": []
                }
            ],
            "humanReviews": [],
            "conversation": [],
            "activities": []
        })
    }

    #[test]
    fn session_submits_question_and_review_key_supersedes_prior_pending_version() {
        let mut state = project();
        assert_eq!(
            tool(
                &mut state,
                "owner",
                "request_review",
                &json!({"request_id":"legacy","checkpoint_id":"cp","title":"Old","content":{}}),
                "thread",
                "turn",
                "call-legacy"
            )
            .unwrap_err()["code"],
            -32602
        );

        let q = tool(
            &mut state,
            "owner",
            "request_review",
            &json!({
                "request_id": "question-1",
                "kind": "question",
                "title": "What should ship?",
                "content": {"raw": "  exact\n", "options": [false, null, 0, ""]}
            }),
            "thread",
            "turn",
            "call-1",
        )
        .unwrap();
        assert_eq!(q["accepted"], true);
        assert_eq!(q["kind"], "question");
        assert_eq!(state["humanReviews"][0]["nativeThreadId"], "thread");
        assert!(state["humanReviews"][0].get("nodeId").is_none());
        assert!(state["humanReviews"][0].get("checkpointId").is_none());

        let v1 = tool(
            &mut state,
            "owner",
            "request_review",
            &json!({
                "request_id": "plan-1",
                "kind": "review",
                "review_key": "design-doc",
                "title": "Design",
                "content": {"v": 1}
            }),
            "thread",
            "turn",
            "call-2",
        )
        .unwrap();
        assert_eq!(v1["version"], 1);

        let v2 = tool(
            &mut state,
            "owner",
            "request_review",
            &json!({
                "request_id": "plan-2",
                "kind": "review",
                "review_key": "design-doc",
                "title": "Design",
                "content": {"v": 2}
            }),
            "thread",
            "turn",
            "call-3",
        )
        .unwrap();
        assert_eq!(v2["version"], 2);
        assert_eq!(state["humanReviews"][1]["status"], "superseded");
        assert_eq!(state["humanReviews"][1]["supersededBy"], v2["review_id"]);
        assert_eq!(state["humanReviews"][2]["status"], "pending");
    }

    #[test]
    fn replayed_submission_and_lookup_keep_one_receipt_after_the_source_finishes() {
        let mut state = project();
        let input = json!({"request_id":"ask-1","kind":"question","title":"Choose","content":[false,null,0,""]});
        let first = tool(
            &mut state,
            "owner",
            "request_review",
            &input,
            "thread",
            "turn",
            "call-1",
        )
        .unwrap();
        state["tasks"][0]["status"] = json!("completed");
        state["tasks"][0]["previousTurnIds"] = json!(["turn"]);
        state["tasks"][0]["turnId"] = json!("later-turn");
        let replay = tool(
            &mut state,
            "owner",
            "request_review",
            &input,
            "thread",
            "turn",
            "call-2",
        )
        .unwrap();
        assert_eq!(first, replay);
        assert_eq!(state["humanReviews"].as_array().unwrap().len(), 1);
        let fetched = tool(
            &mut state,
            "owner",
            "get_review",
            &json!({"request_id":"ask-1"}),
            "thread",
            "turn",
            "",
        )
        .unwrap();
        assert_eq!(fetched["id"], first["review_id"]);
        for private in ["bundle", "request", "replayCalls"] {
            assert!(fetched.get(private).is_none());
        }
    }

    #[test]
    fn answering_a_question_and_withdrawing_a_review_gate_session_tasks_predictably() {
        let mut state = project();
        state["tasks"].as_array_mut().unwrap().push(json!({
            "id": "following",
            "sessionId": "owner",
            "status": "queued",
            "turnId": null,
            "blockedByReviewIds": []
        }));
        state["conversation"].as_array_mut().unwrap().push(json!({
            "id": "input:following",
            "seq": 1,
            "sessionId": "owner",
            "taskId": "following",
            "direction": "input",
            "source": {"kind": "user"},
            "text": "等待核对的用户消息",
            "createdAt": "2026-12-31T00:00:00.000Z",
            "status": "waiting_review"
        }));
        tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"format","kind":"question","title":"Format","content":{"question":"What format?"}}),
            "thread",
            "turn",
            "ask-call",
        )
        .unwrap();
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        let review = state["humanReviews"][0].clone();
        let mut decision = json!({
            "type": "decide_review",
            "reviewId": review["id"],
            "version": review["version"],
            "bundleHash": review["bundleHash"],
            "decision": "approved",
            "comment": ""
        });
        assert!(edit(&mut state, &decision, "blank-answer")
            .unwrap_err()
            .contains("回答"));
        decision["comment"] = json!("  executable\njust arithmetic  ");
        state["tasks"][0]["status"] = json!("completed");
        state["sessions"][0]["status"] = json!("paused");
        let admitted = edit(&mut state, &decision, "answer-1").unwrap();
        let saved = state["humanReviews"][0]["decision"].clone();
        assert_eq!(saved["comment"], "  executable\njust arithmetic  ");
        let next = &state["tasks"][2];
        assert_eq!(next["id"], saved["continuationTaskId"]);
        assert_eq!(next["nativeThreadId"], "thread");
        assert_eq!(next["status"], "queued");
        assert_eq!(state["tasks"][1]["status"], "queued");
        assert!(admitted.contains(&"following".to_string()));
        assert!(admitted.contains(&saved["continuationTaskId"].as_str().unwrap().to_string()));
    }

    #[test]
    fn withdrawing_a_review_keeps_its_waiting_task_blocked_until_explicit_cancellation() {
        let mut state = project();
        state["tasks"].as_array_mut().unwrap().push(json!({
            "id": "following",
            "sessionId": "owner",
            "status": "queued",
            "turnId": null,
            "blockedByReviewIds": []
        }));
        state["conversation"].as_array_mut().unwrap().push(json!({
            "id": "input:following",
            "seq": 1,
            "sessionId": "owner",
            "taskId": "following",
            "direction": "input",
            "source": {"kind": "user"},
            "text": "等待核对的用户消息",
            "createdAt": "2026-12-31T00:00:00.000Z",
            "status": "waiting_review"
        }));
        tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"ask","kind":"question","title":"Continue?","content":false}),
            "thread",
            "turn",
            "ask",
        )
        .unwrap();
        let review = state["humanReviews"][0].clone();
        let command = json!({
            "type": "withdraw_review",
            "reviewId": review["id"],
            "version": review["version"],
            "bundleHash": review["bundleHash"]
        });
        edit(&mut state, &command, "").unwrap();
        assert_eq!(state["humanReviews"][0]["status"], "withdrawn");
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        edit(
            &mut state,
            &json!({"type":"cancel_review_task","taskId":"following"}),
            "",
        )
        .unwrap();
        assert_eq!(state["tasks"][1]["status"], "cancelled");
        let input_entry = state["conversation"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == "input:following")
            .unwrap();
        assert_eq!(input_entry["status"], "cancelled");
        assert_eq!(input_entry["completedAt"], state["tasks"][1]["finishedAt"]);
        assert!(input_entry["completedAt"].as_str().is_some_and(|s| !s.is_empty()));
    }

    #[test]
    fn withdraw_review_and_cancel_review_task_transition_session_and_project_out_of_blocked() {
        // Case 1: Standalone withdraw_review with no waiting_review tasks recovers session & project to "completed".
        let mut state = project();
        tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"solo-rev","kind":"review","title":"Design check","content":{"ok":true}}),
            "thread",
            "turn",
            "call-solo",
        )
        .unwrap();
        state["tasks"][0]["status"] = json!("completed");
        crate::workflow_state::update_status(&mut state);
        assert_eq!(state["sessions"][0]["status"], "blocked");
        assert_eq!(state["project"]["status"], "blocked");

        let solo = state["humanReviews"][0].clone();
        edit(
            &mut state,
            &json!({
                "type": "withdraw_review",
                "reviewId": solo["id"],
                "version": solo["version"],
                "bundleHash": solo["bundleHash"]
            }),
            "withdraw-solo",
        )
        .unwrap();
        crate::workflow_state::update_status(&mut state);
        assert_eq!(state["sessions"][0]["status"], "completed");
        assert_eq!(state["project"]["status"], "completed");

        // Case 2: With a gated waiting_review task, withdraw_review stays blocked until cancel_review_task,
        // and cancel_review_task transitions both session and project out of "blocked".
        let mut gated = project();
        gated["tasks"].as_array_mut().unwrap().push(json!({
            "id": "following",
            "sessionId": "owner",
            "status": "queued",
            "turnId": null,
            "blockedByReviewIds": []
        }));
        tool(
            &mut gated,
            "owner",
            "request_review",
            &json!({"request_id":"gated-rev","kind":"question","title":"Proceed?","content":"yes/no"}),
            "thread",
            "turn",
            "call-gated",
        )
        .unwrap();
        gated["tasks"][0]["status"] = json!("completed");
        crate::workflow_state::update_status(&mut gated);
        assert_eq!(gated["sessions"][0]["status"], "blocked");
        assert_eq!(gated["project"]["status"], "blocked");

        let rev = gated["humanReviews"][0].clone();
        edit(
            &mut gated,
            &json!({
                "type": "withdraw_review",
                "reviewId": rev["id"],
                "version": rev["version"],
                "bundleHash": rev["bundleHash"]
            }),
            "withdraw-gated",
        )
        .unwrap();
        crate::workflow_state::update_status(&mut gated);
        assert_eq!(
            gated["sessions"][0]["status"], "blocked",
            "session must stay blocked while waiting_review task remains"
        );
        assert_eq!(gated["project"]["status"], "blocked");

        edit(
            &mut gated,
            &json!({"type":"cancel_review_task","taskId":"following"}),
            "cancel-gated",
        )
        .unwrap();
        crate::workflow_state::update_status(&mut gated);
        assert_eq!(gated["sessions"][0]["status"], "idle");
        assert_eq!(gated["project"]["status"], "completed");

        // Case 3: Enqueueing a new message onto a failed/blocked session transitions session status to "queued".
        gated["project"]["id"] = json!("proj-1");
        gated["project"]["mode"] = json!("codex");
        gated["sessions"][0]["tools"] = json!(crate::state::SESSION_TOOLS);
        gated["sessions"][0]["skills"] = json!([]);
        gated["sessions"][0]["plugins"] = json!([]);
        gated["tasks"][1]["status"] = json!("failed");
        crate::workflow_state::update_status(&mut gated);
        assert_eq!(gated["sessions"][0]["status"], "blocked");

        crate::workflow_state::enqueue(
            &mut gated,
            &json!({
                "type": "send_message",
                "projectId": "proj-1",
                "sessionId": "owner",
                "mode": "codex",
                "input": [{"type": "text", "text": "修复后继续"}]
            }),
        )
        .unwrap();
        assert_eq!(gated["sessions"][0]["status"], "queued");
        assert_eq!(gated["project"]["status"], "running");
    }

    #[test]
    fn review_materials_freeze_issue_and_file_and_detect_a_later_source_edit() {
        let mut state = project();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join(".runtime/verification")
            .join(crate::registration::id().unwrap());
        crate::paths::check_root(&root).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        state["project"]["root"] = json!(root);
        state["management"] = json!({
            "revision": 2,
            "items": [{
                "kind": "issue",
                "id": "issue",
                "number": 1,
                "title": "Bug",
                "revision": 2,
                "issueType": "bug",
                "body": "Reported",
                "acceptance": "Fix",
                "comments": []
            }],
            "events": [],
            "receipts": []
        });
        std::fs::write(root.join("example.txt"), "submitted").unwrap();
        let args = json!({
            "request_id": "ask",
            "kind": "review",
            "review_key": "bug-fix",
            "title": "Review",
            "content": "proposal",
            "attachments": [{"path": "example.txt"}],
            "item_ids": ["issue"]
        });
        tool(&mut state, "owner", "request_review", &args, "thread", "turn", "ask").unwrap();
        let review = &state["humanReviews"][0];
        let command = json!({
            "type": "decide_review",
            "reviewId": review["id"],
            "version": review["version"],
            "bundleHash": review["bundleHash"],
            "decision": "approved",
            "comment": "answer"
        });
        std::fs::write(root.join("example.txt"), "later").unwrap();
        let reason = edit(&mut state, &command, "changed").unwrap_err();
        assert!(reason.contains("submitted") && reason.contains("later"), "{reason}");
        std::fs::write(root.join("example.txt"), "submitted").unwrap();
        state["management"]["items"][0]["body"] = json!("Different");
        assert!(edit(&mut state, &command, "changed-issue").is_err());
        state["management"]["items"][0]["body"] = json!("Reported");
        edit(&mut state, &command, "confirmed").unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
