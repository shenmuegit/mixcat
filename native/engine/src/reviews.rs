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
    json!({"accepted":true,"review_id":review["id"],"checkpoint_id":review["checkpointId"],"version":review["version"],"accepted_at":review["createdAt"]})
}

fn view(review: &Value) -> Value {
    let mut result = serde_json::Map::new();
    for field in [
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

fn revision(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|value| value <= 9_007_199_254_740_991)
}

fn identifiers(value: &Value) -> bool {
    value.as_array().is_some_and(|ids| {
        let mut unique = HashSet::new();
        ids.iter()
            .all(|id| identifier(id, 100) && unique.insert(id.as_str().unwrap()))
    })
}

fn policy(state: &Value, input: &Value) -> Result<Value, Value> {
    let fields = input
        .as_object()
        .ok_or_else(|| invalid("请提供核对策略、checkpoints 和非负整数 revision。"))?;
    if fields
        .keys()
        .any(|key| !["revision", "checkpoints"].contains(&key.as_str()))
        || !revision(&input["revision"])
        || !input["checkpoints"].is_array()
    {
        return Err(invalid("请提供核对策略、checkpoints 和非负整数 revision。"));
    }
    if input["revision"] != state["reviewPolicy"]["revision"] {
        return Err(error(
            "REVISION_CONFLICT",
            "核对规则已经变更，请刷新后再保存。",
        ));
    }
    let mut ids = HashSet::new();
    let mut points = Vec::new();
    for point in list(input, "checkpoints") {
        let Some(fields) = point.as_object() else {
            return Err(invalid("核对点格式不正确。"));
        };
        if fields.keys().any(|key| {
            ![
                "id",
                "name",
                "ownerNodeId",
                "requiredForNodeIds",
                "dependsOn",
                "revision",
            ]
            .contains(&key.as_str())
        }) || !identifier(&point["id"], 100)
            || !identifier(&point["ownerNodeId"], 100)
            || !point["name"].as_str().is_some_and(|name| {
                !name.trim().is_empty() && name.encode_utf16().count() <= 80 && !name.contains('\0')
            })
            || !list(state, "nodes")
                .iter()
                .any(|node| node["id"] == point["ownerNodeId"])
            || !identifiers(&point["requiredForNodeIds"])
            || !identifiers(&point["dependsOn"])
            || !revision(&point["revision"])
            || list(point, "requiredForNodeIds")
                .iter()
                .any(|id| !list(state, "nodes").iter().any(|node| node["id"] == *id))
            || !ids.insert(point["id"].as_str().unwrap().to_owned())
        {
            return Err(invalid("核对点、节点引用、唯一标识或修订号不正确。"));
        }
        let stored = list(&state["reviewPolicy"], "checkpoints")
            .iter()
            .find(|entry| entry["id"] == point["id"]);
        if stored.is_none()
            && (list(state, "humanReviews")
                .iter()
                .any(|review| review["checkpointId"] == point["id"])
                || list(state, "tasks").iter().any(|task| {
                    list(task, "reviewDependencies")
                        .iter()
                        .any(|dependency| dependency["checkpointId"] == point["id"])
                }))
        {
            return Err(error(
                "REVISION_CONFLICT",
                "该核对点标识已删除但仍有历史引用，请使用新标识。",
            ));
        }
        if point["revision"].as_u64()
            != Some(
                stored
                    .map(|entry| entry["revision"].as_u64().unwrap_or(0))
                    .unwrap_or(1),
            )
        {
            return Err(error(
                "REVISION_CONFLICT",
                "核对点已经变更，请刷新后再保存。",
            ));
        }
        let mut next = point.clone();
        if stored.is_some_and(|stored| stored != point) {
            next["revision"] = json!(point["revision"].as_u64().unwrap() + 1);
        }
        points.push(next);
    }
    for point in &points {
        if list(point, "dependsOn")
            .iter()
            .any(|id| !ids.contains(id.as_str().unwrap()))
        {
            return Err(invalid("核对点依赖不存在。"));
        }
    }
    fn visit<'a>(
        point: &'a Value,
        points: &'a [Value],
        visiting: &mut HashSet<&'a str>,
        visited: &mut HashSet<&'a str>,
    ) -> bool {
        let key = point["id"].as_str().unwrap();
        if visiting.contains(key) {
            return false;
        }
        if visited.contains(key) {
            return true;
        }
        visiting.insert(key);
        for upstream in points.iter().filter(|other| {
            list(point, "dependsOn").contains(&other["id"])
                || list(other, "requiredForNodeIds").contains(&point["ownerNodeId"])
        }) {
            if !visit(upstream, points, visiting, visited) {
                return false;
            }
        }
        visiting.remove(key);
        visited.insert(key);
        true
    }
    let mut visiting = HashSet::new();
    let mut visited = HashSet::new();
    for point in &points {
        if !visit(point, &points, &mut visiting, &mut visited) {
            return Err(invalid("核对依赖不能循环或阻断其提交责任节点。"));
        }
    }
    Ok(json!({"revision":input["revision"].as_u64().unwrap()+1,"checkpoints":points}))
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
        let mut captured = list(task, "reviewDependencies").to_vec();
        for dependency in
            crate::workflow_state::dependencies(state, task["nodeId"].as_str().unwrap_or(""))
        {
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
            if !list(&state["reviewPolicy"], "checkpoints")
                .iter()
                .any(|point| {
                    point["id"] == dependency["checkpointId"]
                        && point["revision"] == dependency["checkpointRevision"]
                })
            {
                continue;
            }
            if let Some(first) = list(state, "humanReviews")
                .iter()
                .filter(|review| {
                    review["checkpointId"] == dependency["checkpointId"]
                        && review["checkpointRevision"] == dependency["checkpointRevision"]
                })
                .min_by_key(|review| review["version"].as_u64().unwrap_or(0))
            {
                dependency["reviewId"] = first["id"].clone();
                dependency["version"] = first["version"].clone();
            }
        }
        let ready = crate::workflow_state::review_ready(state, &captured);
        state["tasks"][index]["reviewDependencies"] = json!(captured);
        state["tasks"][index]["status"] = json!(if ready { "queued" } else { "waiting_review" });
    }
    list(state, "tasks")
        .iter()
        .filter(|task| task["status"] == "queued")
        .filter_map(|task| task["id"].as_str().map(str::to_owned))
        .collect()
}

