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

pub fn validate_node(state: &Value, node_id: &str) -> Result<(), String> {
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == node_id)
        .ok_or("请选择已有的会话节点。")?;
    validate_definition(state, node)
}

fn validate_definition(state: &Value, node: &Value) -> Result<(), String> {
    if !node["tools"].is_null()
        && !node["tools"].as_array().is_some_and(|tools| {
            tools.iter().all(|tool| {
                tool.as_str().is_some_and(|tool| {
                    [
                        "get_project_context",
                        "complete_task",
                        "get_delivery",
                        "read_history",
                        "send_message",
                        "handoff",
                        "update_workflow",
                        "request_review",
                        "get_review",
                        "search_project_items",
                        "get_project_item",
                        "update_project_item",
                    ]
                    .contains(&tool)
                        || (state["project"]["template"] == "comfyui"
                            && crate::graph::COMFY_TOOLS.contains(&tool))
                })
            })
        })
    {
        return Err("节点包含不适用于当前项目的工具，请核对配置。".into());
    }
    crate::capabilities::selections(node, "skills", "path")?;
    crate::capabilities::selections(node, "plugins", "id")?;
    if !node["planId"].is_null()
        && !node["planId"].as_str().is_some_and(|plan| {
            !plan.is_empty()
                && plan.len() <= 100
                && plan.bytes().enumerate().all(|(i, c)| {
                    c.is_ascii_alphanumeric() || c == b'_' || i > 0 && matches!(c, b'.' | b'-')
                })
        })
    {
        return Err("节点计划标识无效。".into());
    }
    Ok(())
}

pub fn validate_task(state: &Value, task_id: &str) -> Result<(), String> {
    let index = task_index(state, task_id)?;
    let task = &state["tasks"][index];
    let node_id = task["nodeId"].as_str().ok_or("任务节点编号不正确。")?;
    validate_node(state, node_id)?;
    validate_definition(state, &task["nodeSnapshot"])?;
    let mut fixed = &[][..];
    if !task["incomingMessageId"].is_null() {
        let message = list(state, "messages")
            .iter()
            .find(|message| {
                message["message_id"] == task["incomingMessageId"]
                    && message["toNodeId"] == node_id
                    && controls::recipient(state, task)
                        .is_some_and(|target| message["target_task_id"] == target)
            })
            .ok_or("协作任务缺少已受理的消息记录，需要核对。")?;
        if task["input"] != message["request"]["content"]
            || message["workContext"] != task["workContext"]
            || !task["nativeInput"].is_array()
        {
            return Err("协作任务的输入或工作关联需要核对。".into());
        }
        fixed = list(message, "attachments");
    } else if let Some(review_id) = task["input"]["reviewId"].as_str() {
        if let Some(review) = list(state, "humanReviews")
            .iter()
            .find(|r| r["id"] == review_id && r["nodeId"] == task["nodeId"])
        {
            fixed = list(review, "attachments");
        }
    }
    if let Some(parts) = task["nativeInput"].as_array() {
        crate::attachments::validate_inputs(state, parts, fixed)?;
    }
    if task["nodeSnapshot"]["id"] != node_id
        || !task["mode"]
            .as_str()
            .is_some_and(crate::agent_protocol::AgentId::is_valid_mode)
        || task["mode"] != state["project"]["mode"]
        || !task["terminal"].is_null()
        || !task["nativeInput"].is_null() && !task["nativeInput"].is_array()
    {
        return Err("此任务的执行模式或节点状态与当前项目不符。".into());
    }
    Ok(())
}

fn latest_review<'a>(state: &'a Value, checkpoint: &Value) -> Option<&'a Value> {
    // The TypeScript reducer keeps the first review on a version tie.
    list(state, "humanReviews")
        .iter()
        .rev()
        .filter(|review| review["checkpointId"] == *checkpoint)
        .max_by_key(|review| review["version"].as_u64().unwrap_or(0))
}

pub(crate) fn dependencies(state: &Value, node_id: &str) -> Vec<Value> {
    let points = list(&state["reviewPolicy"], "checkpoints");
    let mut required: HashSet<String> = points
        .iter()
        .filter(|point| {
            list(point, "requiredForNodeIds")
                .iter()
                .any(|id| id == node_id)
        })
        .filter_map(|point| point["id"].as_str().map(str::to_owned))
        .collect();
    loop {
        let before = required.len();
        for point in points {
            if required.contains(point["id"].as_str().unwrap_or("")) {
                required.extend(
                    list(point, "dependsOn")
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned),
                );
            }
        }
        if required.len() == before {
            break;
        }
    }
    let mut result: Vec<Value> = points.iter().filter(|point| required.contains(point["id"].as_str().unwrap_or("")))
        .map(|point| {
            let latest = latest_review(state,&point["id"])
                .filter(|review| review["checkpointRevision"] == point["revision"]);
            json!({"checkpointId":point["id"],"checkpointRevision":point["revision"],
                "reviewId":latest.map(|review| &review["id"]),"version":latest.map(|review| &review["version"])})
        }).collect();
    result.extend(list(state, "humanReviews").iter()
        .filter(|review| review["kind"] == "question" && review["nodeId"] == node_id && review["status"] == "pending")
        .map(|review| json!({"checkpointId":review["checkpointId"],"checkpointRevision":review["checkpointRevision"],"reviewId":review["id"],"version":review["version"]})));
    result
}

pub(crate) fn review_ready(state: &Value, dependencies: &[Value]) -> bool {
    fn check(state: &Value, dependency: &Value, path: &HashSet<String>) -> bool {
        let Some(checkpoint) = dependency["checkpointId"].as_str() else {
            return false;
        };
        if path.contains(checkpoint) {
            return false;
        }
        let point = list(&state["reviewPolicy"], "checkpoints")
            .iter()
            .find(|point| point["id"] == checkpoint);
        let Some(review) = list(state, "humanReviews")
            .iter()
            .find(|review| review["id"] == dependency["reviewId"])
        else {
            return false;
        };
        if review["kind"] != "question"
            && !point.is_some_and(|point| point["revision"] == dependency["checkpointRevision"])
        {
            return false;
        }
        let latest = latest_review(state, &dependency["checkpointId"]);
        if review["checkpointId"] != checkpoint
            || review["checkpointRevision"] != dependency["checkpointRevision"]
            || review["version"] != dependency["version"]
            || !review["supersededBy"].is_null()
            || review["status"] != "approved"
            || latest.map(|latest| &latest["id"]) != Some(&review["id"])
            || review["decision"]["decision"] != "approved"
            || review["decision"]["reviewId"] != review["id"]
            || review["decision"]["version"] != review["version"]
            || review["decision"]["bundleHash"] != review["bundleHash"]
        {
            return false;
        }
        if crate::attachments::validate_review(state, review, "核对事项").is_err() {
            return false;
        }
        let mut next_path = path.clone();
        next_path.insert(checkpoint.into());
        let upstream = list(review, "upstreamDependencies");
        upstream
            .iter()
            .all(|dependency| check(state, dependency, &next_path))
            && point.is_none_or(|point| {
                list(point, "dependsOn").iter().all(|id| {
                    upstream
                        .iter()
                        .any(|dependency| dependency["checkpointId"] == *id)
                })
            })
    }
    dependencies
        .iter()
        .all(|dependency| check(state, dependency, &HashSet::new()))
}

