use serde_json::{json, Value};

fn list(value: &Value, key: &str) -> Vec<Value> {
    value
        .get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(_) => {
            let kind = value["type"].as_str().unwrap_or("");
            if kind == "image" || kind == "localImage" {
                return value["path"]
                    .as_str()
                    .or_else(|| value["url"].as_str())
                    .unwrap_or("图片")
                    .into();
            }
            if kind == "reasoning" {
                for name in ["summary", "content"] {
                    if let Some(parts) = value[name].as_array() {
                        let result = parts
                            .iter()
                            .filter_map(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                            .join("\n\n");
                        if !result.is_empty() {
                            return result;
                        }
                    }
                }
                return value["text"].as_str().unwrap_or("").into();
            }
            if !kind.is_empty() {
                if let Some(s) = value["text"].as_str() {
                    return s.into();
                }
                if !value["content"].is_null() {
                    return text(&value["content"]);
                }
            }
            serde_json::to_string_pretty(value).unwrap_or_default()
        }
        _ => value.to_string(),
    }
}

fn input(state: &Value, task: &Value, earlier: &[Value]) -> Value {
    let messages = list(state, "messages");
    let message = messages.iter().find(|message| {
        !task["incomingMessageId"].is_null() && message["message_id"] == task["incomingMessageId"]
    });
    let mut result = json!({"id":format!("input:{}",task["id"].as_str().unwrap_or("")),"nodeId":task["nodeId"],"taskId":task["id"],"threadId":task["threadId"],"turnId":task["turnId"],"itemId":null,"direction":"input","createdAt":task["createdAt"],"status":task["status"]});
    if let Some(message) = message {
        result["source"] =
            json!({"kind":"node","nodeId":message["fromNodeId"],"name":message["fromName"]});
        result["messageId"] = message["message_id"].clone();
        result["replyTo"] = message["request"]["reply_to"].clone();
        result["content"] = message["request"]["content"].clone();
        result["text"] = json!(message["request"]["content"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(
                || serde_json::to_string_pretty(&message["request"]["content"]).unwrap()
            ));
        return result;
    }
    if let Some(retry) = task["retryOfTaskId"].as_str() {
        if let Some(original) = earlier
            .iter()
            .find(|entry| entry["id"] == format!("input:{retry}"))
        {
            let mut cloned = original.clone();
            for (key, value) in result.as_object().unwrap() {
                cloned[key] = value.clone();
            }
            cloned["completedAt"] = Value::Null;
            cloned.as_object_mut().unwrap().remove("rawItem");
            cloned.as_object_mut().unwrap().remove("nativeRole");
            return cloned;
        }
    }
    let handoffs = list(state, "handoffs");
    let handoff = handoffs.iter().find(|handoff| handoff["id"] == task["id"]);
    let content = task
        .get("nativeInput")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| {
            let mut content = vec![json!({"type":"text","text":task["instruction"]})];
            if handoff.is_some() {
                content.push(json!({"type":"handoff","content":task["input"]}));
            }
            Value::Array(content)
        });
    let input_text = if task["nativeInput"].is_null() && handoff.is_some() {
        format!(
            "{}\n\n{}",
            task["instruction"].as_str().unwrap_or(""),
            task["input"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| serde_json::to_string_pretty(&task["input"]).unwrap())
        )
    } else {
        text(&content)
    };
    result["content"] = content;
    result["text"] = json!(input_text);
    result["source"] = if let Some(handoff) = handoff {
        let tasks = list(state, "tasks");
        let nodes = list(state, "nodes");
        let name = tasks
            .iter()
            .find(|source| source["id"] == handoff["sourceTaskId"])
            .map(|source| source["nodeSnapshot"]["name"].clone())
            .filter(|name| !name.is_null())
            .or_else(|| {
                nodes
                    .iter()
                    .find(|node| node["id"] == handoff["fromNodeId"])
                    .map(|node| node["name"].clone())
            })
            .unwrap_or_else(|| handoff["fromNodeId"].clone());
        json!({"kind":"node","nodeId":handoff["fromNodeId"],"name":name})
    } else {
        json!({"kind":"user"})
    };
    result
}