fn latest<'a>(state: &'a Value, checkpoint: &Value) -> Option<&'a Value> {
    list(state, "humanReviews")
        .iter()
        .rev()
        .filter(|review| review["checkpointId"] == *checkpoint)
        .max_by_key(|review| review["version"].as_u64().unwrap_or(0))
}

fn stale(state: &Value, dependencies: &[Value], path: &HashSet<String>) -> bool {
    dependencies.iter().any(|dependency| {
        let checkpoint = dependency["checkpointId"].as_str().unwrap_or("");
        let point = list(&state["reviewPolicy"], "checkpoints")
            .iter()
            .find(|point| point["id"] == checkpoint);
        let review = list(state, "humanReviews")
            .iter()
            .find(|review| review["id"] == dependency["reviewId"]);
        if path.contains(checkpoint)
            || (review.is_none_or(|review| review["kind"] != "question")
                && !point
                    .is_some_and(|point| point["revision"] == dependency["checkpointRevision"]))
        {
            return true;
        }
        if dependency["reviewId"].is_null() && dependency["version"].is_null() {
            return false;
        }
        let Some(review) = review else {
            return true;
        };
        if review["checkpointId"] != dependency["checkpointId"]
            || review["checkpointRevision"] != dependency["checkpointRevision"]
            || review["version"] != dependency["version"]
            || !review["supersededBy"].is_null()
            || review["status"] == "superseded"
            || latest(state, &dependency["checkpointId"]).map(|review| &review["id"])
                != Some(&review["id"])
            || crate::items::assert_materials(state, list(review, "itemMaterials")).is_err()
        {
            return true;
        }
        let upstream = list(review, "upstreamDependencies");
        let mut next_path = path.clone();
        next_path.insert(checkpoint.to_owned());
        stale(state, upstream, &next_path)
            || point.is_some_and(|point| {
                list(point, "dependsOn").iter().any(|id| {
                    !upstream
                        .iter()
                        .any(|dependency| dependency["checkpointId"] == *id)
                })
            })
    })
}

fn upstream(state: &Value, task: &Value, point: &Value) -> Vec<Value> {
    let node = task["nodeId"].as_str().unwrap_or("");
    let mut current = crate::workflow_state::dependencies(state, node);
    let points = list(&state["reviewPolicy"], "checkpoints");
    let mut extra: HashSet<String> = list(point, "dependsOn")
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    loop {
        let before = extra.len();
        for candidate in points {
            if extra.contains(candidate["id"].as_str().unwrap_or("")) {
                extra.extend(
                    list(candidate, "dependsOn")
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned),
                );
            }
        }
        if before == extra.len() {
            break;
        }
    }
    for point in points
        .iter()
        .filter(|point| extra.contains(point["id"].as_str().unwrap_or("")))
    {
        if current
            .iter()
            .any(|dependency| dependency["checkpointId"] == point["id"])
        {
            continue;
        }
        let latest = latest(state, &point["id"])
            .filter(|review| review["checkpointRevision"] == point["revision"]);
        current.push(json!({"checkpointId":point["id"],"checkpointRevision":point["revision"],"reviewId":latest.map(|review| &review["id"]),"version":latest.map(|review| &review["version"])}));
    }
    current.sort_by_key(|dependency| {
        points
            .iter()
            .position(|point| point["id"] == dependency["checkpointId"])
            .unwrap_or(usize::MAX)
    });
    let mut captured = list(task, "reviewDependencies").to_vec();
    for dependency in current {
        if !captured
            .iter()
            .any(|item| item["checkpointId"] == dependency["checkpointId"])
        {
            captured.push(dependency);
        }
    }
    captured
}

fn current_review(state: &Value, command: &Value) -> Result<usize, String> {
    let index = list(state, "humanReviews")
        .iter()
        .position(|review| review["id"] == command["reviewId"])
        .ok_or("REVISION_CONFLICT: 核对版本、材料或状态已经变化，请刷新后操作。")?;
    let review = &state["humanReviews"][index];
    if review["version"] != command["version"]
        || review["bundleHash"] != command["bundleHash"]
        || !review["bundle"]
            .as_str()
            .is_some_and(|bundle| review["bundleHash"] == hash(bundle))
        || review["status"] != "pending"
        || !review["supersededBy"].is_null()
        || list(state, "humanReviews").iter().any(|candidate| {
            candidate["checkpointId"] == review["checkpointId"]
                && candidate["version"].as_u64().unwrap_or(0)
                    > review["version"].as_u64().unwrap_or(0)
        })
    {
        return Err("REVISION_CONFLICT: 核对版本、材料或状态已经变化，请刷新后操作。".into());
    }
    Ok(index)
}

