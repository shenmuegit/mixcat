use super::*;
use crate::workflow::now;

pub fn is_user_message(state: &Value, task: &Value) -> bool {
    !list(task, "nativeInput").is_empty()
        && list(state, "conversation").iter().any(|entry| {
            entry["id"] == format!("input:{}", task["id"].as_str().unwrap_or_default())
                && entry["source"]["kind"] == "user"
        })
}

fn logical_work_context(task: &Value) -> Option<(&Value, &[Value])> {
    let ctx = task.get("workContext").filter(|v| !v.is_null())?;
    let primary = ctx.get("primaryIssueId").unwrap_or(&Value::Null);
    let refs = list(ctx, "references");
    if primary.is_null() && refs.is_empty() {
        None
    } else {
        Some((primary, refs))
    }
}

pub fn steering_target<'a>(state: &'a Value, task: &Value) -> Option<&'a Value> {
    let session_id = task["sessionId"].as_str()?;
    let mode = state["project"]["mode"].as_str()?;
    if !crate::agent_protocol::AgentId::is_native_mode(mode)
        || task["status"] != "queued"
        || !task["steering"].is_null()
        || !task["turnId"].is_null()
        || !task["retryOfTaskId"].is_null()
        || !list(task, "blockedByReviewIds").is_empty()
        || crate::reviews::session_has_pending_review(state, session_id)
        || list(state, "tasks")
            .iter()
            .any(|t| t["sessionId"] == session_id && t["status"] == "needs_reconciliation")
    {
        return None;
    }
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id && s["status"] == "running")?;
    list(state, "tasks").iter().find(|other| {
        other["sessionId"] == session_id
            && other["status"] == "running"
            && other["turnId"].as_str().is_some_and(|s| !s.is_empty())
            && other["nativeThreadId"].is_string()
            && other["nativeThreadId"] == session["threads"][mode]
            && other["pauseRequested"] != true
            && other["stopRequested"] != true
            && logical_work_context(other) == logical_work_context(task)
    })
}

pub fn reserve(state: &mut Value, command: &Value) -> Result<Option<Value>, String> {
    let index = list(state, "tasks")
        .iter()
        .position(|task| {
            task["id"] == command["taskId"]
                && task["sessionId"] == command["sessionId"]
                && is_user_message(state, task)
        })
        .ok_or("找不到此会话的排队消息。")?;
    let task = &state["tasks"][index];
    if !task["steering"].is_null() {
        return Ok(None);
    }
    let active = steering_target(state, task)
        .filter(|t| t["id"] == command["activeTaskId"] && t["turnId"] == command["expectedTurnId"])
        .ok_or("当前轮次已变化或此消息暂不能引导。")?;
    let mut params = json!({
        "threadId": active["nativeThreadId"],
        "expectedTurnId": active["turnId"],
        "clientUserMessageId": task["id"],
        "input": task["nativeInput"]
    });
    for part in params["input"].as_array_mut().unwrap() {
        part.as_object_mut()
            .ok_or("消息格式无效。")?
            .remove("mixcatAttachment");
    }
    let task = &mut state["tasks"][index];
    task["steering"] = json!("sending");
    task["status"] = json!("needs_reconciliation");
    task["nativeThreadId"] = params["threadId"].clone();
    task["turnId"] = params["expectedTurnId"].clone();
    task["error"] = Value::Null;
    update_entry(state, index, "steering");
    Ok(Some(params))
}

fn update_entry(state: &mut Value, index: usize, status: &str) {
    sync_input(state, index);
    let id = input_entry_id(&state["tasks"][index]);
    if let Some(record) = state["conversation"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|e| e["id"] == id)
    {
        record["status"] = json!(status);
    }
}

