use crate::{
    mcp::{identifier, invalid},
    workflow_state::dependencies,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use serde_json::{json, Map, Value};
use std::{cmp::Ordering, collections::HashMap};

const HISTORY_FILTERS: [&str; 4] = ["node_id", "task_id", "message_id", "reply_to"];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value
        .get(field)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn fields(value: &Value, names: &[&str]) -> Value {
    Value::Object(
        names
            .iter()
            .filter_map(|name| {
                value
                    .get(*name)
                    .map(|item| ((*name).to_owned(), item.clone()))
            })
            .collect(),
    )
}

fn defined(value: &Value) -> Option<&Value> {
    (!value.is_null()).then_some(value)
}

fn node_view(node: &Value) -> Value {
    let mut view = node.clone();
    if let Some(object) = view.as_object_mut() {
        object.remove("threads");
        object.insert("resultSchema".into(), json!({}));
        object.insert(
            "status".into(),
            defined(&node["status"]).cloned().unwrap_or(json!("idle")),
        );
    }
    view
}

fn project_context(
    state: &Value,
    node: &Value,
    task: Option<&Value>,
    args: &Map<String, Value>,
) -> Result<Value, Value> {
    if args.keys().any(|key| key != "include_capabilities")
        || args
            .get("include_capabilities")
            .is_some_and(|value| !value.is_boolean())
    {
        return Err(invalid("include_capabilities 必须是布尔值。"));
    }
    if args.get("include_capabilities") == Some(&Value::Bool(true)) {
        return Err(
            json!({"code":"CAPABILITY_UNAVAILABLE","message":"原生能力目录查询尚未接入。"}),
        );
    }
    let node_id = &node["id"];
    let mut project = state["project"].clone();
    if let Some(object) = project.as_object_mut() {
        object.remove("goal");
    }
    let incoming = task
        .and_then(|task| defined(&task["incomingMessageId"]))
        .and_then(|id| {
            list(state, "messages")
                .iter()
                .find(|message| message["message_id"] == *id)
        });
    let group = list(state, "groups")
        .iter()
        .find(|group| list(group, "nodeIds").contains(node_id));
    let coordinator = group.and_then(|group| {
        list(state, "nodes")
            .iter()
            .find(|node| node["id"] == group["coordinatorNodeId"])
    });
    let self_group = group.zip(coordinator).map(|(group, coordinator)| {
        let mut view = group.clone();
        view["coordinator"] = fields(coordinator, &["id", "name"]);
        view["isCoordinator"] = json!(coordinator["id"] == *node_id);
        view
    });
    let task_view = task.map(|task| {
        let mut view = fields(task, &["id", "nodeId", "instruction", "input", "attempt"]);
        view["source"] = list(state, "conversation")
            .iter()
            .find(|entry| entry["taskId"] == task["id"] && entry["direction"] == "input")
            .and_then(|entry| defined(&entry["source"]))
            .cloned()
            .unwrap_or(json!({"kind":"unknown"}));
        view["attachments"] = incoming
            .and_then(|message| defined(&message["attachments"]))
            .cloned()
            .unwrap_or_else(|| json!(crate::attachments::task_files(state, task)));
        view
    });
    let work_context = task.and_then(|task| defined(&task["workContext"]));
    let current_items: Vec<Value> = work_context
        .into_iter()
        .flat_map(|context| list(context, "observed"))
        .map(|reference| {
            list(&state["management"], "items")
                .iter()
                .find(|item| item["id"] == reference["id"])
                .map(|item| {
                    fields(
                        item,
                        &[
                            "id",
                            "kind",
                            "title",
                            "revision",
                            "status",
                            "archived",
                            "deletedAt",
                        ],
                    )
                })
                .unwrap_or_else(|| json!({"id":reference["id"],"missing":true}))
        })
        .collect();
    let remaining = task
        .filter(|task| task.get("nativeInput").is_none_or(Value::is_null))
        .map(|task| {
            state["maxSteps"].as_i64().unwrap_or(0)
                - list(state, "tasks")
                    .iter()
                    .filter(|candidate| {
                        candidate["runId"] == task["runId"]
                            && candidate["threadId"]
                                .as_str()
                                .is_some_and(|id| !id.is_empty())
                    })
                    .count() as i64
        });
    let human_reviews: Vec<Value> = list(state, "humanReviews")
        .iter()
        .map(|review| {
            let mut view = fields(
                review,
                &[
                    "id",
                    "checkpointId",
                    "checkpointRevision",
                    "version",
                    "title",
                    "status",
                    "bundleHash",
                    "nodeId",
                    "supersededBy",
                ],
            );
            if review["kind"].as_str().is_some_and(|kind| !kind.is_empty()) {
                view["kind"] = review["kind"].clone();
            }
            view
        })
        .collect();
    Ok(json!({
        "project":project,"self":node_view(node),"task":task_view,
        "nodes":list(state,"nodes").iter().map(node_view).collect::<Vec<_>>(),
        "edges":state["edges"],"groups":list(state,"groups"),"self_group":self_group,
        "review_policy":state["reviewPolicy"],
        "review_dependencies":task.and_then(|task| defined(&task["reviewDependencies"])).cloned().unwrap_or_else(|| Value::Array(dependencies(state,node_id.as_str().unwrap_or("")))),
        "human_reviews":human_reviews,
        "incoming_message":incoming.map(|message| json!({"message_id":message["message_id"],"from":{"nodeId":message["fromNodeId"],"name":message["fromName"]},"reply_to":message["request"]["reply_to"],"attachments":message["attachments"]})),
        "remainingSteps":remaining,"work_context":work_context,"current_work_items":current_items,
        "management_tools":list(node,"tools").iter().filter(|tool| tool.as_str().is_some_and(|name| ["search_project_items","get_project_item","update_project_item"].contains(&name))).collect::<Vec<_>>(),
        "collaboration_rules":[
            "Issues (tasks, bugs, requirements and improvements) and Markdown documents are shared with the user. Create work with kind=issue; legacy todos use the same Issue capabilities. For kind=todo, category is legacyTodoType when present, otherwise task; its issueType is a historical placeholder. Associate work with primary_issue_id. Use the available search_project_items/get_project_item/update_project_item tools; read current revisions before editing. Completion is an explicit business update with evidence, not a consequence of ending your Turn.",
            "Current work_context associates the business work and its resources. Edge messages inherit it unless explicitly replaced or cleared; replies inherit the original message context. Ordinary references are not scheduling dependencies. Use item_ids to freeze selected work items and comment_ids to freeze explicit Issue comments with their authors and timestamps in a human-review submission.",
            "Each outgoing workflow edge generates an edge_ tool for this node. Choose a tool using its condition and description; its target is already bound. There is no arbitrary-target send tool.",
            "Natural language conditions are evaluated by the agent. Calling an edge tool saves and queues its content directly without a second routing decision.",
            "Sending a message does not end your Turn. Acceptance queues delivery and does not mean the recipient has started or succeeded.",
            "Replies are explicit and ordinary output is not broadcast. Each send has one target; there is no automatic join. Configured human-review dependencies must be approved before dispatch; acceptance does not bypass them.",
            "To wait for a reply, finish the current Turn normally. Incoming messages and replies use the node FIFO and open a new Turn in the original Thread; no blocking wait or pause is required.",
            "An incoming reply is not a new request to reply again. Normal completion finishes only the current execution, not acceptance of the whole project.",
            "Node capabilities describe configuration choices and do not guarantee plugin authentication or execution success."
        ]
    }))
}

fn delivery(state: &Value, node_id: &str, args: &Map<String, Value>) -> Result<Value, Value> {
    if args
        .keys()
        .any(|key| !["message_id", "request_id"].contains(&key.as_str()))
        || args.contains_key("message_id") == args.contains_key("request_id")
        || args.values().any(|value| !identifier(value, 128))
    {
        return Err(invalid("请提供 message_id 或 request_id，两者只能选一个。"));
    }
    let message = list(state, "messages")
        .iter()
        .find(|message| {
            if let Some(id) = args.get("message_id") {
                message["message_id"] == *id
            } else {
                message["fromNodeId"] == node_id
                    && args.get("request_id") == message["request"].get("request_id")
            }
        })
        .ok_or_else(|| json!({"code":"TARGET_UNAVAILABLE","message":"找不到本项目中的消息。"}))?;
    let attempts: Vec<Value> = list(state, "tasks")
        .iter()
        .filter(|task| task["incomingMessageId"] == message["message_id"])
        .map(|task| {
            let mut attempt = fields(task, &["status", "attempt", "threadId", "turnId", "error"]);
            attempt["task_id"] = task["id"].clone();
            attempt["retryOfTaskId"] = task["retryOfTaskId"].clone();
            attempt["outputs"] = Value::Array(
                list(state, "conversation")
                    .iter()
                    .filter(|entry| entry["taskId"] == task["id"] && entry["direction"] == "output")
                    .map(|entry| fields(entry, &["id", "itemId"]))
                    .collect(),
            );
            attempt
        })
        .collect();
    let replies: Vec<Value> = list(state, "messages")
        .iter()
        .filter(|reply| reply["request"]["reply_to"] == message["message_id"])
        .map(|reply| {
            let mut view = fields(
                reply,
                &[
                    "message_id",
                    "target_task_id",
                    "accepted_at",
                    "sourceTaskId",
                    "fromNodeId",
                    "fromName",
                    "toNodeId",
                    "toName",
                    "edgeSnapshot",
                ],
            );
            view["replyTo"] = reply["request"]["reply_to"].clone();
            view
        })
        .collect();
    Ok(
        json!({"receipt":{"accepted":true,"message_id":message["message_id"],"target_task_id":message["target_task_id"],"accepted_at":message["accepted_at"]},"attempts":attempts,"replies":replies}),
    )
}

fn safe_integer(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.is_finite()
        && number >= 0.0
        && number <= MAX_SAFE_INTEGER as f64
        && number.fract() == 0.0)
        .then_some(number as u64)
}

