use crate::mcp::{identifier, invalid};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;

const HISTORY_FILTERS: [&str; 2] = ["session_id", "task_id"];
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

fn session_view(session: &Value) -> Value {
    let mut view = session.clone();
    if let Some(object) = view.as_object_mut() {
        object.remove("threads");
        object.insert(
            "status".into(),
            defined(&session["status"])
                .cloned()
                .unwrap_or(json!("idle")),
        );
    }
    view
}

fn project_context(
    state: &Value,
    session: &Value,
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
    let mut project = state["project"].clone();
    if let Some(object) = project.as_object_mut() {
        object.remove("goal");
    }

    let task_view = task.map(|task| {
        let mut view = fields(
            task,
            &["id", "sessionId", "instruction", "input", "attempt"],
        );
        view["source"] = list(state, "conversation")
            .iter()
            .find(|entry| entry["taskId"] == task["id"] && entry["direction"] == "input")
            .and_then(|entry| defined(&entry["source"]))
            .cloned()
            .unwrap_or(json!({"kind":"unknown"}));
        view["attachments"] = json!(crate::attachments::task_files(state, task));
        view
    });

    let work_context = task.and_then(|task| defined(&task["workContext"]));
    let primary_issue = crate::session_model::issue_context_for_session(state, session)
        .or_else(|| {
            let issue_id = work_context.and_then(|ctx| ctx["primaryIssueId"].as_str())?;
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
                "revision": item["revision"]
            }))
        });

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

    let active_issues: Vec<Value> = list(&state["management"], "items")
        .iter()
        .filter(|item| item["kind"] == "issue" && item["archived"] != true)
        .map(|item| {
            json!({
                "id": item["id"],
                "number": item["number"],
                "identifier": format!("I-{}", item["number"].as_u64().unwrap_or(0)),
                "title": item["title"],
                "status": item["status"],
                "priority": item["priority"],
                "issueType": item["issueType"],
                "ownerId": item["ownerId"],
                "parentId": item["parentId"],
                "revision": item["revision"]
            })
        })
        .collect();

    let documents: Vec<Value> = list(&state["management"], "items")
        .iter()
        .filter(|item| {
            item["kind"] == "document"
                && item["archived"] != true
                && !item
                    .get("deletedAt")
                    .is_some_and(|v| !v.is_null() && v != "")
        })
        .map(|item| {
            json!({
                "id": item["id"],
                "number": item["number"],
                "identifier": format!("D-{}", item["number"].as_u64().unwrap_or(0)),
                "title": item["title"],
                "path": item["path"],
                "revision": item["revision"]
            })
        })
        .collect();

    let human_reviews: Vec<Value> = list(state, "humanReviews")
        .iter()
        .map(|review| {
            fields(
                review,
                &[
                    "id",
                    "kind",
                    "reviewKey",
                    "version",
                    "title",
                    "status",
                    "bundleHash",
                    "sessionId",
                    "supersededBy",
                ],
            )
        })
        .collect();

    Ok(json!({
        "project": project,
        "session": session_view(session),
        "primary_issue": primary_issue,
        "task": task_view,
        "active_issues": active_issues,
        "documents": documents,
        "human_reviews": human_reviews,
        "work_context": work_context,
        "current_work_items": current_items,
        "management_tools": list(session, "tools")
            .iter()
            .filter(|tool| {
                tool.as_str().is_some_and(|name| {
                    ["search_project_items", "get_project_item", "update_project_item"]
                        .contains(&name)
                })
            })
            .collect::<Vec<_>>(),
        "collaboration_rules": [
            "Each execution session runs independently against the shared project directory, Issues, and Markdown documents.",
            "When this session is bound to a primary_issue (kind=issue), keep Issue status, ownerId ('user' | 'agent' | null), comments, and acceptance evidence accurate via search_project_items/get_project_item/update_project_item. Read current revisions before editing.",
            "Ending a Turn completes only the current execution turn, not business acceptance of the Issue. Completion or cancellation of an Issue requires an explicit update_project_item call with reason.",
            "Use request_review with kind='question' to ask the user a structured question, or kind='review' (optionally with a stable review_key so newer versions supersede prior pending reviews) to request human confirmation. Finish the Turn while waiting; user answers and review decisions resume on this session's native Thread."
        ]
    }))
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
        if args.get(key).is_some_and(|value| {
            !identifier(value, if key == "session_id" { 100 } else { 128 })
        }) {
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
    let matches = |key: &str, value: &Value| filters[key].is_null() || filters[key] == *value;
    let mut entries: Vec<&Value> = list(state, "conversation")
        .iter()
        .filter(|entry| {
            safe_integer(&entry["seq"]).is_some_and(|seq| seq <= upper)
                && matches("session_id", &entry["sessionId"])
                && matches("task_id", &entry["taskId"])
                && cursor.as_ref().is_none_or(|cursor| {
                    compare_conversation(entry, &cursor["position"]) == Ordering::Greater
                })
        })
        .collect();
    entries.sort_by(|a, b| compare_conversation(a, b));
    let next_cursor = if entries.len() > limit {
        let last = entries[limit - 1];
        let encoded = json!({
            "version": 1,
            "projectId": state["project"]["id"],
            "filters": filters,
            "upperSeq": upper,
            "position": {"id": last["id"], "seq": last["seq"], "createdAt": last["createdAt"]}
        });
        Some(
            URL_SAFE_NO_PAD
                .encode(serde_json::to_vec(&encoded).map_err(|_| invalid("历史游标无法生成。"))?),
        )
    } else {
        None
    };
    Ok(json!({
        "entries": entries.into_iter().take(limit).collect::<Vec<_>>(),
        "next_cursor": next_cursor
    }))
}