pub fn finish_steering(
    state: &mut Value,
    params: &Value,
    result: Result<Value, crate::agent_protocol::AgentError>,
    stopped: bool,
) -> Result<bool, String> {
    let index = task_index(
        state,
        params["clientUserMessageId"]
            .as_str()
            .ok_or("消息缺少编号。")?,
    )?;
    let task = &mut state["tasks"][index];
    if task["steering"] != "sending"
        || task["nativeThreadId"] != params["threadId"]
        || task["turnId"] != params["expectedTurnId"]
    {
        return Ok(false);
    }
    let status = match result {
        Ok(reply) if reply["turnId"] == task["turnId"] => {
            task["steering"] = json!("accepted");
            task["status"] = json!("completed");
            task["finishedAt"] = json!(now());
            task["error"] = Value::Null;
            "steered"
        }
        Err(error) if error.outcome == Some("not-sent") || error.code.is_some() => {
            task.as_object_mut().unwrap().remove("steering");
            task["nativeThreadId"] = Value::Null;
            task["turnId"] = Value::Null;
            let status = if stopped { "cancelled" } else { "queued" };
            task["status"] = json!(status);
            task["finishedAt"] = if stopped { json!(now()) } else { Value::Null };
            task["error"] = json!(if stopped {
                "会话已停止，未送达的消息已取消。"
            } else {
                "引导未送达，消息仍在排队。"
            });
            status
        }
        _ => {
            task["steering"] = json!("unknown");
            task["error"] = json!("引导结果尚未确认，请核对原生记录。");
            "needs_reconciliation"
        }
    };
    update_entry(state, index, status);
    update_status(state);
    Ok(true)
}

pub fn retry_source<'a>(state: &'a Value, command: &Value) -> Result<&'a Value, String> {
    if command["confirmed"] != true {
        return Err("重试前需要明确确认已核对已有操作。".into());
    }
    let source = list(state, "tasks")
        .iter()
        .find(|t| {
            t["id"] == command["taskId"]
                && matches!(
                    t["status"].as_str(),
                    Some("failed" | "needs_reconciliation")
                )
        })
        .ok_or("只能重试失败或待核对的任务。")?;
    if source["steering"] == "sending" {
        return Err("引导仍在发送，请等待原生回执。".into());
    }
    if !list(state, "sessions")
        .iter()
        .any(|s| s["id"] == source["sessionId"])
    {
        return Err("该任务所属会话已删除，只能查看历史。".into());
    }
    if list(state, "tasks")
        .iter()
        .any(|t| t["sessionId"] == source["sessionId"] && t["status"] == "running")
    {
        return Err("会话已有正在运行的任务。".into());
    }
    Ok(source)
}

