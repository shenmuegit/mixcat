use super::*;
use crate::workflow::now;

pub fn is_user_message(state: &Value, task: &Value) -> bool {
    !list(task, "nativeInput").is_empty()
        && task["incomingMessageId"].is_null()
        && !list(state, "handoffs")
            .iter()
            .any(|entry| entry["id"] == task["id"])
        && list(state, "conversation").iter().any(|entry| {
            entry["id"] == format!("input:{}", task["id"].as_str().unwrap_or_default())
                && entry["source"]["kind"] == "user"
        })
}

pub fn steering_target<'a>(state: &'a Value, task: &Value) -> Option<&'a Value> {
    let node_id = task["nodeId"].as_str()?;
    let mode = state["project"]["mode"].as_str()?;
    let context = &task["workContext"];
    if !crate::agent_protocol::AgentId::is_native_mode(mode)
        || state["stopRequested"] == true
        || task["status"] != "queued"
        || !task["steering"].is_null()
        || !task["turnId"].is_null()
        || !task["retryOfTaskId"].is_null()
        || !list(task, "reviewDependencies").is_empty()
        || context["primary_issue_id"].is_string()
        || context["primary_todo_id"].is_string()
        || !list(context, "references").is_empty()
        || !list(context, "observed").is_empty()
        || !dependencies(state, node_id).is_empty()
        || list(state, "tasks")
            .iter()
            .any(|t| t["nodeId"] == node_id && t["status"] == "needs_reconciliation")
    {
        return None;
    }
    let node = list(state, "nodes")
        .iter()
        .find(|n| n["id"] == node_id && n["status"] == "running")?;
    list(state, "tasks").iter().find(|other| {
        other["nodeId"] == node_id
            && other["status"] == "running"
            && other["turnId"].as_str().is_some_and(|s| !s.is_empty())
            && other["threadId"].is_string()
            && other["threadId"] == node["threads"][mode]
            && other["pauseRequested"] != true
            && other["stopRequested"] != true
    })
}

pub fn reserve(state: &mut Value, command: &Value) -> Result<Option<Value>, String> {
    let index = list(state, "tasks")
        .iter()
        .position(|task| {
            task["id"] == command["taskId"]
                && task["nodeId"] == command["nodeId"]
                && is_user_message(state, task)
        })
        .ok_or("找不到此节点的排队消息。")?;
    let task = &state["tasks"][index];
    if !task["steering"].is_null() {
        return Ok(None);
    }
    let active = steering_target(state, task)
        .filter(|t| t["id"] == command["activeTaskId"] && t["turnId"] == command["expectedTurnId"])
        .ok_or("当前轮次已变化或此消息暂不能引导。")?;
    let mut params = json!({"threadId":active["threadId"],"expectedTurnId":active["turnId"],"clientUserMessageId":task["id"],"input":task["nativeInput"]});
    for part in params["input"].as_array_mut().unwrap() {
        part.as_object_mut()
            .ok_or("消息格式无效。")?
            .remove("mixcatAttachment");
    }
    let task = &mut state["tasks"][index];
    task["steering"] = json!("sending");
    task["status"] = json!("needs_reconciliation");
    task["threadId"] = params["threadId"].clone();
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
        || task["threadId"] != params["threadId"]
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
            task["threadId"] = Value::Null;
            task["turnId"] = Value::Null;
            let status = if stopped { "cancelled" } else { "queued" };
            task["status"] = json!(status);
            task["finishedAt"] = if stopped { json!(now()) } else { Value::Null };
            task["error"] = json!(if stopped {
                "本轮已停止，未送达的消息已取消。"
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
    if !list(state, "nodes")
        .iter()
        .any(|n| n["id"] == source["nodeId"])
    {
        return Err("该任务所属节点已删除，只能查看历史。".into());
    }
    if list(state, "tasks")
        .iter()
        .any(|t| t["nodeId"] == source["nodeId"] && t["status"] == "running")
    {
        return Err("节点已有正在运行的任务。".into());
    }
    Ok(source)
}

pub fn retry(state: &mut Value, command: &Value, action: &str) -> Result<String, String> {
    let original = retry_source(state, command)?.clone();
    let timestamp = now();
    let mut abandoned = vec![];
    for h in state["handoffs"].as_array_mut().unwrap().iter_mut() {
        if h["sourceTaskId"] == original["id"] && h["status"] != "delivered" {
            h["status"] = json!("cancelled");
            abandoned.push(h["id"].clone());
        }
    }
    for t in state["tasks"].as_array_mut().unwrap().iter_mut() {
        if abandoned.contains(&t["id"]) {
            t["status"] = json!("cancelled");
            t["error"] = json!("来源已明确重试，旧交接已取消。");
            t["finishedAt"] = json!(timestamp);
        }
        if t["id"] == original["id"] {
            t["status"] = json!("failed");
            t["error"] = json!("用户确认后结束本次失败尝试，后续尝试保留为独立记录。");
            t["finishedAt"] = json!(timestamp);
        }
    }
    let node = state["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == original["nodeId"])
        .unwrap();
    if node["status"] == "blocked" {
        node["status"] = json!("idle");
    }
    let mut snapshot = node.clone();
    snapshot.as_object_mut().unwrap().remove("threads");
    snapshot.as_object_mut().unwrap().remove("status");
    let next = id()?;
    let attempt = original["attempt"]
        .as_u64()
        .unwrap_or(1)
        .checked_add(1)
        .ok_or("尝试次数无效。")?;
    let mut task = json!({"id":next,"nodeId":original["nodeId"],"instruction":original["instruction"],"input":original["input"],
        "turnId":null,"threadId":null,"attempt":attempt,"result":null,"error":null,"createdAt":timestamp,"finishedAt":null,
        "runId":original["runId"],"nodeSnapshot":snapshot,"terminal":null,"mode":state["project"]["mode"],"retryOfTaskId":original["id"],
        "reviewDependencies":list(&original,"reviewDependencies")});
    for field in ["incomingMessageId", "workContext", "nativeInput"] {
        if let Some(value) = original.get(field) {
            task[field] = value.clone();
        }
    }
    task["status"] = json!(if review_ready(state, &task_dependencies(state, &task)) {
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
    state["conversation"].as_array_mut().unwrap().push(json!({"id":format!("retry:{next}"),"seq":seq,"nodeId":task["nodeId"],"taskId":next,
        "threadId":null,"turnId":null,"itemId":null,"direction":"event","source":{"kind":"system"},"controlActionId":action,
        "text":RETRY_INSTRUCTION,"content":{"type":"taskRetry","retryOfTaskId":original["id"],"text":RETRY_INSTRUCTION},"createdAt":timestamp}));
    activity(
        state,
        original["nodeId"].clone(),
        json!(next),
        "control",
        "用户确认重试，已创建独立接收尝试。",
    );
    state["stopRequested"] = json!(false);
    update_status(state);
    Ok(next)
}

// An accepted message names its first recipient. Only a verified chain of retry
// attempts may reuse it, never a task on another node or with another message.
pub(super) fn recipient<'a>(state: &'a Value, mut task: &'a Value) -> Option<&'a str> {
    let tasks = list(state, "tasks");
    for _ in 0..tasks.len() {
        if task["retryOfTaskId"].is_null() {
            return task["id"].as_str();
        }
        task = tasks.iter().find(|source| {
            source["id"] == task["retryOfTaskId"]
                && source["nodeId"] == task["nodeId"]
                && source["incomingMessageId"] == task["incomingMessageId"]
                && source["runId"] == task["runId"]
        })?;
    }
    None
}