fn validate_materials(
    state: &Value,
    review: &Value,
    visited: &mut HashSet<String>,
) -> Result<(), String> {
    let key = review["id"]
        .as_str()
        .ok_or("REVISION_CONFLICT: 核对编号不正确。")?;
    if !visited.insert(key.to_owned()) {
        return Ok(());
    }
    if !review["bundle"]
        .as_str()
        .is_some_and(|bundle| review["bundleHash"] == hash(bundle))
    {
        return Err("REVISION_CONFLICT: 核对材料摘要已经变化，请重新提交。".into());
    }
    crate::attachments::validate_review(
        state,
        review,
        if visited.len() == 1 {
            "本事项"
        } else {
            "上游事项"
        },
    )?;
    for dependency in list(review, "upstreamDependencies") {
        let upstream = list(state, "humanReviews")
            .iter()
            .find(|review| review["id"] == dependency["reviewId"])
            .ok_or("REVISION_CONFLICT: 上游核对版本尚未通过或已经变化，请重新提交。")?;
        validate_materials(state, upstream, visited)?;
    }
    Ok(())
}

fn activity(state: &mut Value, node: &Value, task: &Value, text: &str) {
    let next = list(state, "activities")
        .iter()
        .filter_map(|entry| entry["id"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    if !state["activities"].is_array() {
        state["activities"] = json!([]);
    }
    state["activities"].as_array_mut().unwrap().push(json!({"id":next,"nodeId":node,"taskId":task,"kind":"review","text":text,"createdAt":crate::workflow::now()}));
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
    validate_materials(state, &review, &mut HashSet::new())?;
    let point = list(&state["reviewPolicy"], "checkpoints")
        .iter()
        .find(|point| point["id"] == review["checkpointId"]);
    if review["kind"] != "question"
        && !point.is_some_and(|point| {
            point["revision"] == review["checkpointRevision"]
                && point["ownerNodeId"] == review["nodeId"]
        })
    {
        return Err("REVISION_CONFLICT: 核对规则或责任节点已经变化，请重新提交。".into());
    }
    if !crate::workflow_state::review_ready(state, list(&review, "upstreamDependencies")) {
        return Err("REVISION_CONFLICT: 上游核对版本尚未通过或已经变化，请重新提交。".into());
    }
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == review["nodeId"])
        .cloned()
        .ok_or("TARGET_UNAVAILABLE: 核对来源节点或会话不存在。")?;
    let source = list(state, "tasks")
        .iter()
        .find(|task| task["id"] == review["taskId"])
        .ok_or("TARGET_UNAVAILABLE: 核对来源节点或会话不存在。")?;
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
    let mut snapshot = node.clone();
    if let Some(fields) = snapshot.as_object_mut() {
        fields.remove("threads");
        fields.remove("status");
    }
    let input = json!({"reviewId":review["id"],"version":review["version"],"decision":decision,"comment":comment});
    let dependencies =
        crate::workflow_state::dependencies(state, review["nodeId"].as_str().unwrap_or(""));
    let status = if crate::workflow_state::review_ready(state, &dependencies) {
        "queued"
    } else {
        "waiting_review"
    };
    let mut next = json!({"id":next_id,"nodeId":node["id"],"instruction":body,"status":status,"turnId":null,"threadId":review["threadId"],"attempt":1,
        "input":input,"result":null,"error":null,"createdAt":created,"finishedAt":null,"runId":source["runId"],"nodeSnapshot":snapshot,"terminal":null,
        "mode":source.get("mode").unwrap_or(&state["project"]["mode"]),"reviewDependencies":dependencies,
        "nativeInput":[{"type":"text","text":format!("{}\n\n核对正文：\n{}",body,javascript_json(&review["content"],true)),"text_elements":[]}]});
    next["nativeInput"]
        .as_array_mut()
        .unwrap()
        .extend(crate::attachments::native_inputs(
            state,
            list(&review, "attachments"),
        )?);
    let saved_decision = json!({"commandId":action_id,"reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":decision,"comment":comment,"createdAt":created,"continuationTaskId":next_id});
    state["tasks"].as_array_mut().unwrap().push(next);
    state["humanReviews"][index]["status"] = json!(decision);
    state["humanReviews"][index]["decision"] = saved_decision.clone();
    let admitted = reconcile(state);
    let mut content = saved_decision;
    content["type"] = json!("reviewDecision");
    let next_status = list(state, "tasks")
        .iter()
        .find(|task| task["id"] == next_id)
        .map(|task| task["status"].clone())
        .unwrap_or(json!(status));
    conversation(
        state,
        json!({"id":format!("input:{next_id}"),"nodeId":node["id"],"taskId":next_id,"threadId":review["threadId"],"turnId":null,"itemId":null,
        "direction":"input","source":{"kind":"system"},"controlActionId":action_id,"content":content,"text":body,"attachments":review["attachments"],"createdAt":created,"status":next_status}),
    );
    activity(state, &node["id"], &json!(next_id), &body);
    Ok(admitted)
}

pub fn edit(state: &mut Value, command: &Value, action_id: &str) -> Result<Vec<String>, String> {
    if command["type"] == "save_review_policy" {
        let next = policy(state, &command["policy"]).map_err(|failure| {
            format!(
                "{}: {}",
                failure["code"],
                failure["message"].as_str().unwrap_or("核对策略不正确。")
            )
        })?;
        state["reviewPolicy"] = next;
        return Ok(reconcile(state));
    }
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
            &review["nodeId"],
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
        activity(
            state,
            &task["nodeId"],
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
            .ok_or_else(|| invalid("请只提供 review_id 或本节点的 request_id。"))?;
        if fields.len() != 1
            || !["review_id", "request_id"]
                .iter()
                .any(|field| identifier(&args[*field], 128))
        {
            return Err(invalid("请只提供 review_id 或本节点的 request_id。"));
        }
        let review = list(state, "humanReviews")
            .iter()
            .find(|review| {
                if fields.contains_key("review_id") {
                    review["id"] == args["review_id"]
                } else {
                    review["nodeId"] == source && review["requestId"] == args["request_id"]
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
            "checkpoint_id",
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
    if fields.contains_key("checkpoint_id") && !identifier(&args["checkpoint_id"], 100) {
        return Err(invalid("核对点标识不正确。"));
    }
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
    let matches_call = |review: &Value| {
        let matches = |saved: &Value| {
            saved["threadId"] == thread && saved["turnId"] == turn && saved["callId"] == call
        };
        matches(review) || list(review, "replayCalls").iter().any(matches)
    };
    if list(state, "humanReviews").iter().any(|review| {
        review["nodeId"] == source
            && matches_call(review)
            && review["requestId"] != input["request_id"]
    }) {
        return Err(error(
            "REQUEST_CONFLICT",
            "同一次原生调用不能更换核对请求编号。",
        ));
    }
    if let Some(saved) = list(state, "humanReviews")
        .iter()
        .position(|review| review["nodeId"] == source && review["requestId"] == input["request_id"])
    {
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
                .push(json!({"threadId":thread,"turnId":turn,"callId":call}));
        }
        return Ok(receipt(review));
    }
    let task = state["tasks"][index].clone();
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == source);
    if task["status"] != "running"
        || task["turnId"] != turn
        || !task["terminal"].is_null()
        || task["pauseRequested"] == true
        || task["stopRequested"] == true
        || state["stopRequested"] == true
        || !node.is_some_and(|node| {
            ["starting", "running", "resuming"].contains(&node["status"].as_str().unwrap_or(""))
        })
    {
        return Err(error(
            "SOURCE_NOT_ACTIVE",
            "来源任务已结束或正在暂停或停止。",
        ));
    }
    let question = !fields.contains_key("checkpoint_id");
    let point = if question {
        json!({"id":format!("question-{}",id()?),"name":input["title"],"ownerNodeId":source,"requiredForNodeIds":[],"dependsOn":[],"revision":1})
    } else {
        list(&state["reviewPolicy"], "checkpoints")
            .iter()
            .find(|point| point["id"] == input["checkpoint_id"] && point["ownerNodeId"] == source)
            .cloned()
            .ok_or_else(|| error("PERMISSION_DENIED", "只能由生效核对点的责任节点提交。"))?
    };
    let dependencies = upstream(state, &task, &point);
    if stale(state, &dependencies, &HashSet::new()) {
        return Err(error(
            "REVISION_CONFLICT",
            "来源任务的上游核对依据已过期，请基于当前版本重新执行后提交。",
        ));
    }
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
    let sources=files.iter().zip(&attachments).filter(|(file,_)|file["path"].is_string())
        .map(|(file,saved)|json!({"path":file["path"],"sha256":saved["sha256"],"size":saved["size"]})).collect::<Vec<_>>();
    let mut bundle_value = json!({"checkpointId":point["id"],"checkpointRevision":point["revision"],"title":input["title"],"content":input["content"],
        "attachments":attachments,"sourceFiles":sources,"upstreamDependencies":dependencies});
    if !materials.is_empty() {
        bundle_value["itemMaterials"] = json!(materials);
    }
    if question {
        bundle_value["kind"] = json!("question");
    }
    let bundle = javascript_json(&bundle_value, false);
    let version = list(state, "humanReviews")
        .iter()
        .filter(|review| review["checkpointId"] == point["id"])
        .filter_map(|review| review["version"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    let mut review = json!({"id":id()?,"projectId":state["project"]["id"],"checkpointId":point["id"],"checkpointRevision":point["revision"],"version":version,
        "requestId":input["request_id"],"request":input,"nodeId":source,"taskId":task["id"],"threadId":thread,"turnId":turn,"callId":call,
        "title":input["title"],"content":input["content"],"attachments":attachments,"sourceFiles":sources,"upstreamDependencies":dependencies,"bundleHash":hash(&bundle),"bundle":bundle,
        "status":"pending","createdAt":crate::workflow::now(),"decision":null,"supersededBy":null});
    if question {
        review["kind"] = json!("question");
    }
    if !materials.is_empty() {
        review["itemMaterials"] = json!(materials);
    }
    crate::attachments::validate_review(state, &review, "本事项").map_err(|e| invalid(&e))?;
    if !state["humanReviews"].is_array() {
        state["humanReviews"] = json!([]);
    }
    for previous in state["humanReviews"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .filter(|previous| {
            previous["checkpointId"] == point["id"] && previous["supersededBy"].is_null()
        })
    {
        previous["supersededBy"] = review["id"].clone();
        previous["status"] = json!("superseded");
    }
    state["humanReviews"]
        .as_array_mut()
        .unwrap()
        .push(review.clone());
    reconcile(state);
    conversation(
        state,
        json!({"id":format!("review:{}",review["id"].as_str().unwrap()),"nodeId":source,"taskId":task["id"],"threadId":thread,"turnId":turn,"itemId":null,
        "direction":"event","source":{"kind":"node","nodeId":source,"name":task["nodeSnapshot"]["name"]},"content":{"type":"reviewSubmitted","review":view(&review)},
        "text":if question { format!("向用户提问「{}」，等待回答。",args["title"].as_str().unwrap()) }
            else { format!("提交人工核对「{}」版本 {}，等待用户决定。",args["title"].as_str().unwrap(),version) },"attachments":review["attachments"],"createdAt":review["createdAt"],"status":"completed"}),
    );
    Ok(receipt(&review))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> Value {
        json!({"project":{"id":"project","root":"G:\\code\\mixcat","mode":"codex"},
            "nodes":[{"id":"owner","name":"Owner","revision":1,"status":"running","threads":{"codex":"thread"},"tools":["request_review","get_review"]},
                {"id":"worker","name":"Worker","revision":1,"status":"idle","tools":[]}],
            "tasks":[{"id":"source","nodeId":"owner","threadId":"thread","turnId":"turn","status":"running","terminal":null,
                "runId":"run","mode":"codex","nodeSnapshot":{"id":"owner","name":"Owner","revision":1,"tools":["request_review","get_review"]},"reviewDependencies":[]}],
            "humanReviews":[],"reviewPolicy":{"revision":0,"checkpoints":[]},"conversation":[],"activities":[],"stopRequested":false})
    }

    #[test]
    fn a_node_can_ask_a_question_without_a_predefined_checkpoint() {
        let mut state = project();
        let receipt = tool(&mut state, "owner", "request_review", &json!({"request_id":"question-1","title":"What should ship?","content":{"raw":"  exact\n","options":[false,null,0,""]}}), "thread", "turn", "call-1").unwrap();
        assert_eq!(receipt["accepted"], true);
        let review = &state["humanReviews"][0];
        assert_eq!(review["kind"], "question");
        assert_eq!(review["status"], "pending");
        assert_eq!(review["content"]["raw"], "  exact\n");
        assert_eq!(review["threadId"], "thread");
        assert_eq!(receipt["review_id"], review["id"]);
        assert_eq!(
            state["conversation"][0]["content"]["type"],
            "reviewSubmitted"
        );
    }

    #[test]
    fn replayed_submission_and_lookup_keep_one_receipt_after_the_source_finishes() {
        let mut state = project();
        let input = json!({"request_id":"ask-1","title":"Choose","content":[false,null,0,""]});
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
        assert_eq!(state["conversation"].as_array().unwrap().len(), 1);
        let mut other = input.clone();
        other["request_id"] = json!("other");
        assert_eq!(
            tool(
                &mut state,
                "owner",
                "request_review",
                &other,
                "thread",
                "turn",
                "call-2"
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        let mut changed = input.clone();
        changed["content"] = json!("changed");
        assert_eq!(
            tool(
                &mut state,
                "owner",
                "request_review",
                &changed,
                "thread",
                "turn",
                "call-3"
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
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
        assert_eq!(
            tool(
                &mut state,
                "owner",
                "request_review",
                &other,
                "thread",
                "turn",
                "call-3"
            )
            .unwrap_err()["code"],
            "SOURCE_NOT_ACTIVE"
        );
        assert_eq!(
            tool(
                &mut state,
                "owner",
                "get_review",
                &json!({"review_id":first["review_id"]}),
                "wrong",
                "turn",
                ""
            )
            .unwrap_err()["code"],
            "PERMISSION_DENIED"
        );
    }

    #[test]
    fn saving_a_versioned_policy_gates_unstarted_tasks_and_rejects_cycles() {
        let mut state = project();
        state["tasks"].as_array_mut().unwrap().push(json!({"id":"waiting","nodeId":"worker","status":"queued","turnId":null,"reviewDependencies":[]}));
        let point = json!({"id":"direction","name":"Direction","ownerNodeId":"owner","requiredForNodeIds":["worker"],"dependsOn":[],"revision":1});
        let command =
            json!({"type":"save_review_policy","policy":{"revision":0,"checkpoints":[point]}});
        edit(&mut state, &command, "").unwrap();
        assert_eq!(state["reviewPolicy"]["revision"], 1);
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        assert_eq!(
            state["tasks"][1]["reviewDependencies"][0]["reviewId"],
            Value::Null
        );
        assert!(edit(&mut state, &command, "")
            .unwrap_err()
            .contains("REVISION_CONFLICT"));
        let before = state.clone();
        let mut self_blocking = state["reviewPolicy"].clone();
        self_blocking["checkpoints"][0]["requiredForNodeIds"] = json!(["owner"]);
        assert!(edit(
            &mut state,
            &json!({"type":"save_review_policy","policy":self_blocking}),
            ""
        )
        .unwrap_err()
        .contains("循环"));
        assert_eq!(state, before);
        let mut changed = state["reviewPolicy"].clone();
        changed["checkpoints"][0]["name"] = json!("Refined direction");
        edit(
            &mut state,
            &json!({"type":"save_review_policy","policy":changed}),
            "",
        )
        .unwrap();
        assert_eq!(state["reviewPolicy"]["revision"], 2);
        assert_eq!(state["reviewPolicy"]["checkpoints"][0]["revision"], 2);
        assert_eq!(state["tasks"][0]["status"], "running");
        edit(
            &mut state,
            &json!({"type":"save_review_policy","policy":{"revision":2,"checkpoints":[]}}),
            "",
        )
        .unwrap();
        let mut reused = command.clone();
        reused["policy"]["revision"] = json!(3);
        assert!(edit(&mut state, &reused, "")
            .unwrap_err()
            .contains("REVISION_CONFLICT"));
    }

    #[test]
    fn legacy_submissions_bind_first_versions_supersede_and_reject_stale_source_ancestry() {
        let mut state = project();
        edit(&mut state,&json!({"type":"save_review_policy","policy":{"revision":0,"checkpoints":[
            {"id":"direction","name":"Direction","ownerNodeId":"owner","requiredForNodeIds":["worker"],"dependsOn":[],"revision":1},
            {"id":"ui","name":"UI","ownerNodeId":"worker","requiredForNodeIds":[],"dependsOn":["direction"],"revision":1}]}}),"").unwrap();
        state["tasks"].as_array_mut().unwrap().push(json!({"id":"waiting","nodeId":"worker","status":"waiting_review","turnId":null,
            "reviewDependencies":[{"checkpointId":"direction","checkpointRevision":1,"reviewId":null,"version":null}]}));
        let input = json!({"request_id":"direction-1","checkpoint_id":"direction","title":"Direction","content":{"v":1}});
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
        assert_eq!(
            state["tasks"][1]["reviewDependencies"][0]["reviewId"],
            first["review_id"]
        );
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        let mut second_input = input.clone();
        second_input["request_id"] = json!("direction-2");
        second_input["content"] = json!({"v":2});
        let second = tool(
            &mut state,
            "owner",
            "request_review",
            &second_input,
            "thread",
            "turn",
            "call-2",
        )
        .unwrap();
        assert_eq!(second["version"], 2);
        assert_eq!(state["humanReviews"][0]["status"], "superseded");
        assert_eq!(
            state["humanReviews"][0]["supersededBy"],
            second["review_id"]
        );
        assert_eq!(
            state["tasks"][1]["reviewDependencies"][0]["reviewId"],
            first["review_id"]
        );
        state["nodes"][1]["status"] = json!("running");
        state["tasks"].as_array_mut().unwrap().push(json!({"id":"worker-source","nodeId":"worker","status":"running","turnId":"worker-turn","threadId":"worker-thread","terminal":null,
            "nodeSnapshot":{"id":"worker","name":"Worker"},"reviewDependencies":[{"checkpointId":"direction","checkpointRevision":1,"reviewId":first["review_id"],"version":1}]}));
        let downstream =
            json!({"request_id":"ui-1","checkpoint_id":"ui","title":"UI","content":"draft"});
        let before = state.clone();
        assert_eq!(
            tool(
                &mut state,
                "worker",
                "request_review",
                &downstream,
                "worker-thread",
                "worker-turn",
                "ui-call"
            )
            .unwrap_err()["code"],
            "REVISION_CONFLICT"
        );
        assert_eq!(state, before);
        state["tasks"][2]["reviewDependencies"][0]["reviewId"] = second["review_id"].clone();
        state["tasks"][2]["reviewDependencies"][0]["version"] = json!(2);
        let ui = tool(
            &mut state,
            "worker",
            "request_review",
            &downstream,
            "worker-thread",
            "worker-turn",
            "ui-call",
        )
        .unwrap();
        assert_eq!(ui["version"], 1);
        assert_eq!(
            state["humanReviews"][2]["upstreamDependencies"][0]["reviewId"],
            second["review_id"]
        );
    }

    #[test]
    fn answering_a_question_persists_the_exact_answer_once_in_the_original_paused_thread() {
        let mut state = project();
        state["tasks"].as_array_mut().unwrap().push(json!({"id":"following","nodeId":"owner","status":"queued","turnId":null,"reviewDependencies":[]}));
        tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"format","title":"Format","content":{"question":"What format?"}}),
            "thread",
            "turn",
            "ask-call",
        )
        .unwrap();
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        let review = state["humanReviews"][0].clone();
        let mut decision = json!({"type":"decide_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":"approved","comment":""});
        assert!(edit(&mut state, &decision, "blank-answer")
            .unwrap_err()
            .contains("回答"));
        decision["comment"] = json!("  executable\njust arithmetic  ");
        state["tasks"][0]["status"] = json!("completed");
        state["nodes"][0]["status"] = json!("paused");
        let admitted = edit(&mut state, &decision, "answer-1").unwrap();
        let saved = state["humanReviews"][0]["decision"].clone();
        assert_eq!(saved["comment"], "  executable\njust arithmetic  ");
        assert_eq!(saved["commandId"], "answer-1");
        assert_eq!(state["tasks"].as_array().unwrap().len(), 3);
        let next = &state["tasks"][2];
        assert_eq!(next["id"], saved["continuationTaskId"]);
        assert_eq!(next["threadId"], "thread");
        assert_eq!(next["runId"], "run");
        assert_eq!(next["status"], "queued");
        assert_eq!(next["input"]["comment"], decision["comment"]);
        assert!(next["nativeInput"][0]["text"]
            .as_str()
            .unwrap()
            .contains("  executable\njust arithmetic  "));
        assert_eq!(state["nodes"][0]["status"], "paused");
        assert_eq!(state["tasks"][1]["status"], "queued");
        assert!(admitted.contains(&"following".to_string()));
        assert!(admitted.contains(&saved["continuationTaskId"].as_str().unwrap().to_string()));
        let entry = &state["conversation"][1];
        assert_eq!(entry["source"]["kind"], "system");
        assert_eq!(entry["controlActionId"], "answer-1");
        assert_eq!(entry["content"]["comment"], decision["comment"]);
        edit(&mut state, &decision, "answer-1").unwrap();
        edit(&mut state, &decision, "same-answer").unwrap();
        assert_eq!(state["tasks"].as_array().unwrap().len(), 3);
        assert_eq!(state["conversation"].as_array().unwrap().len(), 2);
        let before = state.clone();
        decision["comment"] = json!("Changed");
        assert!(edit(&mut state, &decision, "answer-1")
            .unwrap_err()
            .contains("REQUEST_CONFLICT"));
        assert_eq!(state, before);
    }

    #[test]
    fn withdrawing_a_review_keeps_its_waiting_task_blocked_until_explicit_cancellation() {
        let mut state = project();
        state["tasks"].as_array_mut().unwrap().push(json!({"id":"following","nodeId":"owner","status":"queued","turnId":null,"reviewDependencies":[]}));
        tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"ask","title":"Continue?","content":false}),
            "thread",
            "turn",
            "ask",
        )
        .unwrap();
        let review = state["humanReviews"][0].clone();
        let command = json!({"type":"withdraw_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"]});
        edit(&mut state, &command, "").unwrap();
        assert_eq!(state["humanReviews"][0]["status"], "withdrawn");
        assert_eq!(state["humanReviews"][0]["decision"], Value::Null);
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        let before = state.clone();
        assert!(edit(&mut state, &command, "").is_err());
        assert_eq!(state, before);
        assert!(edit(
            &mut state,
            &json!({"type":"cancel_review_task","taskId":"source"}),
            ""
        )
        .is_err());
        edit(
            &mut state,
            &json!({"type":"cancel_review_task","taskId":"following"}),
            "",
        )
        .unwrap();
        assert_eq!(state["tasks"][1]["status"], "cancelled");
        assert!(state["tasks"][1]["finishedAt"].is_string());
        assert_eq!(state["tasks"][0]["status"], "running");
    }

    #[test]
    fn authorized_lookup_without_native_turn_metadata_returns_only_the_public_review() {
        let mut state = project();
        let receipt = tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"lookup","title":"Question","content":null}),
            "thread",
            "turn",
            "ask",
        )
        .unwrap();
        state["humanReviews"][0]["internalStorageMetadata"] = json!({"private":true});
        let public = tool(
            &mut state,
            "owner",
            "get_review",
            &json!({"request_id":"lookup"}),
            "",
            "",
            "",
        )
        .unwrap();
        assert_eq!(public["id"], receipt["review_id"]);
        assert_eq!(public["content"], Value::Null);
        for field in [
            "request",
            "bundle",
            "replayCalls",
            "internalStorageMetadata",
        ] {
            assert!(public.get(field).is_none());
        }
        assert_eq!(
            tool(
                &mut state,
                "worker",
                "get_review",
                &json!({"request_id":"lookup"}),
                "",
                "",
                ""
            )
            .unwrap_err()["code"],
            "TARGET_UNAVAILABLE"
        );
        assert_eq!(
            tool(
                &mut state,
                "worker",
                "get_review",
                &json!({"review_id":receipt["review_id"]}),
                "",
                "",
                ""
            )
            .unwrap()["id"],
            receipt["review_id"]
        );
        assert_eq!(
            tool(
                &mut state,
                "owner",
                "get_review",
                &json!({"review_id":receipt["review_id"]}),
                "thread",
                "",
                ""
            )
            .unwrap_err()["code"],
            "PERMISSION_DENIED"
        );
    }

    #[test]
    fn multiple_questions_release_continuations_in_fifo_order_and_keep_the_original_thread() {
        let mut state = project();
        for (request, call) in [("first", "call-1"), ("second", "call-2")] {
            tool(
                &mut state,
                "owner",
                "request_review",
                &json!({"request_id":request,"title":request,"content":request}),
                "thread",
                "turn",
                call,
            )
            .unwrap();
        }
        let decisions: Vec<Value> = state["humanReviews"].as_array().unwrap().iter().map(|review| json!({"type":"decide_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":"approved","comment":"answer"})).collect();
        let before = state.clone();
        assert!(edit(&mut state, &decisions[1], "answer-second")
            .unwrap_err()
            .contains("上游"));
        assert_eq!(state, before);
        edit(&mut state, &decisions[0], "answer-first").unwrap();
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        assert_eq!(state["tasks"][1]["threadId"], "thread");
        state["tasks"][0]["status"] = json!("completed");
        state["nodes"][0]["status"] = json!("idle");
        state["nodes"][0]["threads"]["codex"] = json!("different-latest-thread");
        let admitted: HashSet<String> = edit(&mut state, &decisions[1], "answer-second")
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(state["tasks"][1]["status"], "queued");
        assert_eq!(state["tasks"][2]["status"], "queued");
        let first = crate::workflow_state::next_task(&state, &admitted).unwrap();
        assert_eq!(first, state["tasks"][1]["id"].as_str().unwrap());
        crate::workflow_state::begin(&mut state, &first).unwrap();
        assert_eq!(state["tasks"][1]["threadId"], "thread");
        assert!(crate::workflow_state::next_task(&state, &admitted).is_none());
    }

    #[test]
    fn decisions_reject_changed_versions_rules_bundles_and_unported_materials_without_queuing() {
        let mut state = project();
        edit(&mut state,&json!({"type":"save_review_policy","policy":{"revision":0,"checkpoints":[
            {"id":"direction","name":"Direction","ownerNodeId":"owner","requiredForNodeIds":["worker"],"dependsOn":[],"revision":1}]}}),"").unwrap();
        let input = json!({"request_id":"direction","checkpoint_id":"direction","title":"Direction","content":null});
        tool(
            &mut state,
            "owner",
            "request_review",
            &input,
            "thread",
            "turn",
            "call",
        )
        .unwrap();
        let review = state["humanReviews"][0].clone();
        let decision = json!({"type":"decide_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":"approved","comment":""});
        for (field, value) in [
            ("version", json!(99)),
            ("bundleHash", json!("wrong")),
            ("decision", json!("invalid")),
        ] {
            let before = state.clone();
            let mut invalid = decision.clone();
            invalid[field] = value;
            assert!(edit(&mut state, &invalid, "invalid").is_err());
            assert_eq!(state, before);
        }
        assert!(edit(&mut state, &decision, "").is_err());
        let mut change_request = decision.clone();
        change_request["decision"] = json!("changes_requested");
        assert!(edit(&mut state, &change_request, "blank-change").is_err());
        for field in ["attachments", "sourceFiles", "itemMaterials"] {
            let mut material = state.clone();
            material["humanReviews"][0][field] = json!([{"id":"unsupported"}]);
            let before = material.clone();
            assert!(edit(&mut material, &decision, "materials")
                .unwrap_err()
                .contains("材料"));
            assert_eq!(material, before);
        }
        let mut tampered = state.clone();
        tampered["humanReviews"][0]["bundle"] = json!("tampered");
        assert!(edit(&mut tampered, &decision, "tampered")
            .unwrap_err()
            .contains("REVISION_CONFLICT"));
        let mut rules = state.clone();
        rules["reviewPolicy"]["checkpoints"][0]["revision"] = json!(2);
        assert!(edit(&mut rules, &decision, "rules")
            .unwrap_err()
            .contains("REVISION_CONFLICT"));
        for (field, value) in [
            ("attachments", json!([{"path":"design.md"}])),
            ("item_ids", json!(["item"])),
            ("comment_ids", json!(["comment"])),
        ] {
            let mut with_materials = input.clone();
            with_materials["request_id"] = json!("with-materials");
            with_materials[field] = value;
            let before = state.clone();
            assert_eq!(
                tool(
                    &mut state,
                    "owner",
                    "request_review",
                    &with_materials,
                    "thread",
                    "turn",
                    "material-call"
                )
                .unwrap_err()["code"],
                -32602
            );
            assert_eq!(state, before);
        }
        change_request["comment"] = json!("  revise\nexact  ");
        edit(&mut state, &change_request, "changes").unwrap();
        assert_eq!(state["humanReviews"][0]["status"], "changes_requested");
        assert_eq!(
            state["humanReviews"][0]["decision"]["comment"],
            "  revise\nexact  "
        );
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
        state["management"] = json!({"revision":2,"items":[{"kind":"issue","id":"issue","number":1,"title":"Bug","revision":2,"issueType":"bug","body":"Reported","acceptance":"Fix","comments":[]}],"events":[],"receipts":[]});
        std::fs::write(root.join("example.txt"), "submitted").unwrap();
        let args = json!({"request_id":"ask","title":"Review","content":"proposal","attachments":[{"path":"example.txt"}],"item_ids":["issue"]});
        tool(
            &mut state,
            "owner",
            "request_review",
            &args,
            "thread",
            "turn",
            "ask",
        )
        .unwrap();
        let review = &state["humanReviews"][0];
        assert_eq!(review["itemMaterials"][0]["body"], "Reported");
        assert_eq!(review["sourceFiles"][0]["path"], "example.txt");
        let command = json!({"type":"decide_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":"approved","comment":"answer"});
        std::fs::write(root.join("example.txt"), "later").unwrap();
        let reason = edit(&mut state, &command, "changed").unwrap_err();
        assert!(
            reason.contains("submitted") && reason.contains("later"),
            "{reason}"
        );
        std::fs::write(root.join("example.txt"), "submitted").unwrap();
        state["management"]["items"][0]["body"] = json!("Different");
        assert!(edit(&mut state, &command, "changed-issue").is_err());
        state["management"]["items"][0]["body"] = json!("Reported");
        edit(&mut state, &command, "confirmed").unwrap();
        let task = state["tasks"].as_array().unwrap().last().unwrap();
        assert!(task["nativeInput"][1]["text"]
            .as_str()
            .unwrap()
            .contains("example.txt"));
    }

    #[test]
    fn malformed_persisted_material_references_cannot_be_approved_as_empty_materials() {
        let mut state = project();
        tool(
            &mut state,
            "owner",
            "request_review",
            &json!({"request_id":"ask","title":"Review","content":null}),
            "thread",
            "turn",
            "ask",
        )
        .unwrap();
        let review = state["humanReviews"][0].clone();
        let command = json!({"type":"decide_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":"approved","comment":"answer"});
        for field in ["attachments", "sourceFiles", "itemMaterials"] {
            let mut malformed = state.clone();
            malformed["humanReviews"][0][field] = json!({"path":"unverified.md"});
            let before = malformed.clone();
            assert!(
                edit(&mut malformed, &command, "malformed").is_err(),
                "{field}"
            );
            assert_eq!(malformed, before);
        }
    }

    #[test]
    fn numeric_json_submissions_replay_after_javascript_compatible_storage_round_trip() {
        let mut state = project();
        let args: Value = serde_json::from_str(
            r#"{"request_id":"numeric","title":"Numeric","content":{"number":1.0,"zero":-0.0}}"#,
        )
        .unwrap();
        let first = tool(
            &mut state,
            "owner",
            "request_review",
            &args,
            "thread",
            "turn",
            "numeric-1",
        )
        .unwrap();
        state = serde_json::from_str(&javascript_json(&state, false)).unwrap();
        let replay = tool(
            &mut state,
            "owner",
            "request_review",
            &args,
            "thread",
            "turn",
            "numeric-2",
        )
        .unwrap();
        assert_eq!(first, replay);
        assert_eq!(state["humanReviews"].as_array().unwrap().len(), 1);
        assert_eq!(
            state["humanReviews"][0]["content"],
            json!({"number":1,"zero":0})
        );
    }
}