fn exact_keys(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
    })
}

fn timestamp(value: &Value) -> Option<i64> {
    let text = value["createdAt"].as_str()?;
    if let Ok(timestamp) = DateTime::parse_from_rfc3339(text) {
        return Some(timestamp.timestamp_millis());
    }
    if let Ok(timestamp) = NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(timestamp.and_utc().timestamp_millis());
    }
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|timestamp| timestamp.and_utc().timestamp_millis())
}

fn compare_conversation(a: &Value, b: &Value) -> Ordering {
    let time = match (timestamp(a), timestamp(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    };
    time.then_with(|| {
        safe_integer(&a["seq"])
            .unwrap_or(0)
            .cmp(&safe_integer(&b["seq"]).unwrap_or(0))
    })
    .then_with(|| {
        a["id"]
            .as_str()
            .unwrap_or("")
            .cmp(b["id"].as_str().unwrap_or(""))
    })
}

fn read_history(state: &Value, args: &Map<String, Value>) -> Result<Value, Value> {
    if args.keys().any(|key| {
        !HISTORY_FILTERS.contains(&key.as_str()) && !["limit", "cursor"].contains(&key.as_str())
    }) {
        return Err(invalid("历史查询包含不支持的字段。"));
    }
    for key in HISTORY_FILTERS {
        if args
            .get(key)
            .is_some_and(|value| !identifier(value, if key == "node_id" { 100 } else { 128 }))
        {
            return Err(invalid("历史过滤编号不正确。"));
        }
    }
    let limit = args
        .get("limit")
        .map(safe_integer)
        .unwrap_or(Some(50))
        .filter(|limit| (1..=200).contains(limit))
        .ok_or_else(|| invalid("limit 必须是 1–200 的整数。"))? as usize;
    let filters = Value::Object(
        HISTORY_FILTERS
            .iter()
            .map(|key| {
                (
                    (*key).into(),
                    args.get(*key).cloned().unwrap_or(Value::Null),
                )
            })
            .collect(),
    );
    let current_upper = list(state, "conversation")
        .iter()
        .filter_map(|entry| safe_integer(&entry["seq"]))
        .max()
        .unwrap_or(0);
    let cursor = args
        .get("cursor")
        .map(|encoded| {
            let parse = || -> Option<Value> {
                let text = encoded.as_str()?;
                if !identifier(encoded, 8192) {
                    return None;
                }
                let bytes = URL_SAFE_NO_PAD.decode(text).ok()?;
                let parsed: Value = serde_json::from_slice(&bytes).ok()?;
                let upper = safe_integer(&parsed["upperSeq"])?;
                let position_seq = safe_integer(&parsed["position"]["seq"])?;
                if !exact_keys(
                    &parsed,
                    &["version", "projectId", "filters", "upperSeq", "position"],
                ) || parsed["version"].as_f64() != Some(1.0)
                    || parsed["projectId"] != state["project"]["id"]
                    || !exact_keys(&parsed["filters"], &HISTORY_FILTERS)
                    || parsed["filters"] != filters
                    || upper > current_upper
                    || !exact_keys(&parsed["position"], &["id", "seq", "createdAt"])
                    || !parsed["position"]["id"]
                        .as_str()
                        .is_some_and(|id| !id.is_empty())
                    || !parsed["position"]["createdAt"].is_string()
                    || position_seq > upper
                {
                    return None;
                }
                Some(parsed)
            };
            parse().ok_or_else(|| invalid("历史游标格式或查询条件不正确。"))
        })
        .transpose()?;
    let upper = cursor
        .as_ref()
        .and_then(|cursor| safe_integer(&cursor["upperSeq"]))
        .unwrap_or(current_upper);
    let tasks: HashMap<&str, &Value> = list(state, "tasks")
        .iter()
        .filter_map(|task| task["id"].as_str().map(|id| (id, task)))
        .collect();
    let messages: HashMap<&str, &Value> = list(state, "messages")
        .iter()
        .filter_map(|message| message["message_id"].as_str().map(|id| (id, message)))
        .collect();
    let matches = |key: &str, value: &Value| filters[key].is_null() || filters[key] == *value;
    let mut entries: Vec<&Value> = list(state, "conversation")
        .iter()
        .filter(|entry| {
            let task = entry["taskId"].as_str().and_then(|id| tasks.get(id));
            let message_id = defined(&entry["messageId"])
                .or_else(|| task.and_then(|task| defined(&task["incomingMessageId"])));
            let message = message_id
                .and_then(Value::as_str)
                .and_then(|id| messages.get(id));
            let reply_to = defined(&entry["replyTo"])
                .or_else(|| message.and_then(|message| defined(&message["request"]["reply_to"])));
            safe_integer(&entry["seq"]).is_some_and(|seq| seq <= upper)
                && matches("node_id", &entry["nodeId"])
                && matches("task_id", &entry["taskId"])
                && matches("message_id", message_id.unwrap_or(&Value::Null))
                && matches("reply_to", reply_to.unwrap_or(&Value::Null))
                && cursor.as_ref().is_none_or(|cursor| {
                    compare_conversation(entry, &cursor["position"]) == Ordering::Greater
                })
        })
        .collect();
    entries.sort_by(|a, b| compare_conversation(a, b));
    let next_cursor = if entries.len() > limit {
        let last = entries[limit - 1];
        let encoded = json!({"version":1,"projectId":state["project"]["id"],"filters":filters,"upperSeq":upper,"position":{"id":last["id"],"seq":last["seq"],"createdAt":last["createdAt"]}});
        Some(
            URL_SAFE_NO_PAD
                .encode(serde_json::to_vec(&encoded).map_err(|_| invalid("历史游标无法生成。"))?),
        )
    } else {
        None
    };
    Ok(
        json!({"entries":entries.into_iter().take(limit).collect::<Vec<_>>(),"next_cursor":next_cursor}),
    )
}

pub fn query(
    state: &Value,
    node_id: &str,
    task_id: Option<&str>,
    name: &str,
    args: &Value,
) -> Result<Value, Value> {
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == node_id)
        .ok_or_else(|| json!({"code":"PERMISSION_DENIED","message":"当前节点身份已失效。"}))?;
    let task = task_id
        .map(|id| {
            list(state, "tasks")
                .iter()
                .find(|task| {
                    task["id"] == id && task["nodeId"] == node_id && task["status"] == "running"
                })
                .ok_or_else(
                    || json!({"code":"PERMISSION_DENIED","message":"原生调用不属于当前运行任务。"}),
                )
        })
        .transpose()?;
    let object = args
        .as_object()
        .ok_or_else(|| invalid("工具参数必须是 JSON 对象。"))?;
    match name {
        "get_project_context" => project_context(state, node, task, object),
        "get_delivery" => delivery(state, node_id, object),
        "read_history" => read_history(state, object),
        _ => Err(json!({"code":-32601,"message":"找不到 MCP 查询工具。"})),
    }
}

