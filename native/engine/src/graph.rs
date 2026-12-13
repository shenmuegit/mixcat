use serde_json::{json, Value};

type GraphResult<T> = Result<T, Value>;

fn failure(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message})
}

fn invalid(message: &str) -> Value {
    json!({"code":-32602,"message":message})
}

fn list<'a>(state: &'a Value, field: &str) -> &'a [Value] {
    state[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn identifier(value: &Value, limit: usize) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= limit
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

fn remove_field(value: &mut Value, key: &str) {
    if let Some(fields) = value.as_object_mut() {
        fields.remove(key);
    }
}

pub(crate) const COMFY_TOOLS: &[&str] = &[
    "get_comfy_workflow",
    "apply_comfy_workflow",
    "restore_comfy_workflow",
    "inspect_comfy_nodes",
    "run_comfy_workflow",
    "get_comfy_run",
    "stop_comfy_run",
];
const MANAGEMENT_TOOLS: &[&str] = &[
    "search_project_items",
    "get_project_item",
    "update_project_item",
];
const COLLABORATION_TOOLS: &[&str] = &[
    "send_message",
    "get_delivery",
    "read_history",
    "request_review",
    "get_review",
];
const BUSY: &[&str] = &[
    "running",
    "paused",
    "queued",
    "waiting_source",
    "waiting_review",
    "needs_reconciliation",
];

pub fn js_trim(value: &str) -> &str {
    value.trim_matches(|c:char| matches!(c,'\u{0009}'..='\u{000D}'|'\u{0020}'|'\u{00A0}'|'\u{1680}'|'\u{2000}'..='\u{200A}'|'\u{2028}'|'\u{2029}'|'\u{202F}'|'\u{205F}'|'\u{3000}'|'\u{FEFF}'))
}

fn text(value: &Value, name: &str, limit: usize) -> GraphResult<Value> {
    let value = value
        .as_str()
        .filter(|s| {
            !js_trim(s).is_empty() && s.encode_utf16().count() <= limit && !s.contains('\0')
        })
        .ok_or_else(|| invalid(&format!("{name}不能为空，且不能超过 {limit} 个字符。")))?;
    Ok(json!(js_trim(value)))
}

fn position(value: &Value) -> GraphResult<Value> {
    if ![&value["x"], &value["y"]].iter().all(|n| {
        n.as_f64()
            .is_some_and(|n| n.is_finite() && n.abs() < 100000.0)
    }) {
        return Err(invalid("节点位置不正确。"));
    }
    Ok(json!({"x":value["x"],"y":value["y"]}))
}

fn same_number(a: &Value, b: &Value) -> bool {
    a.is_number() && b.is_number() && a.as_f64() == b.as_f64()
}

fn js_number(value: &Value) -> Value {
    let number = match value {
        Value::Number(_) => return value.clone(),
        Value::Bool(value) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Value::String(value) => {
            let s = js_trim(value);
            if s.is_empty() {
                0.0
            } else if let Some((digits, radix)) = s
                .strip_prefix("0x")
                .or_else(|| s.strip_prefix("0X"))
                .map(|digits| (digits, 16))
                .or_else(|| {
                    s.strip_prefix("0b")
                        .or_else(|| s.strip_prefix("0B"))
                        .map(|digits| (digits, 2))
                })
                .or_else(|| {
                    s.strip_prefix("0o")
                        .or_else(|| s.strip_prefix("0O"))
                        .map(|digits| (digits, 8))
                })
            {
                digits
                    .chars()
                    .try_fold(0.0, |value, c| {
                        c.to_digit(radix)
                            .map(|digit| value * radix as f64 + digit as f64)
                    })
                    .unwrap_or(0.0)
            } else {
                s.parse::<f64>().unwrap_or(0.0)
            }
        }
        Value::Array(values) if values.is_empty() => 0.0,
        Value::Array(values) if values.len() == 1 && !values[0].is_boolean() => {
            return js_number(&values[0])
        }
        _ => 0.0,
    };
    serde_json::Number::from_f64(number)
        .map(Value::Number)
        .unwrap_or(json!(0))
}

fn definition(value: &Value) -> GraphResult<Value> {
    if !value.is_object() || !identifier(&value["id"], 100) {
        return Err(invalid("节点标识不正确。"));
    }
    let tools = value["tools"]
        .as_array()
        .ok_or_else(|| invalid("节点工具配置不正确。"))?;
    let mut selected = Vec::new();
    for tool in tools {
        if !tool.as_str().is_some_and(|tool| {
            [
                "get_project_context",
                "handoff",
                "complete_task",
                "update_workflow",
            ]
            .contains(&tool)
                || COLLABORATION_TOOLS.contains(&tool)
                || MANAGEMENT_TOOLS.contains(&tool)
                || COMFY_TOOLS.contains(&tool)
        }) {
            return Err(invalid("节点工具配置不正确。"));
        }
        if !selected.contains(tool) {
            selected.push(tool.clone());
        }
    }
    if !value["instructions"]
        .as_str()
        .is_some_and(|s| !s.contains('\0'))
    {
        return Err(invalid("节点职责必须是文本。"));
    }
    if let Some(plan) = value.get("planId") {
        if !plan.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes().enumerate().all(|(i, c)| {
                    c.is_ascii_alphanumeric() || c == b'_' || i > 0 && (c == b'.' || c == b'-')
                })
        }) {
            return Err(invalid("计划标识只能包含字母、数字、下划线、点和连字符。"));
        }
    }
    let mut next = json!({"id":value["id"],"name":text(&value["name"],"节点名称",80)?,"instructions":value["instructions"],"tools":selected,"resultSchema":{},"position":position(&value["position"])? ,"revision":js_number(&value["revision"])});
    for (field, label) in [("model", "模型"), ("reasoningEffort", "思考强度")] {
        next[field] = if value[field].is_null() || value[field] == "" {
            Value::Null
        } else {
            text(&value[field], label, 200)?
        };
    }
    for (field, key) in [("skills", "path"), ("plugins", "id")] {
        let items = if value[field].is_null() {
            &[][..]
        } else {
            value[field]
                .as_array()
                .map(Vec::as_slice)
                .ok_or_else(|| invalid("节点能力选择不正确。"))?
        };
        let mut selections = Vec::new();
        for item in items {
            if !item["name"]
                .as_str()
                .is_some_and(|s| !js_trim(s).is_empty())
                || !item[key].as_str().is_some_and(|s| !js_trim(s).is_empty())
            {
                return Err(invalid("节点能力选择不正确。"));
            }
            let mut selection = json!({"name":item["name"]});
            selection[key] = item[key].clone();
            selections.push(selection);
        }
        next[field] = json!(selections);
    }
    if let Some(plan) = value.get("planId") {
        next["planId"] = plan.clone();
    }
    Ok(next)
}