fn task_dependencies(state: &Value, task: &Value) -> Vec<Value> {
    let mut captured = list(task, "reviewDependencies").to_vec();
    for dependency in dependencies(state, task["nodeId"].as_str().unwrap_or("")) {
        if !captured
            .iter()
            .any(|entry| entry["checkpointId"] == dependency["checkpointId"])
        {
            captured.push(dependency);
        }
    }
    for dependency in &mut captured {
        if !dependency["reviewId"].is_null() || !dependency["version"].is_null() {
            continue;
        }
        if let Some(review) = list(state, "humanReviews")
            .iter()
            .filter(|review| {
                review["checkpointId"] == dependency["checkpointId"]
                    && review["checkpointRevision"] == dependency["checkpointRevision"]
            })
            .min_by_key(|review| review["version"].as_u64().unwrap_or(0))
        {
            dependency["reviewId"] = review["id"].clone();
            dependency["version"] = review["version"].clone();
        }
    }
    captured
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
    let context = command
        .get("work_context")
        .map(|value| crate::items::capture_context(state, value, false))
        .transpose()?;
    let node_id = command["nodeId"].as_str().ok_or("请选择已有的会话节点。")?;
    validate_node(state, node_id)?;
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
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == node_id)
        .unwrap();
    let mut snapshot = node.clone();
    snapshot.as_object_mut().unwrap().remove("threads");
    snapshot.as_object_mut().unwrap().remove("status");
    let dependencies = dependencies(state, node_id);
    let status = if review_ready(state, &dependencies) {
        "queued"
    } else {
        "waiting_review"
    };
    let id = id()?;
    let run_id = self::id()?;
    let task = json!({"id":id,"nodeId":node_id,"instruction":instruction,"status":status,"turnId":null,"threadId":null,
        "attempt":1,"input":if command["type"] == "send_message" { input.clone() } else { Value::Null },"result":null,"error":null,"createdAt":crate::workflow::now(),"finishedAt":null,
        "runId":run_id,"nodeSnapshot":snapshot,"terminal":null,"mode":command["mode"],"reviewDependencies":dependencies});
    let conversation = json!({"id":format!("input:{id}"),"seq":list(state,"conversation").iter().filter_map(|entry| entry["seq"].as_u64()).max().unwrap_or(0)+1,
        "nodeId":node_id,"taskId":id,"threadId":null,"turnId":null,"itemId":null,"direction":"input","source":{"kind":"user"},
        "content":input,"text":instruction,"createdAt":task["createdAt"],"status":status});
    state["project"]["mode"] = command["mode"].clone();
    if command["type"] == "start" {
        state["runId"] = task["runId"].clone();
    }
    state["stopRequested"] = json!(false);
    let mut task = task;
    if let Some(context) = context {
        task["workContext"] = context;
    }
    if command["type"] == "send_message" {
        task["nativeInput"] = input;
    }
    state["tasks"]
        .as_array_mut()
        .ok_or("项目任务格式不正确。")?
        .push(task);
    state["conversation"]
        .as_array_mut()
        .ok_or("项目会话格式不正确。")?
        .push(conversation);
    update_status(state);
    Ok(id)
}

fn material_error(state: &Value, task: &Value) -> Option<String> {
    let id = task["id"].as_str()?;
    if let Err(error) = validate_task(state, id) {
        return Some(error);
    }
    for dependency in task_dependencies(state, task) {
        if let Some(review) = list(state, "humanReviews")
            .iter()
            .find(|r| r["id"] == dependency["reviewId"] && r["version"] == dependency["version"])
        {
            if let Err(reason) = crate::attachments::validate_review(state, review, "核对事项")
            {
                return Some(reason);
            }
        }
    }
    None
}