pub fn query(
    state: &Value,
    session_id: &str,
    task_id: Option<&str>,
    name: &str,
    args: &Value,
) -> Result<Value, Value> {
    let session = list(state, "sessions")
        .iter()
        .find(|s| s["id"] == session_id)
        .ok_or_else(|| json!({"code":"PERMISSION_DENIED","message":"当前会话身份已失效。"}))?;
    let task = task_id
        .map(|id| {
            list(state, "tasks")
                .iter()
                .find(|task| {
                    task["id"] == id
                        && task["sessionId"] == session_id
                        && task["status"] == "running"
                })
                .ok_or_else(|| {
                    json!({"code":"PERMISSION_DENIED","message":"原生调用不属于当前运行任务。"})
                })
        })
        .transpose()?;
    let object = args
        .as_object()
        .ok_or_else(|| invalid("工具参数必须是 JSON 对象。"))?;
    match name {
        "get_project_context" => project_context(state, session, task, object),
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
            "project": {"id": "project", "name": "fixture", "root": "G:\\fixture", "mode": "codex"},
            "sessions": [
                {
                    "id": "issue-session",
                    "kind": "issue",
                    "primaryIssueId": "issue-1",
                    "name": "I-1 当前问题",
                    "instructions": "",
                    "revision": 2,
                    "tools": ["get_project_context", "read_history", "search_project_items", "get_project_item", "update_project_item"],
                    "threads": {"codex": "internal-thread"}
                },
                {
                    "id": "chat-session",
                    "kind": "chat",
                    "primaryIssueId": null,
                    "name": "默认会话",
                    "instructions": "",
                    "revision": 1,
                    "tools": ["read_history"],
                    "threads": {},
                    "status": "running"
                }
            ],
            "tasks": [
                {
                    "id": "source",
                    "sessionId": "issue-session",
                    "status": "running",
                    "nativeThreadId": "source-thread",
                    "turnId": "source-turn",
                    "runId": "run",
                    "instruction": "原始指令",
                    "input": {"text": " 保留原文\n ", "values": [false, null, 0]},
                    "nativeInput": [{"type": "text", "text": "原始指令"}],
                    "attempt": 1,
                    "workContext": {"primaryIssueId": "issue-1", "references": [], "observed": [{"id": "issue-1"}, {"id": "removed"}]}
                }
            ],
            "conversation": [
                {
                    "id": "input:source",
                    "seq": 1,
                    "sessionId": "issue-session",
                    "taskId": "source",
                    "direction": "input",
                    "source": {"kind": "user"},
                    "createdAt": "2026-01-01T00:00:00Z",
                    "text": " 保留原文\n ",
                    "content": {"nested": [false, null, 0]}
                },
                {
                    "id": "answer",
                    "seq": 2,
                    "sessionId": "chat-session",
                    "taskId": "other",
                    "itemId": "native-answer",
                    "direction": "output",
                    "createdAt": "2026-01-01T00:00:02Z",
                    "text": " 原始回答\n ",
                    "content": {"raw": [false, null, 0]}
                }
            ],
            "humanReviews": [
                {
                    "id": "current-review",
                    "kind": "review",
                    "reviewKey": "release",
                    "version": 1,
                    "title": "发布审查",
                    "status": "pending",
                    "bundleHash": "hash",
                    "sessionId": "issue-session",
                    "supersededBy": null,
                    "privateMaterial": "excluded"
                }
            ],
            "management": {
                "items": [
                    {
                        "id": "issue-1",
                        "kind": "issue",
                        "number": 1,
                        "title": "当前问题",
                        "revision": 7,
                        "status": "doing",
                        "priority": "high",
                        "issueType": "task",
                        "ownerId": "agent",
                        "parentId": null,
                        "archived": false,
                        "body": "正文",
                        "acceptance": "验收"
                    },
                    {
                        "id": "doc-1",
                        "kind": "document",
                        "number": 1,
                        "title": "设计文档",
                        "path": "docs/design.md",
                        "revision": 2,
                        "status": "active",
                        "archived": false
                    }
                ]
            },
            "internalIdentity": {"token": "never-return-this"}
        })
    }

    #[test]
    fn context_exposes_session_primary_issue_and_items_without_graph_or_private_fields() {
        let original = state();
        let value = query(
            &original,
            "issue-session",
            Some("source"),
            "get_project_context",
            &json!({"include_capabilities": false}),
        )
        .unwrap();
        assert_eq!(value["session"]["id"], "issue-session");
        assert!(value["session"].get("threads").is_none());
        assert_eq!(value["primary_issue"]["identifier"], "I-1");
        assert_eq!(value["active_issues"].as_array().unwrap().len(), 1);
        assert_eq!(value["documents"][0]["path"], "docs/design.md");
        assert!(value.get("nodes").is_none());
        assert!(value.get("edges").is_none());
        assert!(value["human_reviews"][0].get("privateMaterial").is_none());
        assert!(!value.to_string().contains("never-return-this"));
    }

    #[test]
    fn read_history_filters_by_session_id_and_paginates_stably() {
        let original = state();
        let filtered = query(
            &original,
            "issue-session",
            None,
            "read_history",
            &json!({"session_id": "issue-session", "limit": 1}),
        )
        .unwrap();
        assert_eq!(filtered["entries"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["entries"][0]["id"], "input:source");
        assert_eq!(filtered["next_cursor"], Value::Null);

        let all_page_1 = query(
            &original,
            "issue-session",
            None,
            "read_history",
            &json!({"limit": 1}),
        )
        .unwrap();
        let cursor = all_page_1["next_cursor"].as_str().unwrap();
        let decoded: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(cursor).unwrap()).unwrap();
        assert_eq!(
            decoded["filters"],
            json!({"session_id": null, "task_id": null})
        );
        let all_page_2 = query(
            &original,
            "issue-session",
            None,
            "read_history",
            &json!({"limit": 1, "cursor": cursor}),
        )
        .unwrap();
        assert_eq!(all_page_2["entries"][0]["id"], "answer");
    }
}