fn activity(state: &mut Value, node: Value, message: String) {
    let id = list(state, "activities")
        .last()
        .and_then(|last| last["id"].as_u64())
        .unwrap_or(0)
        + 1;
    if !state["activities"].is_array() {
        state["activities"] = json!([]);
    }
    state["activities"].as_array_mut().unwrap().push(json!({"id":id,"nodeId":node,"taskId":null,"kind":"definition","text":message,"createdAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)}));
}

fn random_id() -> GraphResult<String> {
    crate::registration::id().map_err(|error| failure("STORAGE_UNAVAILABLE", &error))
}

fn save_node(
    state: &mut Value,
    value: &Value,
    actor: Option<&Value>,
    related: Option<&Value>,
    condition: Option<&Value>,
) -> GraphResult<Value> {
    let mut next = definition(value)?;
    let existing = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == next["id"])
        .cloned();
    if state["project"]["template"] != "comfyui"
        && list(&next, "tools").iter().any(|tool| {
            tool.as_str()
                .is_some_and(|tool| COMFY_TOOLS.contains(&tool))
        })
    {
        return Err(failure(
            "PERMISSION_DENIED",
            "Comfy 工具仅适用于 Comfy 项目。",
        ));
    }
    if list(state, "archivedNodes")
        .iter()
        .any(|node| node["id"] == next["id"])
    {
        return Err(failure(
            "TARGET_UNAVAILABLE",
            "该节点标识已删除并保留在历史中，请使用新的节点标识。",
        ));
    }
    if related.is_some_and(|related| {
        existing.is_some()
            || *related == next["id"]
            || !list(state, "nodes")
                .iter()
                .any(|node| node["id"] == *related)
    }) {
        return Err(failure(
            "TARGET_UNAVAILABLE",
            "请选择已有节点来创建新的关联节点。",
        ));
    }
    let condition = condition.cloned().unwrap_or(json!(""));
    if !condition.as_str().is_some_and(|s| !s.contains('\0')) {
        return Err(invalid("关联条件必须是文本。"));
    }
    if list(state, "tasks").iter().any(|task| {
        task["nodeId"] == next["id"] && BUSY.contains(&task["status"].as_str().unwrap_or(""))
    }) {
        return Err(failure(
            "TARGET_UNAVAILABLE",
            "节点仍有活动或待处理任务，请处理完后修改配置。",
        ));
    }
    if existing
        .as_ref()
        .is_some_and(|old| !same_number(&next["revision"], &old["revision"]))
    {
        return Err(failure(
            "REVISION_CONFLICT",
            "节点已被更新，请重新读取后再保存。",
        ));
    }
    if let Some(actor) = actor {
        if existing.is_none() && !same_number(&next["revision"], &json!(0)) {
            return Err(failure("REVISION_CONFLICT", "新节点必须使用 revision 0。"));
        }
        for tool in list(&next, "tools").iter().filter(|tool| {
            !existing
                .as_ref()
                .is_some_and(|old| list(old, "tools").contains(tool))
        }) {
            let name = tool.as_str().unwrap();
            if name == "update_workflow" {
                return Err(failure(
                    "PERMISSION_DENIED",
                    "Agent 不能给其他节点授予流程修改权限。",
                ));
            }
            if (COLLABORATION_TOOLS.contains(&name)
                || MANAGEMENT_TOOLS.contains(&name)
                || COMFY_TOOLS.contains(&name))
                && !list(actor, "tools").contains(tool)
            {
                return Err(failure(
                    "PERMISSION_DENIED",
                    "Agent 只能委派自己已获准使用的新协作工具。",
                ));
            }
        }
    }
    if let Some(old) = &existing {
        next["position"] = old["position"].clone();
    }
    next["revision"] = json!(
        existing
            .as_ref()
            .and_then(|old| old["revision"].as_u64())
            .unwrap_or(0)
            + 1
    );
    next["threads"] = existing
        .as_ref()
        .map(|old| old["threads"].clone())
        .filter(|v| !v.is_null())
        .unwrap_or(json!({}));
    next["status"] = existing
        .as_ref()
        .map(|old| old["status"].clone())
        .filter(|v| !v.is_null())
        .unwrap_or(json!("idle"));
    if let Some(index) = list(state, "nodes")
        .iter()
        .position(|node| node["id"] == next["id"])
    {
        state["nodes"][index] = next.clone();
    } else {
        state["nodes"]
            .as_array_mut()
            .ok_or_else(|| invalid("节点数据不正确。"))?
            .push(next.clone());
    }
    if let Some(related) = related {
        save_edge(
            state,
            &json!({"id":random_id()?,"sourceNodeId":related,"targetNodeId":next["id"],"condition":condition,"revision":0}),
        )?;
    }
    activity(
        state,
        next["id"].clone(),
        format!(
            "{}节点「{}」",
            if existing.is_some() {
                "更新"
            } else {
                "创建"
            },
            next["name"].as_str().unwrap_or("")
        ),
    );
    Ok(next)
}

fn save_edge(state: &mut Value, edge: &Value) -> GraphResult<Value> {
    if !identifier(&edge["id"], 100)
        || !list(state, "nodes")
            .iter()
            .any(|node| node["id"] == edge["sourceNodeId"])
        || !list(state, "nodes")
            .iter()
            .any(|node| node["id"] == edge["targetNodeId"])
        || edge["sourceNodeId"] == edge["targetNodeId"]
        || !edge["condition"]
            .as_str()
            .is_some_and(|s| !s.contains('\0'))
    {
        return Err(invalid("关联边配置不正确。"));
    }
    let existing = list(state, "edges")
        .iter()
        .position(|item| item["id"] == edge["id"]);
    let revision = existing
        .map(|index| state["edges"][index]["revision"].clone())
        .unwrap_or(json!(0));
    if !same_number(&edge["revision"], &revision) {
        return Err(failure(
            "REVISION_CONFLICT",
            "关联条件已更新，请重新读取后保存；新边必须使用 revision 0。",
        ));
    }
    let next = json!({"id":edge["id"],"sourceNodeId":edge["sourceNodeId"],"targetNodeId":edge["targetNodeId"],"condition":edge["condition"],"revision":revision.as_u64().unwrap_or(0)+1});
    if let Some(index) = existing {
        if state["edges"][index]["sourceNodeId"] != next["sourceNodeId"]
            || state["edges"][index]["targetNodeId"] != next["targetNodeId"]
        {
            remove_field(&mut state["edgeLayouts"], edge["id"].as_str().unwrap());
        }
        state["edges"][index] = next.clone();
    } else {
        if !state["edges"].is_array() {
            state["edges"] = json!([]);
        }
        state["edges"].as_array_mut().unwrap().push(next.clone());
    }
    Ok(next)
}

fn safe_revision(value: &Value, minimum: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|v| v >= minimum && v <= 9007199254740991.0 && v.fract() == 0.0)
}

fn save_group(state: &mut Value, group: &Value) -> GraphResult<Value> {
    let members = list(group, "nodeIds");
    if !identifier(&group["id"], 100)
        || members.is_empty()
        || members.iter().enumerate().any(|(i, id)| {
            !id.is_string()
                || members[..i].contains(id)
                || !list(state, "nodes").iter().any(|node| node["id"] == *id)
        })
        || !members.contains(&group["coordinatorNodeId"])
    {
        return Err(invalid(
            "分组必须包含本项目的有效节点，成员不能重复，协调节点必须属于分组。",
        ));
    }
    let existing = list(state, "groups")
        .iter()
        .position(|item| item["id"] == group["id"]);
    let revision = existing
        .map(|i| state["groups"][i]["revision"].clone())
        .unwrap_or(json!(0));
    if !safe_revision(&group["revision"], 0.0) || !same_number(&revision, &group["revision"]) {
        return Err(failure(
            "REVISION_CONFLICT",
            "分组已更新，请重新读取后保存；新分组必须使用 revision 0。",
        ));
    }
    if list(state, "groups").iter().any(|other| {
        other["id"] != group["id"] && list(other, "nodeIds").iter().any(|id| members.contains(id))
    }) {
        return Err(invalid("节点只能属于一个分组，请先从原分组移除。"));
    }
    let next = json!({"id":group["id"],"name":text(&group["name"],"分组名称",80)?,"nodeIds":members,"coordinatorNodeId":group["coordinatorNodeId"],"revision":revision.as_u64().unwrap_or(0)+1});
    if let Some(index) = existing {
        state["groups"][index] = next.clone();
    } else {
        if !state["groups"].is_array() {
            state["groups"] = json!([]);
        }
        state["groups"].as_array_mut().unwrap().push(next.clone());
    }
    activity(
        state,
        Value::Null,
        format!(
            "{}分组「{}」",
            if existing.is_some() {
                "更新"
            } else {
                "创建"
            },
            next["name"].as_str().unwrap_or("")
        ),
    );
    Ok(next)
}

fn delete_group(state: &mut Value, id: &Value, revision: &Value) -> GraphResult<()> {
    let group = list(state, "groups")
        .iter()
        .find(|group| group["id"] == *id)
        .cloned()
        .ok_or_else(|| failure("TARGET_UNAVAILABLE", "分组不存在或已经删除。"))?;
    if !same_number(revision, &group["revision"]) {
        return Err(failure(
            "REVISION_CONFLICT",
            "分组已更新，请重新读取后删除。",
        ));
    }
    state["groups"]
        .as_array_mut()
        .unwrap()
        .retain(|group| group["id"] != *id);
    activity(
        state,
        Value::Null,
        format!("解除分组「{}」", group["name"].as_str().unwrap_or("")),
    );
    Ok(())
}

fn edge_layout(value: &Value) -> GraphResult<Value> {
    if !safe_revision(&value["revision"], 0.0) {
        return Err(invalid("连线布局版本不正确。"));
    }
    let mut next = json!({"revision":value["revision"]});
    if let Some(bends) = value.get("bends") {
        if !bends.as_array().is_some_and(|points| points.len() <= 128) {
            return Err(invalid("连线折点不正确，最多支持 128 个折点。"));
        }
    }
    if let Some(route) = value.get("route") {
        if !route["points"]
            .as_array()
            .is_some_and(|points| (2..=128).contains(&points.len()))
            || value.get("source").is_none_or(Value::is_null)
            || value.get("target").is_none_or(Value::is_null)
        {
            return Err(invalid("自动连线走线不正确。"));
        }
        let points = list(route, "points")
            .iter()
            .map(position)
            .collect::<GraphResult<Vec<_>>>()?;
        let label = position(&route["label"])?;
        if points.windows(2).any(|p| {
            (p[1]["x"].as_f64().unwrap() - p[0]["x"].as_f64().unwrap()).abs() > 0.01
                && (p[1]["y"].as_f64().unwrap() - p[0]["y"].as_f64().unwrap()).abs() > 0.01
        }) {
            return Err(invalid("自动连线必须使用正交走线。"));
        }
        next["route"] = json!({"points":points,"label":label});
    } else if let Some(offset) = value.get("controlOffset") {
        next["controlOffset"] = position(offset)?;
    } else if !list(value, "bends").is_empty() {
        next["bends"] = json!(list(value, "bends")
            .iter()
            .map(position)
            .collect::<GraphResult<Vec<_>>>()?);
    }
    for field in ["source", "target"] {
        if let Some(anchor) = value.get(field) {
            if !anchor["side"]
                .as_str()
                .is_some_and(|side| ["top", "right", "bottom", "left"].contains(&side))
                || !anchor["offset"]
                    .as_f64()
                    .is_some_and(|offset| offset.is_finite() && (0.0..=1.0).contains(&offset))
            {
                return Err(invalid("连线连接点不正确。"));
            }
            next[field] = json!({"side":anchor["side"],"offset":anchor["offset"]});
        }
    }
    Ok(next)
}

fn save_edge_layout(state: &mut Value, id: &Value, value: &Value) -> GraphResult<()> {
    let mut layout = edge_layout(value)?;
    if !list(state, "edges").iter().any(|edge| edge["id"] == *id) {
        return Err(invalid("关联边不存在或已经删除。"));
    }
    let key = id
        .as_str()
        .ok_or_else(|| invalid("关联边不存在或已经删除。"))?;
    let revision = state["edgeLayouts"][key]
        .get("revision")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(json!(0));
    if !same_number(&layout["revision"], &revision) {
        return Err(failure(
            "REVISION_CONFLICT",
            "连线布局已更新，请重新读取后调整。",
        ));
    }
    layout["revision"] = json!(revision.as_f64().unwrap_or(0.0) as u64 + 1);
    if !state["edgeLayouts"].is_object() {
        state["edgeLayouts"] = json!({});
    }
    state["edgeLayouts"][key] = layout;
    Ok(())
}

fn move_nodes(state: &mut Value, command: &Value) -> GraphResult<()> {
    let items = command["positions"]
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or_else(|| invalid("请提供要整理的节点位置。"))?;
    let mut positions = std::collections::HashMap::new();
    for item in items {
        let key = item["nodeId"]
            .as_str()
            .ok_or_else(|| invalid("整理包含不存在或重复的节点。"))?;
        if positions.contains_key(key) || !list(state, "nodes").iter().any(|node| node["id"] == key)
        {
            return Err(invalid("整理包含不存在或重复的节点。"));
        }
        positions.insert(key.to_owned(), position(&item["position"])?);
    }
    let mut layouts = serde_json::Map::new();
    if let Some(items) = command.get("edgeLayouts") {
        let items = items
            .as_array()
            .filter(|items| {
                items.len() == list(state, "edges").len()
                    && positions.len() == list(state, "nodes").len()
            })
            .ok_or_else(|| failure("REVISION_CONFLICT", "工作流已变化，请重新整理。"))?;
        for item in items {
            let edge = list(state, "edges")
                .iter()
                .find(|edge| edge["id"] == item["edgeId"]);
            if edge.is_none_or(|edge| !same_number(&edge["revision"], &item["edgeRevision"]))
                || item["edgeId"]
                    .as_str()
                    .is_none_or(|key| layouts.contains_key(key))
            {
                return Err(failure("REVISION_CONFLICT", "关联边已变化，请重新整理。"));
            }
            let key = item["edgeId"].as_str().unwrap();
            let mut layout = edge_layout(&item["layout"])?;
            let revision = state["edgeLayouts"]
                .get(key)
                .map(|value| value["revision"].clone())
                .unwrap_or(json!(0));
            if !same_number(&revision, &layout["revision"]) {
                return Err(failure("REVISION_CONFLICT", "连线布局已更新，请重新整理。"));
            }
            layout["revision"] = json!(revision.as_f64().unwrap_or(0.0) as u64 + 1);
            layouts.insert(key.to_owned(), layout);
        }
    }
    for node in state["nodes"]
        .as_array_mut()
        .ok_or_else(|| invalid("节点数据不正确。"))?
    {
        if let Some(point) = node["id"].as_str().and_then(|key| positions.get(key)) {
            node["position"] = point.clone();
        }
    }
    if command.get("edgeLayouts").is_some() {
        if !state["edgeLayouts"].is_object() {
            state["edgeLayouts"] = json!({});
        }
        state["edgeLayouts"]
            .as_object_mut()
            .unwrap()
            .extend(layouts);
    }
    Ok(())
}

fn delete_node(state: &mut Value, id: &Value) -> GraphResult<()> {
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == *id)
        .cloned()
        .ok_or_else(|| invalid("节点不存在或已经删除。"))?;
    if list(state, "groups")
        .iter()
        .any(|group| group["coordinatorNodeId"] == *id)
    {
        return Err(invalid(
            "节点仍是分组协调节点，请先更换协调节点或解除分组。",
        ));
    }
    if list(&state["reviewPolicy"], "checkpoints")
        .iter()
        .any(|point| point["ownerNodeId"] == *id || list(point, "requiredForNodeIds").contains(id))
        || list(state, "humanReviews")
            .iter()
            .any(|review| review["nodeId"] == *id && review["status"] == "pending")
    {
        return Err(invalid(
            "节点仍有关联的核对约束或待回答事项，请先处理后再删除。",
        ));
    }
    if list(state, "tasks")
        .iter()
        .any(|task| task["nodeId"] == *id && BUSY.contains(&task["status"].as_str().unwrap_or("")))
        || list(state, "requests").iter().any(|request| {
            request["nodeId"] == *id && request["projectId"] == state["project"]["id"]
        })
    {
        return Err(invalid(
            "节点仍有未完成任务或待回应请求，请先停止任务或核对执行结果后再删除。",
        ));
    }
    if !state["archivedNodes"].is_array() {
        state["archivedNodes"] = json!([]);
    }
    let threads = if node["threads"].is_object() {
        node["threads"].clone()
    } else {
        json!({})
    };
    state["archivedNodes"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":node["id"],"name":node["name"],"threads":threads}));
    state["nodes"]
        .as_array_mut()
        .unwrap()
        .retain(|node| node["id"] != *id);
    if let Some(groups) = state["groups"].as_array_mut() {
        for group in groups {
            if list(group, "nodeIds").contains(id) {
                group["nodeIds"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|member| member != id);
                group["revision"] = json!(group["revision"].as_f64().unwrap_or(0.0) as u64 + 1);
            }
        }
    }
    if let Some(edges) = state["edges"].as_array_mut() {
        edges.retain(|edge| edge["sourceNodeId"] != *id && edge["targetNodeId"] != *id);
    }
    let edge_ids = list(state, "edges")
        .iter()
        .filter_map(|edge| edge["id"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    if let Some(layouts) = state["edgeLayouts"].as_object_mut() {
        layouts.retain(|key, _| edge_ids.contains(key));
    }
    if let Some(paused) = state["pauseSnapshot"].as_array_mut() {
        paused.retain(|node| node != id);
    }
    activity(
        state,
        id.clone(),
        format!(
            "删除节点「{}」，会话和任务历史已保留。",
            node["name"].as_str().unwrap_or("")
        ),
    );
    Ok(())
}

pub fn edit(state: &mut Value, command: &Value) -> Result<(), String> {
    if command["type"] == "delete_node" {
        return delete_node(state, &command["nodeId"])
            .map_err(|e| e["message"].as_str().unwrap_or("图编辑失败。").to_owned());
    }
    if command["type"] == "delete_edge" {
        let id = &command["edgeId"];
        if let Some(edges) = state["edges"].as_array_mut() {
            edges.retain(|edge| edge["id"] != *id);
        }
        if let Some(key) = id.as_str() {
            remove_field(&mut state["edgeLayouts"], key);
        }
        return Ok(());
    }
    if command["type"] == "move_nodes" {
        return move_nodes(state, command)
            .map_err(|e| e["message"].as_str().unwrap_or("图编辑失败。").to_owned());
    }
    if command["type"] == "save_edge_layout" {
        return save_edge_layout(state, &command["edgeId"], &command["layout"])
            .map_err(|e| e["message"].as_str().unwrap_or("图编辑失败。").to_owned());
    }
    if command["type"] == "move_node" {
        let index = list(state, "nodes")
            .iter()
            .position(|node| node["id"] == command["nodeId"])
            .ok_or("目标节点不存在。")?;
        let point = position(&command["position"]).map_err(|e| {
            e["message"]
                .as_str()
                .unwrap_or("节点位置不正确。")
                .to_owned()
        })?;
        state["nodes"][index]["position"] = point;
        return Ok(());
    }
    if command["type"] == "delete_group" {
        return delete_group(state, &command["groupId"], &command["revision"])
            .map_err(|e| e["message"].as_str().unwrap_or("图编辑失败。").to_owned());
    }
    if command["type"] == "save_group" {
        return save_group(state, &command["group"])
            .map(|_| ())
            .map_err(|e| e["message"].as_str().unwrap_or("图编辑失败。").to_owned());
    }
    if command["type"] == "save_node" {
        let mut draft = state.clone();
        save_node(
            &mut draft,
            &command["node"],
            None,
            command.get("relatedTo"),
            command.get("condition"),
        )
        .map_err(|e| e["message"].as_str().unwrap_or("图编辑失败。").to_owned())?;
        *state = draft;
        return Ok(());
    }
    if command["type"] == "save_edge" {
        return save_edge(state, &command["edge"])
            .map(|_| ())
            .map_err(|error| {
                error["message"]
                    .as_str()
                    .unwrap_or("图编辑失败。")
                    .to_owned()
            });
    }
    Err("不支持的图编辑操作。".into())
}

fn normalize_zero(value: &mut Value) {
    match value {
        Value::Number(n) if n.as_f64() == Some(0.0) => *value = json!(0),
        Value::Array(items) => items.iter_mut().for_each(normalize_zero),
        Value::Object(fields) => fields.values_mut().for_each(normalize_zero),
        _ => {}
    }
}

fn parse_edit(value: &Value) -> GraphResult<Value> {
    if !identifier(&value["request_id"], 128) {
        return Err(invalid("工作流请求编号不正确。"));
    }
    let keys: &[&str] = match value["operation"].as_str() {
        Some("save_node") => &["operation", "request_id", "node", "related_to", "condition"],
        Some("save_edge") => &["operation", "request_id", "edge"],
        Some("save_group") => &["operation", "request_id", "group"],
        Some("delete_group") => &["operation", "request_id", "groupId", "revision"],
        _ => return Err(invalid("工作流操作或字段不正确。")),
    };
    if !value
        .as_object()
        .is_some_and(|fields| fields.keys().all(|key| keys.contains(&key.as_str())))
    {
        return Err(invalid("工作流操作或字段不正确。"));
    }
    if value["operation"] == "delete_group" {
        if !identifier(&value["groupId"], 100) || !safe_revision(&value["revision"], 1.0) {
            return Err(invalid("请提供分组标识及正整数 revision。"));
        }
    } else {
        let item = if value["operation"] == "save_node" {
            &value["node"]
        } else if value["operation"] == "save_edge" {
            &value["edge"]
        } else {
            &value["group"]
        };
        if !item.is_object() || !safe_revision(&item["revision"], 0.0) {
            return Err(invalid("请提供节点、边或分组及非负整数 revision。"));
        }
        if value
            .get("related_to")
            .is_some_and(|related| !identifier(related, 100))
        {
            return Err(invalid("关联来源节点标识不正确。"));
        }
        if value
            .get("condition")
            .is_some_and(|condition| !condition.as_str().is_some_and(|s| !s.contains('\0')))
        {
            return Err(invalid("关联条件必须是文本。"));
        }
    }
    let mut result = value.clone();
    normalize_zero(&mut result);
    Ok(result)
}

fn same_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(_), Value::Number(_)) => same_number(a, b),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same_json(a, b)))
        }
        _ => a == b,
    }
}