// A missing file is a visible, recoverable wait, not an empty scheduling pass.
pub fn unavailable_materials(state: &Value, admitted: &HashSet<String>) -> Vec<(usize, String)> {
    list(state, "tasks")
        .iter()
        .enumerate()
        .filter_map(|(index, task)| {
            if task["status"] != "queued"
                || !admitted.contains(task["id"].as_str()?)
                || list(state, "tasks")
                    .iter()
                    .any(|other| other["nodeId"] == task["nodeId"] && other["status"] == "running")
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
    if state["stopRequested"] == true {
        return None;
    }
    for node in list(state, "nodes") {
        if ["paused", "pausing"].contains(&node["status"].as_str().unwrap_or("")) {
            continue;
        }
        let tasks: Vec<_> = list(state, "tasks")
            .iter()
            .filter(|task| task["nodeId"] == node["id"])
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
                    ["queued", "waiting_source", "waiting_review"]
                        .contains(&task["status"].as_str().unwrap_or(""))
                })
            });
        let Some(task) = candidate else {
            continue;
        };
        let Some(id) = task["id"].as_str() else {
            continue;
        };
        if !admitted.contains(id)
            || task["status"] == "waiting_source"
            || validate_node(state, node["id"].as_str().unwrap_or("")).is_err()
            || validate_task(state, id).is_err()
            || !review_ready(state, &task_dependencies(state, task))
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
        .filter(|r| r["kind"] == "question" && r["status"] == "pending")
        .filter_map(|r| r["nodeId"].as_str().map(str::to_owned))
        .collect();
    let units_key = if state.get("sessions").is_some() {
        "sessions"
    } else {
        "nodes"
    };
    let task_unit_key = if units_key == "sessions" {
        "sessionId"
    } else {
        "nodeId"
    };
    for node in state[units_key].as_array_mut().into_iter().flatten() {
        let owned: Vec<_> = tasks
            .iter()
            .filter(|task| task[task_unit_key] == node["id"])
            .collect();
        if owned
            .iter()
            .any(|task| task["status"] == "needs_reconciliation" && task["steering"] != "sending")
        {
            node["status"] = json!("blocked");
            continue;
        }
        if ["paused", "pausing", "resuming", "blocked"]
            .contains(&node["status"].as_str().unwrap_or(""))
        {
            continue;
        }
        let active = owned.iter().find(|task| task["status"] == "running");
        node["status"] = json!(if let Some(task) = active {
            if task["turnId"].is_null() {
                "starting"
            } else {
                "running"
            }
        } else if owned.iter().any(|task| task["status"] == "paused") {
            "paused"
        } else if pending.contains(node["id"].as_str().unwrap_or_default()) {
            "blocked"
        } else if owned
            .iter()
            .any(|task| task["status"] == "queued" || task["status"] == "waiting_source")
        {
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
    let nodes = list(state, units_key);
    let status = if nodes.iter().any(|node| {
        ["running", "starting", "resuming"].contains(&node["status"].as_str().unwrap_or(""))
    }) {
        "running"
    } else if nodes.iter().any(|node| node["status"] == "pausing") {
        "pausing"
    } else if nodes.iter().any(|node| node["status"] == "blocked") {
        "blocked"
    } else if nodes.iter().any(|node| node["status"] == "queued") {
        "running"
    } else if tasks.iter().any(|task| task["status"] == "waiting_review")
        || (state["stopRequested"] != true
            && list(&state["reviewPolicy"], "checkpoints")
                .iter()
                .filter_map(|point| {
                    list(point, "requiredForNodeIds")
                        .first()
                        .and_then(Value::as_str)
                })
                .any(|node| !review_ready(state, &dependencies(state, node))))
    {
        "blocked"
    } else if nodes.iter().any(|node| node["status"] == "paused") {
        "paused"
    } else if state["stopRequested"] == true || tasks.is_empty() {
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

fn sync_input(state: &mut Value, task_index: usize) {
    let task = state["tasks"][task_index].clone();
    let id = input_entry_id(&task);
    for entry in state["conversation"].as_array_mut().unwrap() {
        if entry["id"] == id {
            entry["threadId"] = task["threadId"].clone();
            entry["turnId"] = task["turnId"].clone();
            entry["status"] = task["status"].clone();
            if !task["finishedAt"].is_null() {
                entry["completedAt"] = task["finishedAt"].clone();
            }
        }
    }
}

pub fn begin(state: &mut Value, task_id: &str) -> Result<(), String> {
    let index = task_index(state, task_id)?;
    let task = &state["tasks"][index];
    let node_id = task["nodeId"]
        .as_str()
        .ok_or("任务节点编号不正确。")?
        .to_owned();
    validate_task(state, task_id)?;
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == node_id)
        .unwrap();
    if state["stopRequested"] == true
        || ["paused", "pausing"].contains(&node["status"].as_str().unwrap_or(""))
    {
        return Err("节点仍在暂停或停止中。".into());
    }
    if !["queued", "paused", "waiting_review"].contains(&task["status"].as_str().unwrap_or("")) {
        return Err("当前任务状态不能派发。".into());
    }
    if list(state, "tasks").iter().any(|other| {
        other["nodeId"] == node_id
            && ["running", "needs_reconciliation"].contains(&other["status"].as_str().unwrap_or(""))
    }) {
        return Err("节点已有执行中或待核对的任务。".into());
    }
    let dependencies = task_dependencies(state, task);
    if !review_ready(state, &dependencies) {
        return Err("等待人工核对，当前依据尚未通过或已变化。".into());
    }
    let thread = task["threadId"]
        .as_str()
        .or_else(|| node["threads"][task["mode"].as_str().unwrap()].as_str())
        .map(str::to_owned);
    let continuing = task["status"] == "paused" && !task["turnId"].is_null()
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
    task["threadId"] = json!(thread);
    task["reviewDependencies"] = json!(dependencies);
    task["status"] = json!("running");
    task["pauseRequested"] = json!(false);
    task["stopRequested"] = json!(false);
    task["error"] = Value::Null;
    task["finishedAt"] = Value::Null;
    for node in state["nodes"].as_array_mut().unwrap() {
        if node["id"] == node_id {
            node["status"] = json!("starting");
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
    if task["threadId"]
        .as_str()
        .is_some_and(|existing| existing != thread_id)
    {
        return Err("原生会话关联发生冲突，需要核对。".into());
    }
    let node_id = task["nodeId"].clone();
    let mode = task["mode"].as_str().ok_or("任务模式缺失。")?.to_owned();
    state["tasks"][index]["threadId"] = json!(thread_id);
    for node in state["nodes"].as_array_mut().unwrap() {
        if node["id"] == node_id {
            node["threads"][&mode] = json!(thread_id);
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
    if task["threadId"].is_null() {
        return Err("原生轮次缺少所属会话，需要核对。".into());
    }
    state["tasks"][index]["turnId"] = json!(turn_id);
    let task = state["tasks"][index].clone();
    if task["resumeCount"].as_u64().unwrap_or(0) > 0
        && !list(state, "conversation")
            .iter()
            .any(|entry| entry["id"] == input_entry_id(&task))
    {
        let message = "用户已启用这个暂停的节点。请基于当前会话历史继续尚未完成的任务，先核对已经执行的步骤和结果；不要从头重做，不要重复已经完成的工具或外部操作。";
        let entry = json!({"id":input_entry_id(&task),"seq":list(state,"conversation").iter().filter_map(|entry| entry["seq"].as_u64()).max().unwrap_or(0)+1,
            "nodeId":task["nodeId"],"taskId":task["id"],"threadId":task["threadId"],"turnId":turn_id,"itemId":null,
            "direction":"input","source":{"kind":"system"},"controlActionId":task["resumeActionId"],
            "content":[{"type":"text","text":message,"text_elements":[]}],"text":message,"createdAt":crate::workflow::now(),"status":task["status"]});
        state["conversation"].as_array_mut().unwrap().push(entry);
    }
    if task["status"] == "running" {
        let pausing = list(state, "nodes")
            .iter()
            .any(|node| node["id"] == task["nodeId"] && node["status"] == "pausing");
        if pausing {
            state["tasks"][index]["pauseRequested"] = json!(true);
        }
        for node in state["nodes"].as_array_mut().unwrap() {
            if node["id"] == task["nodeId"]
                && !["pausing", "resuming"].contains(&node["status"].as_str().unwrap_or(""))
            {
                node["status"] = json!("running");
            }
        }
    }
    sync_input(state, index);
    update_status(state);
    Ok(())
}

pub fn control(state: &mut Value, command: &Value) -> Result<(), String> {
    let kind = command["type"].as_str().ok_or("节点控制格式不正确。")?;
    if !["pause", "resume", "pause_node", "resume_node", "stop"].contains(&kind) {
        return Err("节点控制不受支持。".into());
    }
    let selected = if kind.ends_with("_node") {
        let node_id = command["nodeId"].as_str().ok_or("请选择已有节点。")?;
        if !list(state, "nodes")
            .iter()
            .any(|node| node["id"] == node_id)
        {
            return Err("节点不存在。".into());
        }
        if kind == "resume_node" {
            validate_node(state, node_id)?;
        }
        Some(node_id.to_owned())
    } else {
        None
    };
    if kind == "resume" || kind == "resume_node" {
        if state["stopRequested"] == true
            && list(state, "tasks").iter().any(|task| {
                ["running", "needs_reconciliation"].contains(&task["status"].as_str().unwrap_or(""))
            })
        {
            return Err("停止结果尚未确认，请先核对任务。".into());
        }
        let action = id()?;
        let tasks = list(state, "tasks").to_vec();
        let snapshot = list(state, "pauseSnapshot").to_vec();
        let targets: HashSet<String> = list(state, "nodes")
            .iter()
            .filter(|node| {
                selected.as_ref().map_or_else(
                    || {
                        snapshot.contains(&node["id"])
                            || !tasks.iter().any(|task| {
                                task["nodeId"] == node["id"]
                                    && [
                                        "running",
                                        "paused",
                                        "queued",
                                        "waiting_source",
                                        "needs_reconciliation",
                                    ]
                                    .contains(&task["status"].as_str().unwrap_or(""))
                            })
                    },
                    |id| node["id"] == *id,
                )
            })
            .filter_map(|node| node["id"].as_str().map(str::to_owned))
            .collect();
        for task in &tasks {
            if targets.contains(task["nodeId"].as_str().unwrap_or(""))
                && ["queued", "paused", "waiting_review"]
                    .contains(&task["status"].as_str().unwrap_or(""))
            {
                validate_task(state, task["id"].as_str().ok_or("任务编号不正确。")?)?;
            }
        }
        for task in state["tasks"].as_array_mut().unwrap() {
            if targets.contains(task["nodeId"].as_str().unwrap_or(""))
                && (task["status"] == "paused" || task["pauseRequested"] == true)
            {
                task["resumeActionId"] = json!(action);
            }
        }
        for node in state["nodes"].as_array_mut().unwrap() {
            if !targets.contains(node["id"].as_str().unwrap_or("")) {
                continue;
            }
            let owned: Vec<_> = tasks
                .iter()
                .filter(|task| task["nodeId"] == node["id"])
                .collect();
            let active = owned.iter().find(|task| task["status"] == "running");
            node["status"] = json!(if owned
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
    } else if kind == "stop" {
        state["stopRequested"] = json!(true);
        state["pauseSnapshot"] = json!([]);
        for task in state["tasks"].as_array_mut().unwrap() {
            if task["status"] == "running" {
                task["stopRequested"] = json!(true);
                task["pauseRequested"] = json!(true);
            } else if ["queued", "paused", "waiting_source", "waiting_review"]
                .contains(&task["status"].as_str().unwrap_or(""))
            {
                task["status"] = json!("cancelled");
                task["finishedAt"] = json!(crate::workflow::now());
                task["error"] = json!("用户停止本轮，未派发任务已取消。");
            }
        }
        let tasks = list(state, "tasks").to_vec();
        for node in state["nodes"].as_array_mut().unwrap() {
            node["status"] = json!(if tasks
                .iter()
                .any(|task| task["nodeId"] == node["id"] && task["status"] == "running")
            {
                "pausing"
            } else {
                "idle"
            });
        }
        for handoff in state["handoffs"].as_array_mut().unwrap() {
            if ["queued", "waiting_source"].contains(&handoff["status"].as_str().unwrap_or("")) {
                handoff["status"] = json!("cancelled");
            }
        }
    } else {
        let tasks = list(state, "tasks").to_vec();
        if kind == "pause" {
            let mut snapshot: Vec<Value> = list(state, "pauseSnapshot")
                .iter()
                .filter(|id| {
                    tasks.iter().any(|task| {
                        task["nodeId"] == **id
                            && ["running", "paused"]
                                .contains(&task["status"].as_str().unwrap_or(""))
                    })
                })
                .cloned()
                .collect();
            for task in &tasks {
                if task["status"] == "running" && !snapshot.contains(&task["nodeId"]) {
                    snapshot.push(task["nodeId"].clone());
                }
            }
            state["pauseSnapshot"] = json!(snapshot);
        }
        for task in state["tasks"].as_array_mut().unwrap() {
            if task["status"] == "running"
                && selected.as_ref().is_none_or(|id| task["nodeId"] == *id)
                && !task["turnId"].is_null()
            {
                task["pauseRequested"] = json!(true);
            }
        }
        for node in state["nodes"].as_array_mut().unwrap() {
            if selected.as_ref().is_some_and(|id| node["id"] != *id) {
                continue;
            }
            node["status"] = json!(if tasks
                .iter()
                .any(|task| task["nodeId"] == node["id"] && task["status"] == "running")
            {
                "pausing"
            } else {
                "paused"
            });
        }
    }
    for index in 0..list(state, "tasks").len() {
        sync_input(state, index);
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
        entry["threadId"] == task["threadId"]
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
    let mut entry=position.map(|position| conversation[position].clone()).unwrap_or_else(|| {
        let kind=item["type"].as_str().unwrap_or("");
        json!({"id":format!("native:{}:{}:{item_id}",task["threadId"].as_str().unwrap_or(""),task["turnId"].as_str().unwrap_or("")),
            "seq":conversation.iter().filter_map(|entry| entry["seq"].as_u64()).max().unwrap_or(0)+1,"nodeId":task["nodeId"],"taskId":task["id"],
            "threadId":task["threadId"],"turnId":task["turnId"],"itemId":item_id,
            "direction":if kind == "userMessage" { "input" } else if ["agentMessage","reasoning"].contains(&kind) { "output" } else { "event" },
            "source":if kind == "userMessage" { json!({"kind":"unknown"}) } else { json!({"kind":"node","nodeId":task["nodeId"],"name":task["nodeSnapshot"]["name"]}) },
            "createdAt":crate::workflow::now()})
    });
    entry["threadId"] = task["threadId"].clone();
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
        if entry["messageId"].is_null() && entry["source"]["kind"] != "node" {
            let content = entry["content"].clone();
            entry["content"] = json!({"input":if content.is_array() {content} else {content["input"].clone()},"native":item});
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
            entry["threadId"] == task["threadId"]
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
    let thread_id = state["tasks"][index]["threadId"].clone();
    if let Some(entry) = state["conversation"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|entry| {
            entry["threadId"] == thread_id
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
        entry["threadId"] == task["threadId"]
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
        // Parts arrive in stream order. A missing part is filled by the final item.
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
                    .find(|task| task["status"] == "running" && task["threadId"] == thread_id)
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
                && t["threadId"] == thread_id
                && t["turnId"] == turn_id
        });
        if let Some(node) = steered
            .and_then(|t| list(state, "nodes").iter().find(|n| n["id"] == t["nodeId"]))
            .cloned()
        {
            let entry = json!({"turnId":turn_id,"item":params["item"],"startedAtMs":chrono::Utc::now().timestamp_millis()});
            if crate::session_queries::import_item(state, &node, thread_id, &entry).is_ok() {
                update_status(state);
                return true;
            }
        }
    }
    let task = list(state, "tasks")
        .iter()
        .position(|task| {
            task["status"] == "running"
                && task["threadId"] == thread_id
                && task["turnId"] == turn_id
        })
        .or_else(|| {
            if list(state, "tasks").iter().any(|task| {
                task["threadId"] == thread_id
                    && (task["turnId"] == turn_id
                        || list(task, "previousTurnIds").iter().any(|id| id == turn_id))
            }) {
                return None;
            }
            list(state, "tasks").iter().position(|task| {
                task["status"] == "running"
                    && task["threadId"] == thread_id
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
    let node_id = task["nodeId"].clone();
    let interrupted = params["turn"]["status"] == "interrupted";
    let stopped = state["stopRequested"] == true || task["stopRequested"] == true;
    let paused = interrupted && task["pauseRequested"] == true && !stopped;
    let terminal = !task["terminal"].is_null();
    let successful = params["turn"]["status"] == "completed" && params["turn"]["error"].is_null();
    let blocked = successful && task["terminal"]["kind"] == "blocked";
    let node_status = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == node_id)
        .map(|node| node["status"].as_str().unwrap_or(""))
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
    } else if interrupted && stopped && !terminal {
        "cancelled"
    } else if terminal {
        "needs_reconciliation"
    } else {
        "failed"
    });
    task["error"] = if successful || paused {
        Value::Null
    } else if interrupted && stopped && !terminal {
        json!("用户停止本轮，原生轮次已确认中断。")
    } else {
        params["turn"]["error"]["message"]
            .as_str()
            .map(Value::from)
            .unwrap_or_else(|| json!("原生轮次失败，请核对成果。"))
    };
    if successful && task["terminal"].is_null() {
        let result = list(state, "conversation")
            .iter()
            .rev()
            .find(|entry| entry["taskId"] == task_id && entry["rawItem"]["type"] == "agentMessage")
            .map(|entry| entry["text"].clone())
            .unwrap_or(Value::Null);
        state["tasks"][index]["result"] = result;
    }
    for node in state["nodes"].as_array_mut().unwrap() {
        if node["id"] == node_id {
            node["status"] = json!(if successful {
                if blocked {
                    "blocked"
                } else if node_status == "pausing" && !stopped {
                    "paused"
                } else {
                    "idle"
                }
            } else if paused {
                if node_status == "resuming" {
                    "resuming"
                } else {
                    "paused"
                }
            } else if interrupted && stopped && !terminal {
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

pub(crate) fn activity(state: &mut Value, node_id: Value, task_id: Value, kind: &str, text: &str) {
    let next = list(state, "activities")
        .iter()
        .filter_map(|entry| entry["id"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    state["activities"].as_array_mut().unwrap().push(json!({"id":next,"nodeId":node_id,"taskId":task_id,"kind":kind,"text":text,"createdAt":crate::workflow::now()}));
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
    let node_id = task["nodeId"].clone();
    for node in state["nodes"].as_array_mut().unwrap() {
        if node["id"] == node_id {
            node["status"] = json!("blocked");
        }
    }
    for handoff in state["handoffs"].as_array_mut().unwrap() {
        if handoff["sourceTaskId"] == task_id {
            handoff["status"] = json!("needs_reconciliation");
        }
    }
    activity(state, node_id, json!(task_id), "error", reason);
    sync_input(state, index);
    update_status(state);
}

pub fn recover(state: &mut Value) -> bool {
    let mut changed = false;
    for task in state["tasks"].as_array_mut().unwrap() {
        let uncertain = task["status"] == "running"
            || task["status"] == "queued"
                && (!task["turnId"].is_null() || !list(task, "previousTurnIds").is_empty());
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
    let units_key = if state.get("sessions").is_some() {
        "sessions"
    } else {
        "nodes"
    };
    let task_unit_key = if units_key == "sessions" {
        "sessionId"
    } else {
        "nodeId"
    };
    for node in state[units_key].as_array_mut().into_iter().flatten() {
        if node["status"] == "resuming"
            && tasks
                .iter()
                .any(|task| task[task_unit_key] == node["id"] && task["status"] == "paused")
        {
            node["status"] = json!("paused");
            changed = true;
        }
    }
    if !changed {
        return false;
    }
    for handoff in state["handoffs"].as_array_mut().into_iter().flatten() {
        if handoff["status"] == "waiting_source" {
            handoff["status"] = json!("needs_reconciliation");
        }
    }
    for node in state[units_key].as_array_mut().into_iter().flatten() {
        if tasks.iter().any(|task| {
            task[task_unit_key] == node["id"] && task["status"] == "needs_reconciliation"
        }) {
            node["status"] = json!("blocked");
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
    let node_id = task["nodeId"].clone();
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == node_id);
    let stopped = state["stopRequested"] == true || task["stopRequested"] == true;
    let paused = task["pauseRequested"] == true
        || node.is_some_and(|node| {
            ["pausing", "paused"].contains(&node["status"].as_str().unwrap_or(""))
        });
    let dependencies = task_dependencies(state, task);
    let problem = material_error(state, task);
    let waiting = problem.is_some() || !review_ready(state, &dependencies);
    if !stopped && !paused && !waiting {
        return false;
    }
    let task = &mut state["tasks"][index];
    task["reviewDependencies"] = json!(dependencies);
    task["status"] = json!(if stopped {
        "cancelled"
    } else if paused || !list(task, "previousTurnIds").is_empty() {
        "paused"
    } else {
        "waiting_review"
    });
    if stopped {
        task["finishedAt"] = json!(crate::workflow::now());
        task["error"] = json!("用户在原生轮次启动前停止本轮。");
    } else if let Some(reason) = problem {
        task["error"] = json!(format!("等待人工核对材料：{reason}"));
    }
    let node_status = if stopped {
        "idle"
    } else if waiting {
        "blocked"
    } else {
        "paused"
    };
    for node in state["nodes"].as_array_mut().unwrap() {
        if node["id"] == node_id {
            node["status"] = json!(node_status);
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
            "project":{"id":"project","status":"idle","mode":"codex","updatedAt":"original"},
            "nodes":[
                {"id":"one","name":"One","instructions":"Read and reply","tools":[],"skills":[],"plugins":[],"model":null,"resultSchema":{},"position":{"x":0,"y":0},"revision":1,"threads":{"codex":"old-thread"},"status":"idle"},
                {"id":"two","name":"Two","instructions":"Check the answer","tools":[],"revision":1,"threads":{},"status":"idle"}
            ],
            "tasks":[],"conversation":[],"activities":[],"handoffs":[],"messages":[],
            "reviewPolicy":{"revision":0,"checkpoints":[]},"humanReviews":[],
            "edges":[],"groups":[],"runId":null,"maxSteps":8
        })
    }

    fn command(node: &str, text: &str) -> Value {
        json!({"type":"send_message","projectId":"project","nodeId":node,"mode":"codex","input":[{"type":"text","text":text,"text_elements":[]}]})
    }

    #[test]
    fn accepted_input_is_stored_once_and_only_admitted_work_can_run() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "第一条输入")).unwrap();
        assert_eq!(state["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(state["tasks"][0]["status"], "queued");
        assert_eq!(state["tasks"][0]["nativeInput"][0]["text"], "第一条输入");
        assert_eq!(state["tasks"][0]["nodeSnapshot"]["name"], "One");
        assert!(state["tasks"][0]["nodeSnapshot"].get("threads").is_none());
        assert_eq!(state["conversation"][0]["id"], format!("input:{id}"));
        assert_eq!(state["conversation"][0]["source"], json!({"kind":"user"}));
        assert_eq!(state["conversation"][0]["text"], "第一条输入");
        assert_eq!(state["conversation"][0]["status"], "queued");
        assert_eq!(next_task(&state, &HashSet::new()), None);
        assert_eq!(next_task(&state, &HashSet::from([id.clone()])), Some(id));
    }

    #[test]
    fn invalid_node_configuration_and_nontext_inputs_are_rejected_before_mutation() {
        for (field, value) in [
            ("tools", json!(["unknown_tool"])),
            ("skills", json!([{"name":"Review","path":""}])),
            ("plugins", json!([{"id":"","name":"Plugin"}])),
            ("planId", json!("../invalid-plan")),
        ] {
            let mut state = state();
            state["nodes"][0][field] = value;
            let before = state.clone();
            assert!(
                enqueue(&mut state, &command("one", "input")).is_err(),
                "{field}"
            );
            assert_eq!(state, before, "{field}");
        }
        let mut state = state();
        let before = state.clone();
        let mut unsupported = command("one", "input");
        unsupported["input"] = json!([{"type":"localImage","path":"image.png"}]);
        assert!(enqueue(&mut state, &unsupported).is_err());
        assert_eq!(state, before);
    }

    #[test]
    fn an_admitted_message_does_not_jump_over_an_inherited_queue_entry() {
        let mut state = state();
        let older = enqueue(&mut state, &command("one", "older")).unwrap();
        let newer = enqueue(&mut state, &command("one", "newer")).unwrap();
        let other = enqueue(&mut state, &command("two", "other node")).unwrap();
        assert_eq!(
            next_task(&state, &HashSet::from([newer.clone(), other.clone()])),
            Some(other)
        );
        assert_eq!(
            next_task(&state, &HashSet::from([older.clone(), newer])),
            Some(older)
        );
    }

    #[test]
    fn begin_and_native_binding_preserve_the_existing_thread_and_original_input() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "original input")).unwrap();
        begin(&mut state, &id).unwrap();
        assert_eq!(state["tasks"][0]["threadId"], "old-thread");
        assert_eq!(state["tasks"][0]["status"], "running");
        assert_eq!(state["nodes"][0]["status"], "starting");
        assert!(!halt_before_turn(&mut state, &id));
        bind_thread(&mut state, &id, "old-thread").unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        assert_eq!(state["nodes"][0]["threads"]["codex"], "old-thread");
        assert_eq!(state["nodes"][0]["status"], "running");
        assert_eq!(state["conversation"][0]["threadId"], "old-thread");
        assert_eq!(state["conversation"][0]["turnId"], "turn-1");
        assert_eq!(state["conversation"][0]["text"], "original input");
        assert_eq!(next_task(&state, &HashSet::from([id])), None);
    }

    #[test]
    fn pause_acknowledgement_precedes_continuation_and_stop_cancels_the_queue() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "keep original")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        let queued = enqueue(&mut state, &command("one", "later")).unwrap();
        let admitted = HashSet::from([id.clone(), queued.clone()]);
        control(&mut state, &json!({"type":"pause_node","nodeId":"one"})).unwrap();
        assert_eq!(state["tasks"][0]["status"], "running");
        assert_eq!(state["tasks"][0]["pauseRequested"], true);
        assert_eq!(state["nodes"][0]["status"], "pausing");
        control(&mut state, &json!({"type":"resume_node","nodeId":"one"})).unwrap();
        assert_eq!(state["nodes"][0]["status"], "resuming");
        assert_eq!(next_task(&state, &admitted), None);
        assert!(notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"interrupted","items":[]}})
        ));
        assert_eq!(state["tasks"][0]["status"], "paused");
        assert_eq!(next_task(&state, &admitted), Some(id.clone()));
        begin(&mut state, &id).unwrap();
        assert_eq!(state["tasks"][0]["threadId"], "old-thread");
        assert_eq!(state["tasks"][0]["previousTurnIds"], json!(["turn-1"]));
        assert_eq!(state["tasks"][0]["turnId"], Value::Null);
        bind_turn(&mut state, &id, "turn-2").unwrap();
        assert_eq!(state["conversation"][0]["text"], "keep original");
        assert_eq!(state["conversation"][0]["turnId"], "turn-1");
        assert_eq!(state["conversation"][2]["source"]["kind"], "system");
        assert_eq!(state["conversation"][2]["turnId"], "turn-2");
        assert_eq!(state["conversation"].as_array().unwrap().len(), 3);
        control(&mut state, &json!({"type":"stop"})).unwrap();
        assert_eq!(state["tasks"][0]["status"], "running");
        assert_eq!(state["tasks"][0]["stopRequested"], true);
        assert_eq!(state["tasks"][1]["status"], "cancelled");
        assert_eq!(next_task(&state, &admitted), None);
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-2","status":"interrupted","items":[]}}),
        );
        assert_eq!(state["tasks"][0]["status"], "cancelled");
        assert_eq!(state["project"]["status"], "idle");
    }

    #[test]
    fn pause_and_stop_during_prepare_do_not_allow_a_turn_to_start() {
        for action in ["pause_node", "stop"] {
            let mut state = state();
            let id = enqueue(&mut state, &command("one", "pending")).unwrap();
            begin(&mut state, &id).unwrap();
            control(&mut state, &json!({"type":action,"nodeId":"one"})).unwrap();
            assert!(halt_before_turn(&mut state, &id));
            assert_eq!(
                state["tasks"][0]["status"],
                if action == "stop" {
                    "cancelled"
                } else {
                    "paused"
                }
            );
            assert_eq!(state["tasks"][0]["turnId"], Value::Null);
        }
    }

    #[test]
    fn global_resume_only_reenables_nodes_that_were_executing_at_global_pause() {
        let mut state = state();
        let running = enqueue(&mut state, &command("one", "active")).unwrap();
        begin(&mut state, &running).unwrap();
        bind_turn(&mut state, &running, "turn-1").unwrap();
        let queued = enqueue(&mut state, &command("two", "queued")).unwrap();
        control(&mut state, &json!({"type":"pause"})).unwrap();
        assert_eq!(state["pauseSnapshot"], json!(["one"]));
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"interrupted","items":[]}}),
        );
        control(&mut state, &json!({"type":"resume"})).unwrap();
        assert_eq!(state["nodes"][1]["status"], "paused");
        assert_eq!(
            next_task(&state, &HashSet::from([running.clone(), queued])),
            Some(running)
        );
    }

    #[test]
    fn native_output_streams_replace_the_same_item_and_completion_keeps_authoritative_bytes() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "original")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        let context = json!({"threadId":"old-thread","turnId":"turn-1"});
        let event = |item: Value| json!({"threadId":"old-thread","turnId":"turn-1","item":item});
        assert!(notification(
            &mut state,
            "item/started",
            &event(json!({"id":"answer","type":"agentMessage","text":""}))
        ));
        let mut delta = context.clone();
        delta["itemId"] = json!("answer");
        delta["delta"] = json!("partial");
        notification(&mut state, "item/agentMessage/delta", &delta);
        assert_eq!(state["conversation"][1]["text"], "partial");
        let complete = json!({"id":"answer","type":"agentMessage","text":"final answer","phase":"final_answer"});
        notification(&mut state, "item/completed", &event(complete.clone()));
        notification(&mut state, "item/agentMessage/delta", &delta);
        assert_eq!(state["conversation"][1]["text"], "final answer");
        assert_eq!(state["conversation"][1]["rawItem"], complete);
        assert_eq!(state["conversation"][1]["taskId"], id);
        assert_eq!(state["conversation"][1]["source"]["kind"], "node");
        assert_eq!(state["conversation"][1]["status"], "completed");
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"completed","items":[complete]}}),
        );
        assert_eq!(state["tasks"][0]["status"], "completed");
        assert_eq!(state["tasks"][0]["result"], "final answer");
        assert_eq!(state["conversation"][0]["text"], "original");
        assert_eq!(state["conversation"].as_array().unwrap().len(), 2);
        assert!(!notification(&mut state, "item/agentMessage/delta", &delta));
    }

    #[test]
    fn early_turn_events_bind_once_and_replies_from_older_turns_cannot_finish_the_resume() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        notification(
            &mut state,
            "turn/started",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1"}}),
        );
        bind_turn(&mut state, &id, "turn-1").unwrap();
        assert!(bind_turn(&mut state, &id, "different").is_err());
        control(&mut state, &json!({"type":"pause_node","nodeId":"one"})).unwrap();
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"interrupted"}}),
        );
        control(&mut state, &json!({"type":"resume_node","nodeId":"one"})).unwrap();
        begin(&mut state, &id).unwrap();
        let before = state.clone();
        assert!(!notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"completed","items":[]}})
        ));
        assert_eq!(state, before);
        assert!(!notification(
            &mut state,
            "item/completed",
            &json!({"threadId":"unrelated","turnId":"turn-x","item":{"id":"x","type":"agentMessage","text":"wrong"}})
        ));
        assert_eq!(state, before);
        bind_turn(&mut state, &id, "turn-2").unwrap();
    }

    #[test]
    fn reasoning_and_command_items_keep_raw_native_data_and_plan_identity() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        notification(
            &mut state,
            "item/started",
            &json!({"threadId":"old-thread","turnId":"turn-1","item":{"id":"thinking","type":"reasoning","summary":[],"content":[]}}),
        );
        notification(
            &mut state,
            "item/reasoning/summaryTextDelta",
            &json!({"threadId":"old-thread","turnId":"turn-1","itemId":"thinking","summaryIndex":0,"delta":"Inspect"}),
        );
        notification(
            &mut state,
            "item/reasoning/summaryTextDelta",
            &json!({"threadId":"old-thread","turnId":"turn-1","itemId":"thinking","summaryIndex":0,"delta":" files"}),
        );
        notification(
            &mut state,
            "item/reasoning/summaryTextDelta",
            &json!({"threadId":"old-thread","turnId":"turn-1","itemId":"thinking","summaryIndex":1,"delta":"Check result"}),
        );
        assert_eq!(
            state["conversation"][1]["text"],
            "Inspect files\n\nCheck result"
        );
        let command = json!({"id":"shell","type":"commandExecution","command":"echo hello","aggregatedOutput":"hello\n","status":"completed","exitCode":0});
        notification(
            &mut state,
            "item/completed",
            &json!({"threadId":"old-thread","turnId":"turn-1","item":command}),
        );
        assert_eq!(state["conversation"][2]["text"], "echo hello\nhello\n");
        assert_eq!(state["conversation"][2]["rawItem"]["exitCode"], 0);
        let plan = json!({"threadId":"old-thread","turnId":"turn-1","plan":[{"step":"Read","status":"inProgress"}],"explanation":"Read first"});
        notification(&mut state, "turn/plan/updated", &plan);
        notification(&mut state, "turn/plan/updated", &plan);
        assert_eq!(state["conversation"].as_array().unwrap().len(), 4);
        assert_eq!(state["conversation"][3]["itemId"], "plan:turn-1");
        let first = "2026-01-02T03:04:05.000Z";
        state["conversation"][3]["planStepReceipts"][0]["observedAt"] = json!(first);
        let mut changed = plan.clone();
        changed["plan"] =
            json!([{"step":"Write","status":"pending"},{"step":"Read","status":"inProgress"}]);
        notification(&mut state, "turn/plan/updated", &changed);
        assert_eq!(
            state["conversation"][3]["planStepReceipts"][1]["observedAt"],
            first
        );
        changed["plan"][1]["status"] = json!("completed");
        notification(&mut state, "turn/plan/updated", &changed);
        let steps = state["conversation"][3]["planStepReceipts"].clone();
        assert!(steps[1]["observedAt"].is_string());
        assert_ne!(steps[1]["observedAt"], first);
        notification(&mut state, "turn/plan/updated", &changed);
        assert_eq!(state["conversation"][3]["planStepReceipts"], steps);
    }

    #[test]
    fn unknown_dispatch_and_restart_retain_identity_and_prevent_automatic_replay() {
        let mut state = state();
        let first = enqueue(&mut state, &command("one", "first")).unwrap();
        begin(&mut state, &first).unwrap();
        bind_turn(&mut state, &first, "turn-1").unwrap();
        let later = enqueue(&mut state, &command("one", "later")).unwrap();
        let before_input = state["conversation"][0]["text"].clone();
        assert!(recover(&mut state));
        assert_eq!(state["tasks"][0]["status"], "needs_reconciliation");
        assert_eq!(state["tasks"][0]["threadId"], "old-thread");
        assert_eq!(state["tasks"][0]["turnId"], "turn-1");
        assert_eq!(state["conversation"][0]["text"], before_input);
        assert_eq!(
            next_task(&state, &HashSet::from([first.clone(), later])),
            None
        );
        control(&mut state, &json!({"type":"resume_node","nodeId":"one"})).unwrap();
        assert_eq!(state["nodes"][0]["status"], "blocked");
        assert!(!recover(&mut state));
        let second = enqueue(&mut state, &command("two", "other")).unwrap();
        begin(&mut state, &second).unwrap();
        fail(&mut state, &second, "原生结果未知", true);
        assert_eq!(state["tasks"][2]["status"], "needs_reconciliation");
        assert_eq!(state["tasks"][2]["error"], "原生结果未知");
    }

    #[test]
    fn completed_work_wins_the_pause_race_and_acknowledged_pause_survives_restart() {
        let mut state = state();
        let first = enqueue(&mut state, &command("one", "first")).unwrap();
        begin(&mut state, &first).unwrap();
        bind_turn(&mut state, &first, "turn-1").unwrap();
        control(&mut state, &json!({"type":"pause_node","nodeId":"one"})).unwrap();
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"completed","items":[]}}),
        );
        assert_eq!(state["tasks"][0]["status"], "completed");
        let second = enqueue(&mut state, &command("two", "paused")).unwrap();
        begin(&mut state, &second).unwrap();
        bind_thread(&mut state, &second, "thread-2").unwrap();
        bind_turn(&mut state, &second, "turn-2").unwrap();
        control(&mut state, &json!({"type":"pause_node","nodeId":"two"})).unwrap();
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"thread-2","turn":{"id":"turn-2","status":"interrupted"}}),
        );
        let snapshot = state["tasks"].clone();
        recover(&mut state);
        assert_eq!(state["tasks"], snapshot);
        assert_eq!(next_task(&state, &HashSet::from([first, second])), None);
    }

    #[test]
    fn review_gate_uses_the_same_approved_record_when_versions_tie() {
        let state = json!({"reviewPolicy":{"checkpoints":[{"id":"point","revision":2,"requiredForNodeIds":["n"]}]},
            "humanReviews":[{"id":"first","checkpointId":"point","checkpointRevision":2,"version":1,"status":"approved","bundleHash":"h",
             "decision":{"decision":"approved","reviewId":"first","version":1,"bundleHash":"h"}},
             {"id":"later","checkpointId":"point","checkpointRevision":2,"version":1,"status":"pending"}]});
        let required = dependencies(&state, "n");
        assert_eq!(required[0]["reviewId"], "first");
        assert!(review_ready(&state, &required));
        for field in ["attachments", "sourceFiles", "itemMaterials"] {
            let mut malformed = state.clone();
            malformed["humanReviews"][0][field] = json!({"id":"invalid"});
            assert!(
                !review_ready(&malformed, &required),
                "invalid {field} cannot release downstream work"
            );
        }
    }

    #[test]
    fn review_dependencies_and_unsupported_work_cannot_be_bypassed_by_a_new_message() {
        let mut state = state();
        state["reviewPolicy"] = json!({"revision":1,"checkpoints":[{"id":"point","name":"Review","ownerNodeId":"two","requiredForNodeIds":["one"],"dependsOn":[],"revision":1}]});
        let id = enqueue(&mut state, &command("one", "waiting")).unwrap();
        assert_eq!(state["tasks"][0]["status"], "waiting_review");
        assert_eq!(next_task(&state, &HashSet::from([id.clone()])), None);
        let review = json!({"id":"review","checkpointId":"point","checkpointRevision":1,"version":1,"status":"approved","supersededBy":null,"bundleHash":"hash","upstreamDependencies":[],"attachments":[],"sourceFiles":[],"decision":{"decision":"approved","reviewId":"review","version":1,"bundleHash":"hash"}});
        state["humanReviews"] = json!([review.clone()]);
        assert_eq!(
            next_task(&state, &HashSet::from([id.clone()])),
            Some(id.clone())
        );
        state["humanReviews"][0]["sourceFiles"] =
            json!([{"path":"source.md","sha256":"unverified"}]);
        assert_eq!(next_task(&state, &HashSet::from([id.clone()])), None);
        state["humanReviews"] = json!([review]);
        state["reviewPolicy"]["checkpoints"][0]["revision"] = json!(2);
        assert_eq!(next_task(&state, &HashSet::from([id])), None);
    }

    #[test]
    fn enabling_before_a_turn_is_dispatched_clears_only_the_unissued_pause() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        control(&mut state, &json!({"type":"pause_node","nodeId":"one"})).unwrap();
        control(&mut state, &json!({"type":"resume_node","nodeId":"one"})).unwrap();
        assert!(!halt_before_turn(&mut state, &id));
        bind_turn(&mut state, &id, "turn-1").unwrap();
        assert_eq!(state["tasks"][0]["pauseRequested"], false);
        assert_eq!(state["nodes"][0]["status"], "running");
    }

    #[test]
    fn a_pause_arriving_during_turn_start_is_interrupted_after_the_native_id_is_known() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        control(&mut state, &json!({"type":"pause_node","nodeId":"one"})).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        assert_eq!(state["tasks"][0]["pauseRequested"], true);
        assert_eq!(state["nodes"][0]["status"], "pausing");
    }

    #[test]
    fn condition_edges_allow_captured_skills_but_reject_incomplete_selections() {
        let mut state = state();
        state["edges"] = json!([{"id":"edge","sourceNodeId":"one","targetNodeId":"two","condition":"review","revision":1}]);
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        assert_eq!(
            next_task(&state, &HashSet::from([id.clone()])),
            Some(id.clone())
        );
        state["tasks"][0]["nodeSnapshot"]["skills"] = json!([{"name":"skill","path":"path"}]);
        assert_eq!(
            next_task(&state, &HashSet::from([id.clone()])),
            Some(id.clone())
        );
        state["tasks"][0]["nodeSnapshot"]["skills"][0]["path"] = Value::Null;
        assert_eq!(next_task(&state, &HashSet::from([id.clone()])), None);
        assert!(begin(&mut state, &id).is_err());
    }

    #[test]
    fn resume_rejects_captured_capabilities_before_changing_controls() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "old input")).unwrap();
        state["tasks"][0]["nodeSnapshot"]["tools"] = json!(["unknown_tool"]);
        state["nodes"][0]["status"] = json!("paused");
        let before = state.clone();
        assert!(control(&mut state, &json!({"type":"resume_node","nodeId":"one"})).is_err());
        assert_eq!(state, before);
        assert_eq!(next_task(&state, &HashSet::from([id])), None);
    }

    #[test]
    fn reasoning_deltas_only_update_observed_parts_or_append_the_next_part() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        let before = state.clone();
        assert!(!notification(
            &mut state,
            "item/reasoning/summaryTextDelta",
            &json!({"threadId":"old-thread","turnId":"turn-1","itemId":"thinking","summaryIndex":10,"delta":"sparse"})
        ));
        assert_eq!(state, before);
        assert!(notification(
            &mut state,
            "item/reasoning/summaryTextDelta",
            &json!({"threadId":"old-thread","turnId":"turn-1","itemId":"thinking","summaryIndex":0,"delta":"first"})
        ));
        assert_eq!(
            state["conversation"][1]["rawItem"]["summary"],
            json!(["first"])
        );
    }

    #[test]
    fn native_errors_are_visible_while_the_turn_can_still_finish_successfully() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        assert!(notification(
            &mut state,
            "error",
            &json!({"threadId":"old-thread","turnId":"turn-1","willRetry":true,"error":{"message":"正在重连","code":"transient"}})
        ));
        assert_eq!(state["tasks"][0]["status"], "running");
        assert_eq!(state["tasks"][0]["error"], "正在重连");
        assert_eq!(state["conversation"][1]["text"], "正在重连");
        assert_eq!(
            state["conversation"][1]["rawItem"]["error"]["code"],
            "transient"
        );
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"completed","items":[{"id":"answer","type":"agentMessage","text":"finished"}]}}),
        );
        assert_eq!(state["tasks"][0]["status"], "completed");
        assert_eq!(state["tasks"][0]["error"], Value::Null);
        assert_eq!(state["tasks"][0]["result"], "finished");
        let before = state.clone();
        assert!(!notification(
            &mut state,
            "error",
            &json!({"threadId":"old-thread","turnId":"turn-1","error":{"message":"late"}})
        ));
        assert_eq!(state, before);
    }

    #[test]
    fn a_new_message_can_run_after_a_known_failure_but_not_after_unknown_execution() {
        for unknown in [false, true] {
            let mut state = state();
            let first = enqueue(&mut state, &command("one", "first")).unwrap();
            begin(&mut state, &first).unwrap();
            fail(&mut state, &first, "native failed", unknown);
            let next = enqueue(&mut state, &command("one", "next")).unwrap();
            assert_eq!(
                next_task(&state, &HashSet::from([next.clone()])),
                if unknown { None } else { Some(next) }
            );
        }
    }

    #[test]
    fn restart_after_resume_was_accepted_does_not_claim_a_paused_task_is_executing() {
        let mut state = state();
        let id = enqueue(&mut state, &command("one", "input")).unwrap();
        begin(&mut state, &id).unwrap();
        bind_turn(&mut state, &id, "turn-1").unwrap();
        control(&mut state, &json!({"type":"pause_node","nodeId":"one"})).unwrap();
        notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"old-thread","turn":{"id":"turn-1","status":"interrupted"}}),
        );
        control(&mut state, &json!({"type":"resume_node","nodeId":"one"})).unwrap();
        assert_eq!(state["nodes"][0]["status"], "resuming");
        assert!(recover(&mut state));
        assert_eq!(state["tasks"][0]["status"], "paused");
        assert_eq!(state["nodes"][0]["status"], "paused");
        assert_eq!(next_task(&state, &HashSet::from([id])), None);
        assert!(!recover(&mut state));
    }
}