pub fn retry(state: &mut Value, command: &Value, action: &str) -> Result<String, String> {
    let original = retry_source(state, command)?.clone();
    let timestamp = now();
    for t in state["tasks"].as_array_mut().unwrap().iter_mut() {
        if t["id"] == original["id"] {
            t["status"] = json!("failed");
            t["error"] = json!("用户确认后结束本次失败尝试，后续尝试保留为独立记录。");
            t["finishedAt"] = json!(timestamp);
        }
    }
    for session in state["sessions"].as_array_mut().unwrap().iter_mut() {
        if session["id"] == original["sessionId"] && session["status"] == "blocked" {
            session["status"] = json!("idle");
        }
    }
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == original["sessionId"])
        .cloned()
        .unwrap();
    let snapshot = crate::session_model::session_snapshot(state, &session);
    let next = id()?;
    let attempt = original["attempt"]
        .as_u64()
        .unwrap_or(1)
        .checked_add(1)
        .ok_or("尝试次数无效。")?;
    let session_id = original["sessionId"].as_str().unwrap_or("");
    let mut blocked_by = list(&original, "blockedByReviewIds").to_vec();
    for pending_id in crate::reviews::pending_review_ids_for_session(state, session_id) {
        if !blocked_by.contains(&pending_id) {
            blocked_by.push(pending_id);
        }
    }
    let mut task = json!({
        "id": next,
        "sessionId": original["sessionId"],
        "instruction": original["instruction"],
        "input": original["input"],
        "turnId": null,
        "nativeThreadId": null,
        "attempt": attempt,
        "result": null,
        "error": null,
        "createdAt": timestamp,
        "finishedAt": null,
        "runId": original["runId"],
        "sessionSnapshot": snapshot,
        "mode": state["project"]["mode"],
        "retryOfTaskId": original["id"],
        "blockedByReviewIds": blocked_by
    });
    for field in ["workContext", "nativeInput"] {
        if let Some(value) = original.get(field) {
            task[field] = value.clone();
        }
    }
    task["status"] = json!(if crate::reviews::task_review_ready(state, &task) {
        "queued"
    } else {
        "waiting_review"
    });
    state["tasks"].as_array_mut().unwrap().push(task.clone());
    validate_task(state, &next)?;
    crate::session_queries::ensure_input(state, &task)?;
    let seq = list(state, "conversation")
        .iter()
        .filter_map(|v| v["seq"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    state["conversation"].as_array_mut().unwrap().push(json!({
        "id": format!("retry:{next}"),
        "seq": seq,
        "sessionId": task["sessionId"],
        "taskId": next,
        "nativeThreadId": null,
        "turnId": null,
        "itemId": null,
        "direction": "event",
        "source": {"kind": "system"},
        "controlActionId": action,
        "text": RETRY_INSTRUCTION,
        "content": {"type": "taskRetry", "retryOfTaskId": original["id"], "text": RETRY_INSTRUCTION},
        "createdAt": timestamp
    }));
    activity(
        state,
        original["sessionId"].clone(),
        json!(next),
        "control",
        "用户确认重试，已创建独立执行尝试。",
    );
    update_status(state);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steering_target_matches_logical_work_context_across_mid_turn_issue_revision_edits() {
        let state = json!({
            "project": {"id": "p1", "mode": "codex"},
            "sessions": [{
                "id": "issue-session-1",
                "kind": "issue",
                "primaryIssueId": "issue-1",
                "status": "running",
                "threads": {"codex": "thread-1"}
            }],
            "tasks": [
                {
                    "id": "running-task",
                    "sessionId": "issue-session-1",
                    "status": "running",
                    "nativeThreadId": "thread-1",
                    "turnId": "turn-1",
                    "pauseRequested": false,
                    "stopRequested": false,
                    "workContext": {
                        "primaryIssueId": "issue-1",
                        "references": [{"projectId": "p1", "kind": "document", "id": "doc-1"}],
                        "observed": [
                            {"projectId": "p1", "kind": "issue", "id": "issue-1", "title": "旧标题", "revision": 1},
                            {"projectId": "p1", "kind": "document", "id": "doc-1", "title": "规格", "revision": 1, "hash": "h1"}
                        ]
                    }
                },
                {
                    "id": "queued-followup",
                    "sessionId": "issue-session-1",
                    "status": "queued",
                    "steering": null,
                    "turnId": null,
                    "retryOfTaskId": null,
                    "blockedByReviewIds": [],
                    "workContext": {
                        "primaryIssueId": "issue-1",
                        "references": [{"projectId": "p1", "kind": "document", "id": "doc-1"}],
                        "observed": [
                            {"projectId": "p1", "kind": "issue", "id": "issue-1", "title": "Agent 更新后的标题", "revision": 2},
                            {"projectId": "p1", "kind": "document", "id": "doc-1", "title": "规格 v2", "revision": 2, "hash": "h2"}
                        ]
                    }
                },
                {
                    "id": "different-refs",
                    "sessionId": "issue-session-1",
                    "status": "queued",
                    "steering": null,
                    "turnId": null,
                    "retryOfTaskId": null,
                    "blockedByReviewIds": [],
                    "workContext": {
                        "primaryIssueId": "issue-1",
                        "references": [{"projectId": "p1", "kind": "document", "id": "doc-2"}],
                        "observed": []
                    }
                }
            ],
            "humanReviews": []
        });

        let matched = steering_target(&state, &state["tasks"][1]);
        assert_eq!(
            matched.and_then(|t| t["id"].as_str()),
            Some("running-task"),
            "Mid-turn observed revision/title edits must not break user steering"
        );
        assert!(
            steering_target(&state, &state["tasks"][2]).is_none(),
            "Tasks with different logical references must not steer the active turn"
        );
    }
}