fn call_matches(value: &Value, thread: &str, turn: &str, call: &str) -> bool {
    value["threadId"] == thread && value["turnId"] == turn && value["callId"] == call
}

fn has_call(value: &Value, thread: &str, turn: &str, call: &str) -> bool {
    call_matches(value, thread, turn, call)
        || list(value, "replayCalls")
            .iter()
            .any(|value| call_matches(value, thread, turn, call))
}

fn workflow_replay(
    state: &mut Value,
    source: &str,
    input: &Value,
    thread: &str,
    turn: &str,
    call: &str,
) -> GraphResult<Option<Value>> {
    let receipts = list(state, "workflowReceipts");
    if receipts.iter().any(|item| {
        item["nodeId"] == source
            && has_call(item, thread, turn, call)
            && item["request"]["request_id"] != input["request_id"]
    }) {
        return Err(failure(
            "REQUEST_CONFLICT",
            "同一次原生调用不能更换请求编号。",
        ));
    }
    let Some(index) = receipts.iter().position(|item| {
        item["nodeId"] == source && item["request"]["request_id"] == input["request_id"]
    }) else {
        return Ok(None);
    };
    if !same_json(&receipts[index]["request"], input) {
        return Err(failure(
            "REQUEST_CONFLICT",
            "请求编号已经用于不同工作流变更。",
        ));
    }
    let receipt = receipts[index]["receipt"].clone();
    if !has_call(&receipts[index], thread, turn, call) {
        let stored = &mut state["workflowReceipts"][index];
        if !stored["replayCalls"].is_array() {
            stored["replayCalls"] = json!([]);
        }
        stored["replayCalls"]
            .as_array_mut()
            .unwrap()
            .push(json!({"threadId":thread,"turnId":turn,"callId":call}));
    }
    Ok(Some(receipt))
}