#[cfg(test)]
mod tests {
    use super::query;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    use serde_json::{json, Value};

    fn state() -> Value {
        json!({
            "project":{"id":"project","name":"fixture","root":"G:\\fixture","goal":"legacy goal","mode":"codex"},
            "nodes":[
                {"id":"plan","name":"规划","revision":2,"tools":["get_project_context","search_project_items","get_project_item","update_project_item"],"resultSchema":{"old":true},"threads":{"current":{"id":"internal-thread"}},"position":{"x":12,"y":34}},
                {"id":"worker","name":"实施","revision":1,"tools":["get_delivery","read_history"],"threads":{},"status":"running"}
            ],
            "edges":[{"id":"route","sourceNodeId":"plan","targetNodeId":"worker","condition":"需要实现时","revision":3}],
            "groups":[{"id":"team","name":"小组","nodeIds":["plan","worker"],"coordinatorNodeId":"plan","revision":1}],
            "tasks":[
                {"id":"source","nodeId":"plan","status":"running","threadId":"source-thread","turnId":"source-turn","runId":"run","instruction":"原始指令","input":{"text":" 保留原文\n ","values":[false,null,0]},"nativeInput":[{"type":"text","text":"原始指令"}],"attempt":1,"reviewDependencies":[],"workContext":{"references":[],"observed":[{"id":"issue-1"},{"id":"removed"}]}},
                {"id":"target","nodeId":"worker","status":"failed","threadId":"worker-thread","turnId":"worker-turn","runId":"run","instruction":"消息","input":false,"incomingMessageId":"message-1","attempt":1,"error":"失败"},
                {"id":"retry","nodeId":"worker","status":"running","threadId":"worker-thread","turnId":"retry-turn","runId":"run","instruction":"消息","input":false,"incomingMessageId":"message-1","attempt":2,"error":null,"retryOfTaskId":"target"}
            ],
            "messages":[
                {"message_id":"message-1","target_task_id":"target","accepted_at":"2026-01-01T00:00:00Z","sourceTaskId":"source","fromNodeId":"plan","fromName":"规划","toNodeId":"worker","toName":"实施","request":{"request_id":"request-1","content":false,"reason":"实现"},"attachments":[],"edgeSnapshot":{"id":"route","condition":"旧条件","revision":2}},
                {"message_id":"reply-1","target_task_id":"reply-task","accepted_at":"2026-01-01T00:00:02Z","sourceTaskId":"retry","fromNodeId":"worker","fromName":"实施","toNodeId":"plan","toName":"规划","request":{"request_id":"reply-request","reply_to":"message-1","content":"回复"},"attachments":[],"edgeSnapshot":null}
            ],
            "conversation":[
                {"id":"input:source","seq":1,"nodeId":"plan","taskId":"source","direction":"input","source":{"kind":"user"},"createdAt":"2026-01-01T00:00:00Z","text":" 保留原文\n ","content":{"nested":[false,null,0]}},
                {"id":"input:target","seq":2,"nodeId":"worker","taskId":"target","messageId":"message-1","direction":"input","source":{"kind":"node","nodeId":"plan","name":"规划"},"createdAt":"2026-01-01T00:00:01Z","text":"false","content":false},
                {"id":"answer","seq":3,"nodeId":"worker","taskId":"target","itemId":"native-answer","direction":"output","createdAt":"2026-01-01T00:00:02Z","text":" 原始回答\n ","content":{"raw":[false,null,0]},"rawItem":{"text":" 原始回答\n "}},
                {"id":"input:reply-task","seq":4,"nodeId":"plan","taskId":"reply-task","messageId":"reply-1","direction":"input","createdAt":"2026-01-01T00:00:03Z","text":"回复","content":"回复"}
            ],
            "maxSteps":5,
            "reviewPolicy":{"revision":1,"checkpoints":[
                {"id":"upstream","revision":2,"dependsOn":[],"requiredForNodeIds":[]},
                {"id":"release","revision":3,"dependsOn":["upstream"],"requiredForNodeIds":["plan"]}
            ]},
            "humanReviews":[
                {"id":"old-review","checkpointId":"upstream","checkpointRevision":1,"version":2,"title":"旧审查","status":"approved","bundleHash":"old-hash","nodeId":"plan","supersededBy":null,"privateMaterial":"excluded"},
                {"id":"current-review","checkpointId":"release","checkpointRevision":3,"version":1,"title":"发布审查","status":"pending","bundleHash":"hash","nodeId":"worker","supersededBy":null},
                {"id":"question","kind":"question","checkpointId":"question-point","checkpointRevision":1,"version":1,"title":"问题","status":"pending","bundleHash":"q-hash","nodeId":"plan","supersededBy":null}
            ],
            "management":{"items":[{"id":"issue-1","kind":"issue","title":"当前问题","revision":7,"status":"doing","archived":false,"body":"正文"}]},
            "internalIdentity":{"token":"never-return-this"}
        })
    }