pub fn migrate(state: &mut Value, reopening: bool) -> Result<(), String> {
    for field in [
        "nodes",
        "tasks",
        "handoffs",
        "activities",
        "archivedNodes",
        "conversation",
        "messages",
        "humanReviews",
    ] {
        if let Some(value) = state.get(field) {
            if value.is_null() && ["archivedNodes", "conversation", "messages"].contains(&field) {
                continue;
            }
            let values = value
                .as_array()
                .ok_or_else(|| format!("Invalid project array: {field}"))?;
            if values.iter().any(|value| !value.is_object()) {
                return Err(format!("Invalid project record: {field}"));
            }
        }
    }
    for node in list(state, "nodes") {
        if !node["id"].is_string() || !node["threads"].is_object() {
            return Err("Invalid project node".into());
        }
    }
    for task in list(state, "tasks") {
        if !task["id"].is_string()
            || !task["nodeId"].is_string()
            || !task["nodeSnapshot"].is_object()
        {
            return Err("Invalid project task".into());
        }
        for field in ["threadId", "turnId"] {
            if !task[field].is_null() && !task[field].is_string() {
                return Err(format!("Invalid task field: {field}"));
            }
        }
    }
    for entry in list(state, "conversation") {
        if !entry["id"].is_string() {
            return Err("Invalid conversation entry".into());
        }
    }
    for field in [
        "edges",
        "groups",
        "conversation",
        "messages",
        "workflowReceipts",
    ] {
        if state[field].is_null() {
            state[field] = json!([]);
        }
    }
    let tasks = list(state, "tasks");
    let project_status = state["project"]["status"].clone();
    let nodes = state["nodes"]
        .as_array_mut()
        .ok_or("项目节点格式不正确。")?;
    for node in nodes.iter_mut() {
        // Legacy defaults are applied on reopen. A new definition keeps the
        // distinction between an omitted option and a configured empty one.
        if reopening {
            if node["model"].is_null() {
                node["model"] = Value::Null;
            }
            for field in ["skills", "plugins"] {
                if node[field].is_null() {
                    node[field] = json!([]);
                }
            }
        }
        if node["status"].is_null() {
            let mine: Vec<_> = tasks
                .iter()
                .filter(|task| task["nodeId"] == node["id"])
                .collect();
            node["status"] = json!(if mine.iter().any(|task| task["status"] == "running") {
                "running"
            } else if mine
                .iter()
                .any(|task| task["status"] == "needs_reconciliation")
            {
                "blocked"
            } else if project_status == "paused" {
                "paused"
            } else if mine
                .iter()
                .any(|task| task["status"] == "queued" || task["status"] == "waiting_source")
            {
                "queued"
            } else if mine
                .last()
                .is_some_and(|task| task["status"] == "completed")
            {
                "completed"
            } else if mine.last().is_some_and(|task| task["status"] == "failed") {
                "blocked"
            } else {
                "idle"
            });
        }
    }
    if state["pauseSnapshot"].is_null() {
        state["pauseSnapshot"] = Value::Array(
            list(state, "nodes")
                .iter()
                .filter(|node| node["status"] == "running")
                .map(|node| node["id"].clone())
                .collect(),
        );
    }
    let mut entries = list(state, "conversation");
    if entries.is_empty() {
        for task in &tasks {
            let generated = input(state, task, &entries);
            if !entries.iter().any(|entry| entry["id"] == generated["id"]) {
                entries.push(generated);
            }
        }
        for activity in list(state, "activities") {
            let Some(kind) = activity["kind"]
                .as_str()
                .filter(|kind| kind.starts_with("message:"))
            else {
                continue;
            };
            if activity["nodeId"].is_null() {
                continue;
            }
            let task = tasks.iter().find(|task| task["id"] == activity["taskId"]);
            let id = if let Some(task) =
                task.filter(|task| !task["threadId"].is_null() && !task["turnId"].is_null())
            {
                format!(
                    "native:{}:{}:{}",
                    task["threadId"].as_str().unwrap(),
                    task["turnId"].as_str().unwrap(),
                    &kind[8..]
                )
            } else {
                format!("legacy:{}", activity["id"])
            };
            let mut entry = json!({"id":id,"nodeId":activity["nodeId"],"taskId":activity["taskId"],"threadId":task.map(|task|task["threadId"].clone()),"turnId":task.map(|task|task["turnId"].clone()),"itemId":&kind[8..],"direction":"output","source":null,"text":activity["text"],"content":{"type":"legacyMessage","text":activity["text"]},"createdAt":activity["createdAt"]});
            if task.is_some_and(|task| task["status"] == "completed") {
                entry["status"] = json!("completed");
            }
            entries.push(entry);
        }
        entries.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));
        for (index, entry) in entries.iter_mut().enumerate() {
            entry["seq"] = json!(index + 1);
        }
    }
    for entry in &mut entries {
        let task = tasks.iter().find(|task| task["id"] == entry["taskId"]);
        let id = entry["id"].as_str().unwrap_or("");
        if id.starts_with("continuation:") && task.is_some() {
            entry["source"] = json!({"kind":"system"});
        } else if entry["direction"] == "input" && !id.starts_with("input:") {
            entry["source"] = json!({"kind":"unknown"});
        } else if entry["direction"] != "input" && entry["source"].is_null() {
            entry["source"]=task.map(|task|json!({"kind":"node","nodeId":task["nodeId"],"name":task["nodeSnapshot"]["name"]})).unwrap_or_else(||json!({"kind":"unknown"}));
        }
        if entry["direction"] == "input" && !entry["messageId"].is_null() {
            continue;
        }
        if entry["rawItem"].is_null() {
            if !entry["content"]["native"].is_null() {
                entry["rawItem"] = entry["content"]["native"].clone();
            } else if entry["content"]["type"].is_string()
                && entry["content"]["type"] != "legacyMessage"
            {
                entry["rawItem"] = entry["content"].clone();
            }
        }
        if entry["nativeRole"].is_null() {
            let role = match entry["rawItem"]["type"].as_str().unwrap_or("") {
                "userMessage" => Some("user"),
                "agentMessage" | "reasoning" => Some("assistant"),
                "commandExecution" | "fileChange" | "mcpToolCall" | "webSearch" | "imageView" => {
                    Some("tool")
                }
                _ => None,
            };
            if let Some(role) = role {
                entry["nativeRole"] = json!(role);
            }
        }
    }
    // ProjectStore.save updates the current input's persisted task facts after legacy migration.
    for entry in &mut entries {
        let task = tasks
            .iter()
            .find(|task| entry["direction"] == "input" && task["id"] == entry["taskId"]);
        if let Some(task) = task {
            let current = if task["resumeCount"].as_u64().unwrap_or(0) > 0 {
                format!(
                    "continuation:{}:{}",
                    task["id"].as_str().unwrap(),
                    task["resumeCount"]
                )
            } else {
                format!("input:{}", task["id"].as_str().unwrap())
            };
            if entry["id"] == current
                && (entry["turnId"].is_null() || entry["turnId"] == task["turnId"])
            {
                entry["status"] = task["status"].clone();
                if entry["threadId"].is_null() {
                    entry["threadId"] = task["threadId"].clone();
                }
                if entry["turnId"].is_null() {
                    entry["turnId"] = task["turnId"].clone();
                }
                if task["status"] != "paused" {
                    entry["completedAt"] = task["finishedAt"].clone();
                }
            }
        }
    }
    state["conversation"] = Value::Array(entries);
    Ok(())
}