fn agent_edit(
    state: &mut Value,
    source: &str,
    args: &Value,
    thread: &str,
    turn: &str,
    call: &str,
) -> GraphResult<Value> {
    let actor = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == source)
        .cloned()
        .ok_or_else(|| failure("PERMISSION_DENIED", "MCP 身份无效或已撤销。"))?;
    if !list(&actor, "tools").contains(&json!("update_workflow")) {
        return Err(failure(
            "PERMISSION_DENIED",
            "当前节点没有调用这个工具的权限。",
        ));
    }
    let input = if args.get("operation").is_some() {
        Some(parse_edit(args)?)
    } else {
        None
    };
    let index = crate::delivery::source_index(state, source, thread, turn)?;
    if call.is_empty() {
        return Err(failure(
            "PERMISSION_DENIED",
            "写入需要原生会话、轮次和调用标识。",
        ));
    }
    if let Some(input) = &input {
        if let Some(receipt) = workflow_replay(state, source, input, thread, turn, call)? {
            return Ok(receipt);
        }
    }
    let task = &state["tasks"][index];
    if task["status"] != "running"
        || task["turnId"] != turn
        || !task["terminal"].is_null()
        || task["pauseRequested"] == true
        || task["stopRequested"] == true
        || state["stopRequested"] == true
        || !["starting", "running", "resuming"].contains(&actor["status"].as_str().unwrap_or(""))
    {
        return Err(failure(
            "SOURCE_NOT_ACTIVE",
            "来源任务已结束、提交终结动作或正在暂停或停止。",
        ));
    }
    let Some(input) = input else {
        if list(&args["node"], "tools").iter().any(|tool| {
            tool.as_str().is_some_and(|name| {
                name == "update_workflow"
                    || COLLABORATION_TOOLS.contains(&name)
                    || MANAGEMENT_TOOLS.contains(&name)
                    || COMFY_TOOLS.contains(&name)
            })
        }) {
            return Err(invalid(
                "Agent 不能通过旧参数授予流程修改权限或新的协作工具。",
            ));
        }
        let node = save_node(state, &args["node"], None, None, None)?;
        return Ok(json!({"nodeId":node["id"],"revision":node["revision"]}));
    };
    let mut receipt =
        json!({"accepted":true,"request_id":input["request_id"],"operation":input["operation"]});
    if input["operation"] == "save_node" {
        let mut node = save_node(
            state,
            &input["node"],
            Some(&actor),
            input.get("related_to"),
            input.get("condition"),
        )?;
        remove_field(&mut node, "threads");
        remove_field(&mut node, "status");
        receipt["node"] = node;
    } else if input["operation"] == "save_edge" {
        receipt["edge"] = save_edge(state, &input["edge"])?;
    } else if input["operation"] == "save_group" {
        receipt["group"] = save_group(state, &input["group"])?;
    } else {
        delete_group(state, &input["groupId"], &input["revision"])?;
        receipt["groupId"] = input["groupId"].clone();
        receipt["revision"] = input["revision"].clone();
    }
    if !state["workflowReceipts"].is_array() {
        state["workflowReceipts"] = json!([]);
    }
    state["workflowReceipts"].as_array_mut().unwrap().push(json!({"receipt":receipt,"nodeId":source,"request":input,"threadId":thread,"turnId":turn,"callId":call}));
    Ok(receipt)
}