    fn history_entry(id: &str, seq: u64, created_at: &str) -> Value {
        json!({"id":id,"seq":seq,"createdAt":created_at,"nodeId":"plan","taskId":null,"threadId":null,"turnId":null,"itemId":null,"direction":"output","source":null,"text":format!(" {id}\n "),"content":{"raw":[false,null,0]}})
    }

    fn ids(page: &Value) -> Vec<&str> {
        page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect()
    }

    fn cursor(value: &Value) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(value).unwrap())
    }

    #[test]
    fn context_and_dispatched_tasks_freeze_the_same_review_on_a_version_tie() {
        let mut project = state();
        let mut duplicate = project["humanReviews"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "current-review")
            .unwrap()
            .clone();
        duplicate["id"] = json!("second");
        project["humanReviews"]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        let context = query(&project, "plan", None, "get_project_context", &json!({})).unwrap();
        assert_eq!(
            context["review_dependencies"][1]["reviewId"],
            "current-review"
        );
        assert_eq!(
            context["review_dependencies"],
            Value::Array(crate::workflow_state::dependencies(&project, "plan"))
        );
    }

    #[test]
    fn context_reads_public_state_without_a_native_task() {
        let original = state();
        let value = query(&original, "plan", None, "get_project_context", &json!({})).unwrap();
        assert_eq!(value["task"], Value::Null);
        assert_eq!(value["remainingSteps"], Value::Null);
        assert_eq!(value["incoming_message"], Value::Null);
        assert_eq!(
            value["project"],
            json!({"id":"project","name":"fixture","root":"G:\\fixture","mode":"codex"})
        );
        assert_eq!(value["self"]["status"], "idle");
        assert_eq!(value["self"]["resultSchema"], json!({}));
        assert_eq!(value["self"]["position"], json!({"x":12,"y":34}));
        assert!(value["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .all(|node| node.get("threads").is_none()));
        assert_eq!(value["edges"][0]["condition"], "需要实现时");
        assert_eq!(
            value["self_group"]["coordinator"],
            json!({"id":"plan","name":"规划"})
        );
        assert_eq!(value["self_group"]["isCoordinator"], true);
        assert_eq!(
            value["review_dependencies"],
            json!([
                {"checkpointId":"upstream","checkpointRevision":2,"reviewId":null,"version":null},
                {"checkpointId":"release","checkpointRevision":3,"reviewId":"current-review","version":1},
                {"checkpointId":"question-point","checkpointRevision":1,"reviewId":"question","version":1}
            ])
        );
        assert!(value["human_reviews"][0].get("privateMaterial").is_none());
        assert_eq!(value["human_reviews"][2]["kind"], "question");
        assert_eq!(value["work_context"], Value::Null);
        assert_eq!(value["current_work_items"], json!([]));
        assert_eq!(
            value["management_tools"],
            json!([
                "search_project_items",
                "get_project_item",
                "update_project_item"
            ])
        );
        assert!(!value.to_string().contains("never-return-this"));
        assert_eq!(original, state());
    }

    #[test]
    fn context_uses_only_the_verified_running_task_and_retains_arbitrary_input() {
        let mut original = state();
        let value = query(
            &original,
            "plan",
            Some("source"),
            "get_project_context",
            &json!({"include_capabilities":false}),
        )
        .unwrap();
        assert_eq!(
            value["task"],
            json!({"id":"source","nodeId":"plan","instruction":"原始指令","input":{"text":" 保留原文\n ","values":[false,null,0]},"attempt":1,"source":{"kind":"user"},"attachments":[]})
        );
        assert_eq!(value["review_dependencies"], json!([]));
        assert_eq!(value["remainingSteps"], Value::Null);
        assert_eq!(
            value["current_work_items"],
            json!([
                {"id":"issue-1","kind":"issue","title":"当前问题","revision":7,"status":"doing","archived":false},
                {"id":"removed","missing":true}
            ])
        );
        assert!(query(
            &original,
            "plan",
            Some("retry"),
            "get_project_context",
            &json!({})
        )
        .is_err());
        assert!(query(
            &original,
            "worker",
            Some("target"),
            "get_project_context",
            &json!({})
        )
        .is_err());
        original["tasks"][0]
            .as_object_mut()
            .unwrap()
            .remove("nativeInput");
        let legacy = query(
            &original,
            "plan",
            Some("source"),
            "get_project_context",
            &json!({}),
        )
        .unwrap();
        assert_eq!(legacy["remainingSteps"], 2);
        let incoming = query(
            &original,
            "worker",
            Some("retry"),
            "get_project_context",
            &json!({}),
        )
        .unwrap();
        assert_eq!(incoming["task"]["input"], false);
        assert_eq!(incoming["task"]["source"], json!({"kind":"unknown"}));
        assert_eq!(
            incoming["incoming_message"],
            json!({"message_id":"message-1","from":{"nodeId":"plan","name":"规划"},"reply_to":null,"attachments":[]})
        );
    }

    #[test]
    fn delivery_reports_original_receipt_retries_outputs_and_explicit_replies() {
        let original = state();
        let value = query(
            &original,
            "plan",
            None,
            "get_delivery",
            &json!({"request_id":"request-1"}),
        )
        .unwrap();
        assert_eq!(
            value["receipt"],
            json!({"accepted":true,"message_id":"message-1","target_task_id":"target","accepted_at":"2026-01-01T00:00:00Z"})
        );
        assert_eq!(
            value["attempts"],
            json!([
                {"task_id":"target","status":"failed","attempt":1,"threadId":"worker-thread","turnId":"worker-turn","error":"失败","retryOfTaskId":null,"outputs":[{"id":"answer","itemId":"native-answer"}]},
                {"task_id":"retry","status":"running","attempt":2,"threadId":"worker-thread","turnId":"retry-turn","error":null,"retryOfTaskId":"target","outputs":[]}
            ])
        );
        assert_eq!(
            value["replies"],
            json!([{"message_id":"reply-1","target_task_id":"reply-task","accepted_at":"2026-01-01T00:00:02Z","sourceTaskId":"retry","fromNodeId":"worker","fromName":"实施","toNodeId":"plan","toName":"规划","replyTo":"message-1","edgeSnapshot":null}])
        );
        assert_eq!(
            query(
                &original,
                "worker",
                None,
                "get_delivery",
                &json!({"message_id":"message-1"})
            )
            .unwrap(),
            value
        );
        assert_eq!(
            query(
                &original,
                "worker",
                None,
                "get_delivery",
                &json!({"request_id":"request-1"})
            )
            .unwrap_err()["code"],
            "TARGET_UNAVAILABLE"
        );
    }

    #[test]
    fn queries_reject_invalid_arguments_with_invalid_params() {
        let original = state();
        for args in [
            json!({}),
            json!({"message_id":"m","request_id":"r"}),
            json!({"request_id":""}),
            json!({"message_id":null}),
            json!({"message_id":"m","extra":true}),
        ] {
            assert_eq!(
                query(&original, "plan", None, "get_delivery", &args).unwrap_err()["code"],
                -32602,
                "{args}"
            );
        }
        for args in [
            json!({"include_capabilities":"yes"}),
            json!({"extra":true}),
            json!([]),
            Value::Null,
        ] {
            assert_eq!(
                query(&original, "plan", None, "get_project_context", &args).unwrap_err()["code"],
                -32602,
                "{args}"
            );
        }
        for args in [
            json!({"limit":0}),
            json!({"limit":201}),
            json!({"limit":1.5}),
            json!({"limit":"1"}),
            json!({"limit":null}),
            json!({"node_id":""}),
            json!({"message_id":"a/b"}),
            json!({"extra":true}),
        ] {
            assert_eq!(
                query(&original, "plan", None, "read_history", &args).unwrap_err()["code"],
                -32602,
                "{args}"
            );
        }
    }

    #[test]
    fn history_pages_share_time_order_and_freeze_the_original_sequence_ceiling() {
        let mut original = state();
        original["conversation"] = json!([
            history_entry("unknown-z", 6, "invalid"),
            history_entry("known-z", 2, "2026-01-01T00:00:00Z"),
            history_entry("known-a", 2, "2026-01-01T08:00:00+08:00"),
            history_entry("unknown-a", 6, ""),
            history_entry("earlier", 1, "2025-01-01")
        ]);
        let first = query(&original, "plan", None, "read_history", &json!({"limit":1})).unwrap();
        assert_eq!(ids(&first), ["earlier"]);
        assert_eq!(first["entries"][0]["text"], " earlier\n ");
        assert_eq!(
            first["entries"][0]["content"],
            json!({"raw":[false,null,0]})
        );
        let mut next = first["next_cursor"].clone();
        let decoded: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(next.as_str().unwrap()).unwrap())
                .unwrap();
        assert_eq!(
            decoded,
            json!({"version":1,"projectId":"project","filters":{"node_id":null,"task_id":null,"message_id":null,"reply_to":null},"upperSeq":6,"position":{"id":"earlier","seq":1,"createdAt":"2025-01-01"}})
        );
        original["conversation"]
            .as_array_mut()
            .unwrap()
            .push(history_entry("new-backfill", 7, "2024-01-01"));
        let mut collected = vec!["earlier".to_string()];
        while !next.is_null() {
            let page = query(
                &original,
                "plan",
                None,
                "read_history",
                &json!({"limit":2,"cursor":next}),
            )
            .unwrap();
            collected.extend(ids(&page).into_iter().map(str::to_owned));
            next = page["next_cursor"].clone();
        }
        assert_eq!(
            collected,
            ["earlier", "known-a", "known-z", "unknown-a", "unknown-z"]
        );
        let fresh = query(&original, "plan", None, "read_history", &json!({})).unwrap();
        assert_eq!(
            ids(&fresh),
            [
                "new-backfill",
                "earlier",
                "known-a",
                "known-z",
                "unknown-a",
                "unknown-z"
            ]
        );
        assert_eq!(fresh["entries"][4]["createdAt"], "");
        assert_eq!(original["conversation"][0]["id"], "unknown-z");
    }

    #[test]
    fn history_filters_follow_task_messages_and_explicit_reply_linkage() {
        let original = state();
        let by_message = query(
            &original,
            "plan",
            None,
            "read_history",
            &json!({"message_id":"message-1","node_id":"worker"}),
        )
        .unwrap();
        assert_eq!(ids(&by_message), ["input:target", "answer"]);
        let by_task = query(
            &original,
            "plan",
            None,
            "read_history",
            &json!({"task_id":"target"}),
        )
        .unwrap();
        assert_eq!(ids(&by_task), ["input:target", "answer"]);
        let by_reply = query(
            &original,
            "plan",
            None,
            "read_history",
            &json!({"reply_to":"message-1"}),
        )
        .unwrap();
        assert_eq!(ids(&by_reply), ["input:reply-task"]);
        let missing = query(
            &original,
            "plan",
            None,
            "read_history",
            &json!({"node_id":"missing","task_id":"foreign","message_id":"foreign"}),
        )
        .unwrap();
        assert_eq!(missing, json!({"entries":[],"next_cursor":null}));
    }

    #[test]
    fn history_accepts_typescript_cursors_and_rejects_cross_project_or_malformed_cursors() {
        let original = state();
        let valid = json!({"version":1,"projectId":"project","filters":{"node_id":null,"task_id":null,"message_id":null,"reply_to":null},"upperSeq":4,"position":{"id":"input:source","seq":1,"createdAt":"2026-01-01T00:00:00Z"}});
        let page = query(
            &original,
            "plan",
            None,
            "read_history",
            &json!({"cursor":cursor(&valid)}),
        )
        .unwrap();
        assert_eq!(ids(&page), ["input:target", "answer", "input:reply-task"]);
        let mut foreign = valid.clone();
        foreign["projectId"] = json!("foreign");
        let mut future = valid.clone();
        future["upperSeq"] = json!(5);
        let mut unsafe_seq = valid.clone();
        unsafe_seq["position"]["seq"] = json!(9_007_199_254_740_992_u64);
        let mut extra = valid.clone();
        extra["position"]["extra"] = json!(true);
        let mut wrong_shape = valid.clone();
        wrong_shape["filters"] = json!([]);
        for encoded in [
            "broken".to_string(),
            "abc=".to_string(),
            cursor(&json!({})),
            cursor(&foreign),
            cursor(&future),
            cursor(&unsafe_seq),
            cursor(&extra),
            cursor(&wrong_shape),
        ] {
            assert_eq!(
                query(
                    &original,
                    "plan",
                    None,
                    "read_history",
                    &json!({"cursor":encoded})
                )
                .unwrap_err()["code"],
                -32602
            );
        }
        assert_eq!(
            query(
                &original,
                "plan",
                None,
                "read_history",
                &json!({"node_id":"worker","cursor":cursor(&valid)})
            )
            .unwrap_err()["code"],
            -32602
        );
    }

    #[test]
    fn history_applies_default_and_maximum_page_sizes() {
        let mut original = state();
        original["conversation"] = Value::Array(
            (0..202)
                .map(|index| history_entry(&format!("entry-{index}"), index + 1, ""))
                .collect(),
        );
        assert_eq!(
            query(&original, "plan", None, "read_history", &json!({})).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            50
        );
        assert_eq!(
            query(
                &original,
                "plan",
                None,
                "read_history",
                &json!({"limit":200})
            )
            .unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            200
        );
        let integer_number: Value = serde_json::from_str("{\"limit\":1.0}").unwrap();
        assert_eq!(
            query(&original, "plan", None, "read_history", &integer_number).unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}