pub fn edit_from_agent(
    state: &mut Value,
    source: &str,
    args: &Value,
    thread: &str,
    turn: &str,
    call: &str,
) -> Result<Value, Value> {
    let mut draft = state.clone();
    let receipt = agent_edit(&mut draft, source, args, thread, turn, call)?;
    *state = draft;
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Value {
        json!({
            "project":{"id":"project","template":"blank","mode":"codex"},
            "nodes":[
                {"id":"plan","name":"规划","instructions":"规划目标","tools":["get_project_context","update_workflow","send_message","get_delivery"],"resultSchema":{},"position":{"x":20,"y":40},"revision":2,"threads":{"codex":"thread-plan"},"status":"running"},
                {"id":"implement","name":"实现","instructions":"实现目标","tools":["get_project_context"],"resultSchema":{},"position":{"x":300,"y":40},"revision":1,"threads":{"codex":"thread-implement"},"status":"idle"},
                {"id":"review","name":"审查","instructions":"审查成果","tools":[],"resultSchema":{},"position":{"x":600,"y":40},"revision":1,"threads":{},"status":"idle"}
            ],
            "edges":[],"edgeLayouts":{},"groups":[],"tasks":[],"archivedNodes":[],
            "activities":[],"humanReviews":[],"reviewPolicy":{"revision":1,"checkpoints":[]},
            "workflowReceipts":[],"conversation":[]
        })
    }

    #[test]
    fn user_can_save_a_directed_condition_edge() {
        let mut state = state();
        edit(&mut state, &json!({"type":"save_edge","edge":{"id":"plan-implement","sourceNodeId":"plan","targetNodeId":"implement","condition":"目标已确认","revision":0,"unexpected":"discard"}})).unwrap();
        assert_eq!(
            state["edges"],
            json!([{"id":"plan-implement","sourceNodeId":"plan","targetNodeId":"implement","condition":"目标已确认","revision":1}])
        );
    }

    #[test]
    fn edge_edits_reject_stale_or_foreign_endpoints_and_invalidate_rewired_layout() {
        let mut state = state();
        let edge = json!({"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"完成后","revision":0});
        edit(&mut state, &json!({"type":"save_edge","edge":edge})).unwrap();
        state["edgeLayouts"]["edge"] = json!({"revision":4,"controlOffset":{"x":5,"y":8}});
        for changes in [
            json!({"revision":0}),
            json!({"revision":1,"targetNodeId":"absent"}),
            json!({"revision":1,"targetNodeId":"plan"}),
            json!({"revision":1,"id":"bad id"}),
            json!({"revision":1,"condition":"bad\0condition"}),
        ] {
            let mut invalid = edge.clone();
            invalid
                .as_object_mut()
                .unwrap()
                .extend(changes.as_object().unwrap().clone());
            let before = state.clone();
            assert!(edit(&mut state, &json!({"type":"save_edge","edge":invalid})).is_err());
            assert_eq!(state, before);
        }
        let mut rewired = edge.clone();
        rewired["revision"] = json!(1);
        rewired["targetNodeId"] = json!("review");
        rewired["condition"] = json!("审查时");
        edit(&mut state, &json!({"type":"save_edge","edge":rewired})).unwrap();
        assert_eq!(state["edges"].as_array().unwrap().len(), 1);
        assert_eq!(state["edges"][0]["revision"], 2);
        assert!(state["edgeLayouts"]["edge"].is_null());
    }

    #[test]
    fn node_saves_normalize_configuration_preserve_sessions_and_create_related_edges() {
        let mut state = state();
        let mut node = state["nodes"][1].clone();
        node["name"] = json!("  新职责  ");
        node["model"] = json!("  chosen-model ");
        node["tools"] = json!(["get_project_context", "send_message", "send_message"]);
        node["position"] = json!({"x":999,"y":999});
        node["resultSchema"] = json!({"type":"object"});
        node["planId"] = json!("plan.v2");
        edit(&mut state, &json!({"type":"save_node","node":node})).unwrap();
        let saved = &state["nodes"][1];
        assert_eq!(saved["name"], "新职责");
        assert_eq!(saved["model"], "chosen-model");
        assert_eq!(
            saved["tools"],
            json!(["get_project_context", "send_message"])
        );
        assert_eq!(saved["position"], json!({"x":300,"y":40}));
        assert_eq!(saved["threads"], json!({"codex":"thread-implement"}));
        assert_eq!(saved["status"], "idle");
        assert_eq!(saved["revision"], 2);
        assert_eq!(saved["resultSchema"], json!({}));
        let mut added = saved.clone();
        added["id"] = json!("new-node");
        added["revision"] = json!(15);
        added["position"] = json!({"x":900,"y":120});
        edit(
            &mut state,
            &json!({"type":"save_node","node":added,"relatedTo":"plan","condition":"需要协作时"}),
        )
        .unwrap();
        assert_eq!(state["nodes"][3]["revision"], 1);
        assert_eq!(state["nodes"][3]["threads"], json!({}));
        assert_eq!(state["nodes"][3]["position"], json!({"x":900,"y":120}));
        assert_eq!(state["edges"][0]["sourceNodeId"], "plan");
        assert_eq!(state["edges"][0]["targetNodeId"], "new-node");
        assert_eq!(state["edges"][0]["condition"], "需要协作时");
        let before = state.clone();
        assert!(edit(&mut state, &json!({"type":"save_node","node":node})).is_err());
        assert_eq!(state, before);
    }

    #[test]
    fn groups_save_revisions_and_reject_overlapping_or_invalid_members() {
        let mut state = state();
        let mut group = json!({"id":"definition","name":" 产品定义 ","nodeIds":["plan","implement"],"coordinatorNodeId":"plan","revision":0});
        edit(&mut state, &json!({"type":"save_group","group":group})).unwrap();
        assert_eq!(
            state["groups"],
            json!([{"id":"definition","name":"产品定义","nodeIds":["plan","implement"],"coordinatorNodeId":"plan","revision":1}])
        );
        let before = state.clone();
        for changes in [
            json!({"revision":0}),
            json!({"revision":1.5}),
            json!({"revision":1,"nodeIds":["plan","plan"]}),
            json!({"revision":1,"nodeIds":["absent"]}),
            json!({"revision":1,"coordinatorNodeId":"review"}),
            json!({"revision":1,"name":" "}),
            json!({"id":"overlap","revision":0}),
        ] {
            let mut invalid = group.clone();
            invalid
                .as_object_mut()
                .unwrap()
                .extend(changes.as_object().unwrap().clone());
            assert!(edit(&mut state, &json!({"type":"save_group","group":invalid})).is_err());
            assert_eq!(state, before);
        }
        group["revision"] = json!(1);
        group["coordinatorNodeId"] = json!("implement");
        edit(&mut state, &json!({"type":"save_group","group":group})).unwrap();
        assert_eq!(state["groups"][0]["revision"], 2);
        assert_eq!(state["groups"][0]["coordinatorNodeId"], "implement");
    }

    #[test]
    fn deleting_a_group_requires_its_current_revision() {
        let mut state = state();
        state["groups"] = json!([{"id":"group","name":"产品定义","nodeIds":["plan"],"coordinatorNodeId":"plan","revision":3}]);
        let before = state.clone();
        assert!(edit(
            &mut state,
            &json!({"type":"delete_group","groupId":"group","revision":2})
        )
        .is_err());
        assert_eq!(state, before);
        edit(
            &mut state,
            &json!({"type":"delete_group","groupId":"group","revision":3}),
        )
        .unwrap();
        assert_eq!(state["groups"], json!([]));
        assert_eq!(state["nodes"], before["nodes"]);
        assert!(edit(
            &mut state,
            &json!({"type":"delete_group","groupId":"group","revision":3})
        )
        .is_err());
    }

    #[test]
    fn moving_a_node_changes_position_without_changing_its_definition_revision() {
        let mut state = state();
        let before = state["nodes"][1].clone();
        edit(&mut state,&json!({"type":"move_node","nodeId":"implement","position":{"x":-50,"y":123,"extra":true}})).unwrap();
        assert_eq!(state["nodes"][1]["position"], json!({"x":-50,"y":123}));
        assert_eq!(state["nodes"][1]["revision"], before["revision"]);
        assert_eq!(state["nodes"][1]["threads"], before["threads"]);
        let before = state.clone();
        for command in [
            json!({"type":"move_node","nodeId":"absent","position":{"x":0,"y":0}}),
            json!({"type":"move_node","nodeId":"implement","position":{"x":100000,"y":0}}),
            json!({"type":"move_node","nodeId":"implement","position":{"x":"1","y":0}}),
        ] {
            assert!(edit(&mut state, &command).is_err());
            assert_eq!(state, before);
        }
    }

    #[test]
    fn edge_layouts_validate_orthogonal_routes_and_use_separate_versions() {
        let mut state = state();
        state["edges"] = json!([{"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"继续","revision":8}]);
        let layout = json!({"revision":0,"source":{"side":"right","offset":0.5,"extra":1},"target":{"side":"left","offset":0.1},"route":{"points":[{"x":0,"y":0},{"x":100,"y":0},{"x":100,"y":50}],"label":{"x":40,"y":0}},"controlOffset":{"x":40,"y":50},"bends":[{"x":10,"y":0}]});
        edit(
            &mut state,
            &json!({"type":"save_edge_layout","edgeId":"edge","layout":layout}),
        )
        .unwrap();
        assert_eq!(
            state["edgeLayouts"]["edge"],
            json!({"revision":1,"source":{"side":"right","offset":0.5},"target":{"side":"left","offset":0.1},"route":{"points":[{"x":0,"y":0},{"x":100,"y":0},{"x":100,"y":50}],"label":{"x":40,"y":0}}})
        );
        assert_eq!(state["edges"][0]["revision"], 8);
        let before = state.clone();
        for layout in [
            layout,
            json!({"revision":1,"source":{"side":"right","offset":1.1}}),
            json!({"revision":1,"source":{"side":"right","offset":0.5},"target":{"side":"left","offset":0.5},"route":{"points":[{"x":0,"y":0},{"x":1,"y":1}],"label":{"x":0,"y":0}}}),
            json!({"revision":1,"bends":[{"x":100000,"y":0}]}),
        ] {
            assert!(edit(
                &mut state,
                &json!({"type":"save_edge_layout","edgeId":"edge","layout":layout})
            )
            .is_err());
            assert_eq!(state, before);
        }
        edit(&mut state,&json!({"type":"save_edge_layout","edgeId":"edge","layout":{"revision":1,"controlOffset":{"x":5,"y":6},"bends":[{"x":1,"y":2}]}})).unwrap();
        assert_eq!(
            state["edgeLayouts"]["edge"],
            json!({"revision":2,"controlOffset":{"x":5,"y":6}})
        );
    }

    #[test]
    fn arrangement_commits_all_positions_and_layouts_only_for_the_current_graph() {
        let mut state = state();
        state["edges"] = json!([{"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"继续","revision":3}]);
        let positions = json!([{"nodeId":"plan","position":{"x":30,"y":50}},{"nodeId":"implement","position":{"x":330,"y":50}},{"nodeId":"review","position":{"x":630,"y":50}}]);
        let layouts = json!([{"edgeId":"edge","edgeRevision":3,"layout":{"revision":0,"bends":[{"x":80,"y":50}]}}]);
        edit(
            &mut state,
            &json!({"type":"move_nodes","positions":positions,"edgeLayouts":layouts}),
        )
        .unwrap();
        assert_eq!(state["nodes"][0]["position"], json!({"x":30,"y":50}));
        assert_eq!(state["nodes"][2]["position"], json!({"x":630,"y":50}));
        assert_eq!(
            state["edgeLayouts"]["edge"],
            json!({"revision":1,"bends":[{"x":80,"y":50}]})
        );
        let before = state.clone();
        for command in [
            json!({"type":"move_nodes","positions":positions,"edgeLayouts":layouts}),
            json!({"type":"move_nodes","positions":positions,"edgeLayouts":[]}),
            json!({"type":"move_nodes","positions":[{"nodeId":"plan","position":{"x":1,"y":2}},{"nodeId":"plan","position":{"x":3,"y":4}}]}),
            json!({"type":"move_nodes","positions":[{"nodeId":"plan","position":{"x":1,"y":2}},{"nodeId":"review","position":{"x":100000,"y":4}}]}),
        ] {
            assert!(edit(&mut state, &command).is_err());
            assert_eq!(state, before);
        }
        edit(
            &mut state,
            &json!({"type":"move_nodes","positions":[{"nodeId":"plan","position":{"x":9,"y":12}}]}),
        )
        .unwrap();
        assert_eq!(state["nodes"][0]["position"], json!({"x":9,"y":12}));
        assert_eq!(state["edgeLayouts"], before["edgeLayouts"]);
    }

    #[test]
    fn deleting_an_edge_removes_its_layout_and_repeated_deletion_is_safe() {
        let mut state = state();
        state["edges"] = json!([{"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"继续","revision":3}]);
        state["edgeLayouts"]["edge"] = json!({"revision":8});
        edit(&mut state, &json!({"type":"delete_edge","edgeId":"edge"})).unwrap();
        assert_eq!(state["edges"], json!([]));
        assert_eq!(state["edgeLayouts"], json!({}));
        edit(&mut state, &json!({"type":"delete_edge","edgeId":"edge"})).unwrap();
        assert_eq!(state["edges"], json!([]));
    }

    #[test]
    fn node_deletion_archives_native_sessions_and_retains_finished_history() {
        let mut state = state();
        state["groups"] = json!([{"id":"definition","name":"产品定义","nodeIds":["plan","implement"],"coordinatorNodeId":"plan","revision":2}]);
        state["edges"] = json!([{"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"继续","revision":3}]);
        state["edgeLayouts"]["edge"] = json!({"revision":8});
        state["pauseSnapshot"] = json!(["implement", "review"]);
        state["tasks"] = json!([{"id":"finished","nodeId":"implement","status":"completed","threadId":"thread-implement"}]);
        state["conversation"] =
            json!([{"id":"entry","nodeId":"implement","taskId":"finished","text":"成果"}]);
        let before = state.clone();
        assert!(edit(&mut state, &json!({"type":"delete_node","nodeId":"plan"})).is_err());
        assert_eq!(state, before);
        for status in [
            "running",
            "paused",
            "queued",
            "waiting_source",
            "waiting_review",
            "needs_reconciliation",
        ] {
            let mut busy = before.clone();
            busy["tasks"][0]["status"] = json!(status);
            let unchanged = busy.clone();
            assert!(edit(
                &mut busy,
                &json!({"type":"delete_node","nodeId":"implement"})
            )
            .is_err());
            assert_eq!(busy, unchanged);
        }
        edit(
            &mut state,
            &json!({"type":"delete_node","nodeId":"implement"}),
        )
        .unwrap();
        assert_eq!(
            state["archivedNodes"],
            json!([{"id":"implement","name":"实现","threads":{"codex":"thread-implement"}}])
        );
        assert_eq!(state["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(state["tasks"], before["tasks"]);
        assert_eq!(state["conversation"], before["conversation"]);
        assert_eq!(state["edges"], json!([]));
        assert_eq!(state["edgeLayouts"], json!({}));
        assert_eq!(state["groups"][0]["nodeIds"], json!(["plan"]));
        assert_eq!(state["groups"][0]["revision"], 3);
        assert_eq!(state["pauseSnapshot"], json!(["review"]));
        assert!(edit(
            &mut state,
            &json!({"type":"save_node","node":before["nodes"][1]})
        )
        .is_err());
    }

    #[test]
    fn agent_edits_return_durable_version_receipts_and_bind_every_replayed_call() {
        let mut state = state();
        state["tasks"] = json!([{"id":"source","nodeId":"plan","status":"running","threadId":"thread-plan","turnId":"turn-one","terminal":null}]);
        let request = json!({"operation":"save_edge","request_id":"edit-one","edge":{"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"继续","revision":0}});
        let receipt = edit_from_agent(
            &mut state,
            "plan",
            &request,
            "thread-plan",
            "turn-one",
            "call-one",
        )
        .unwrap();
        assert_eq!(
            receipt,
            json!({"accepted":true,"request_id":"edit-one","operation":"save_edge","edge":{"id":"edge","sourceNodeId":"plan","targetNodeId":"implement","condition":"继续","revision":1}})
        );
        state["tasks"][0]["status"] = json!("completed");
        state["nodes"][0]["status"] = json!("completed");
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &request,
                "thread-plan",
                "turn-one",
                "replay"
            )
            .unwrap(),
            receipt
        );
        assert_eq!(
            state["workflowReceipts"][0]["replayCalls"],
            json!([{"threadId":"thread-plan","turnId":"turn-one","callId":"replay"}])
        );
        let mut changed = request.clone();
        changed["request_id"] = json!("replacement");
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &changed,
                "thread-plan",
                "turn-one",
                "replay"
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        changed = request.clone();
        changed["edge"]["condition"] = json!("更改");
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &changed,
                "thread-plan",
                "turn-one",
                "changed"
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &request,
                "thread-plan",
                "forged",
                "call"
            )
            .unwrap_err()["code"],
            "PERMISSION_DENIED"
        );
        changed = request.clone();
        changed["request_id"] = json!("fresh");
        changed["edge"]["revision"] = json!(1);
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &changed,
                "thread-plan",
                "turn-one",
                "fresh"
            )
            .unwrap_err()["code"],
            "SOURCE_NOT_ACTIVE"
        );
        assert_eq!(state["edges"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn agent_node_edits_delegate_only_new_authorized_tools_and_keep_existing_grants() {
        let mut state = state();
        state["tasks"] = json!([{"id":"source","nodeId":"plan","status":"running","threadId":"thread-plan","turnId":"turn","terminal":null}]);
        state["nodes"][2]["tools"] = json!(["update_workflow", "read_history"]);
        let mut node = state["nodes"][1].clone();
        node["id"] = json!("fresh");
        node["revision"] = json!(0);
        node["tools"] = json!(["send_message", "get_delivery"]);
        let request = json!({"operation":"save_node","request_id":"delegated","node":node,"related_to":"plan","condition":"已准备好"});
        let receipt = edit_from_agent(
            &mut state,
            "plan",
            &request,
            "thread-plan",
            "turn",
            "delegate",
        )
        .unwrap();
        assert_eq!(receipt["node"]["id"], "fresh");
        assert_eq!(receipt["node"]["revision"], 1);
        assert!(receipt["node"].get("threads").is_none());
        assert!(receipt["node"].get("status").is_none());
        assert_eq!(state["edges"][0]["targetNodeId"], "fresh");
        let mut retained = state["nodes"][2].clone();
        retained["name"] = json!("新审查职责");
        let receipt = edit_from_agent(
            &mut state,
            "plan",
            &json!({"operation":"save_node","request_id":"retain","node":retained}),
            "thread-plan",
            "turn",
            "retain",
        )
        .unwrap();
        assert_eq!(
            receipt["node"]["tools"],
            json!(["update_workflow", "read_history"])
        );
        for tool in [
            "update_workflow",
            "read_history",
            "request_review",
            "get_review",
            "update_project_item",
        ] {
            let mut denied = node.clone();
            denied["id"] = json!(format!("deny-{tool}"));
            denied["tools"] = json!([tool]);
            let before = state.clone();
            let error = edit_from_agent(
                &mut state,
                "plan",
                &json!({"operation":"save_node","request_id":format!("deny-{tool}"),"node":denied}),
                "thread-plan",
                "turn",
                tool,
            )
            .unwrap_err();
            assert_eq!(error["code"], "PERMISSION_DENIED");
            assert_eq!(state, before);
        }
    }

    #[test]
    fn legacy_agent_node_edits_keep_the_restricted_tool_grant_contract() {
        let mut state = state();
        state["tasks"] = json!([{"id":"source","nodeId":"plan","status":"running","threadId":"thread-plan","turnId":"turn","terminal":null}]);
        let mut node = state["nodes"][1].clone();
        node["id"] = json!("legacy");
        node["revision"] = json!(12);
        node["tools"] = json!(["get_project_context", "handoff", "complete_task"]);
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &json!({"node":node}),
                "thread-plan",
                "turn",
                "legacy"
            )
            .unwrap(),
            json!({"nodeId":"legacy","revision":1})
        );
        assert_eq!(state["workflowReceipts"], json!([]));
        for tool in [
            "update_workflow",
            "send_message",
            "get_delivery",
            "read_history",
            "request_review",
            "get_review",
            "update_project_item",
        ] {
            node["id"] = json!(format!("legacy-{tool}"));
            node["tools"] = json!([tool]);
            let before = state.clone();
            assert!(edit_from_agent(
                &mut state,
                "plan",
                &json!({"node":node}),
                "thread-plan",
                "turn",
                tool
            )
            .is_err());
            assert_eq!(state, before);
        }
    }

    #[test]
    fn agent_group_edits_replay_after_deletion_and_validate_operation_envelopes() {
        let mut state = state();
        state["tasks"] = json!([{"id":"source","nodeId":"plan","status":"running","threadId":"thread-plan","turnId":"turn","terminal":null}]);
        let request = json!({"operation":"save_group","request_id":"save-group","group":{"id":"group","name":"产品定义","nodeIds":["plan","implement"],"coordinatorNodeId":"plan","revision":0}});
        let receipt =
            edit_from_agent(&mut state, "plan", &request, "thread-plan", "turn", "save").unwrap();
        assert_eq!(receipt["group"]["revision"], 1);
        let removal = json!({"operation":"delete_group","request_id":"delete-group","groupId":"group","revision":1});
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &removal,
                "thread-plan",
                "turn",
                "delete"
            )
            .unwrap(),
            json!({"accepted":true,"operation":"delete_group","request_id":"delete-group","groupId":"group","revision":1})
        );
        assert_eq!(state["groups"], json!([]));
        assert_eq!(
            edit_from_agent(
                &mut state,
                "plan",
                &request,
                "thread-plan",
                "turn",
                "save-replay"
            )
            .unwrap(),
            receipt
        );
        assert_eq!(state["groups"], json!([]));
        for invalid in [
            json!({"operation":"delete_group","request_id":"invalid","groupId":"group","revision":0}),
            json!({"operation":"delete_node","request_id":"invalid","nodeId":"implement"}),
            json!({"operation":"save_edge","request_id":"invalid","edge":{"revision":0},"unknown":true}),
            json!({"operation":"save_node","request_id":"invalid","node":{"revision":"0"}}),
        ] {
            let before = state.clone();
            assert_eq!(
                edit_from_agent(
                    &mut state,
                    "plan",
                    &invalid,
                    "thread-plan",
                    "turn",
                    "invalid"
                )
                .unwrap_err()["code"],
                -32602
            );
            assert_eq!(state, before);
        }
    }

    #[test]
    fn every_user_graph_command_matches_the_typescript_engine_success_and_failure_outcomes() {
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output = std::process::Command::new("node")
            .current_dir(&repo)
            .env("TSX_DISABLE_CACHE", "1")
            .env("NODE_DISABLE_COMPILE_CACHE", "1")
            .env("TEMP", repo.join(".runtime/client/tmp"))
            .env("TMP", repo.join(".runtime/client/tmp"))
            .env("TMPDIR", repo.join(".runtime/client/tmp"))
            .args(["--import", "tsx", "native/engine/tests/graph-oracle.ts"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let oracle: Value = serde_json::from_slice(&output.stdout).unwrap();
        let mut state = oracle["initial"].clone();
        for step in oracle["steps"].as_array().unwrap() {
            let result = edit(&mut state, &step["command"]);
            assert_eq!(
                result.is_ok(),
                step["ok"].as_bool().unwrap(),
                "{}: {result:?}",
                step["command"]
            );
            if let Err(message) = result {
                assert_eq!(
                    message,
                    step["error"].as_str().unwrap(),
                    "{}",
                    step["command"]
                );
            }
            for field in [
                "nodes",
                "edges",
                "groups",
                "edgeLayouts",
                "archivedNodes",
                "tasks",
                "conversation",
                "pauseSnapshot",
            ] {
                assert_eq!(
                    state[field], step["state"][field],
                    "{}: {field}",
                    step["command"]
                );
            }
        }
    }
}
