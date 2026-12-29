use crate::native_session::NativeSession;
use mixcat_engine::codex::CodexError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
};

pub fn history_for_mode(
    session: &NativeSession,
    state: &mut Value,
    node_id: &str,
    mode: &str,
) -> Result<bool, String> {
    history_with_mode(
        |method, params| session.rpc(method, params),
        state,
        node_id,
        Some(mode),
    )
}

#[cfg(test)]
fn history_with(
    rpc: impl FnMut(&str, Value) -> Result<Value, CodexError>,
    destination: &mut Value,
    node_id: &str,
) -> Result<bool, String> {
    history_with_mode(rpc, destination, node_id, None)
}

fn history_with_mode(
    mut rpc: impl FnMut(&str, Value) -> Result<Value, CodexError>,
    destination: &mut Value,
    node_id: &str,
    explicit_mode: Option<&str>,
) -> Result<bool, String> {
    let mut candidate = destination.clone();
    let state = &mut candidate;
    let node = state["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(state["archivedNodes"].as_array().into_iter().flatten())
        .find(|node| node["id"] == node_id)
        .ok_or("节点不存在。")?
        .clone();
    let mode = match explicit_mode {
        Some(mode) => mode,
        None => state["project"]["mode"]
            .as_str()
            .ok_or("项目运行模式无效。")?,
    };
    let Some(thread_id) = node["threads"][mode]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
    else {
        return Ok(false);
    };
    let mut cursor = None;
    let mut seen = HashSet::new();
    let mut legacy = false;
    loop {
        let mut params = json!({"threadId":thread_id,"sortDirection":"asc","limit":100});
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let page = match rpc("thread/items/list", params) {
            Ok(page) => page,
            Err(error)
                if error.code == Some(-32601)
                    || error
                        .message
                        .contains("Unsupported deterministic demo method") =>
            {
                legacy = true;
                break;
            }
            Err(error) => return Err(error.message),
        };
        let Some(entries) = page["data"].as_array() else {
            legacy = true;
            break;
        };
        for entry in entries {
            import_item(state, &node, &thread_id, entry)?;
        }
        cursor = match &page["nextCursor"] {
            Value::Null => None,
            Value::String(cursor) if !cursor.is_empty() => Some(cursor.clone()),
            _ => return Err("原生历史分页游标无效。".into()),
        };
        let Some(next) = &cursor else {
            break;
        };
        if !seen.insert(next.clone()) {
            return Err("原生历史返回了重复分页游标。".into());
        }
    }
    if legacy {
        let result = rpc(
            "thread/read",
            json!({"threadId":thread_id,"includeTurns":true}),
        )
        .map_err(|error| error.message)?;
        let thread = &result["thread"];
        let turns = thread["turns"].as_array().ok_or("原生历史会话响应无效。")?;
        if !thread["id"].is_null() && thread["id"] != thread_id {
            return Err("原生历史返回了不同会话。".into());
        }
        for turn in turns {
            if !turn["id"].is_string() {
                return Err("原生历史轮次无效。".into());
            }
            let millis = |field: &str| -> Result<Value, String> {
                if turn[field].is_null() {
                    return Ok(Value::Null);
                }
                let value = turn[field]
                    .as_f64()
                    .map(|seconds| seconds * 1000.0)
                    .filter(|millis| millis.is_finite())
                    .ok_or("原生历史时间无效。")?;
                let value = json!(value);
                timestamp(&value)?;
                Ok(value)
            };
            let started = millis("startedAt")?;
            let completed = millis("completedAt")?;
            if !turn["items"].is_null() && !turn["items"].is_array() {
                return Err("原生历史条目无效。".into());
            }
            for item in list(turn, "items") {
                import_item(
                    state,
                    &node,
                    &thread_id,
                    &json!({"turnId":turn["id"],"item":item,"startedAtMs":started,"completedAtMs":completed}),
                )?;
            }
        }
    }
    *destination = candidate;
    Ok(false)
}

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn timestamp(value: &Value) -> Result<Option<String>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let millis = value
        .as_f64()
        .filter(|number| number.is_finite() && number.abs() <= 8_640_000_000_000_000.0)
        .ok_or("原生历史时间无效。")?;
    chrono::DateTime::from_timestamp_millis(millis as i64)
        .map(|at| Some(at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)))
        .ok_or_else(|| "原生历史时间无效。".into())
}

fn content_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(content_text)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(_) => {
            let kind = value["type"].as_str().unwrap_or("");
            if kind == "reasoning" {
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
                return value["text"].as_str().unwrap_or("").into();
            }
            if !kind.is_empty() {
                if let Some(text) = value["text"].as_str() {
                    return text.into();
                }
                if !value["content"].is_null() {
                    return content_text(&value["content"]);
                }
            }
            match kind {
                "mcpToolCall" => format!(
                    "{}{}{}",
                    value["server"].as_str().unwrap_or(""),
                    if value["server"]
                        .as_str()
                        .is_some_and(|server| !server.is_empty())
                    {
                        " / "
                    } else {
                        ""
                    },
                    value["tool"].as_str().unwrap_or("MCP 工具")
                ),
                "commandExecution" | "fileChange" => {
                    let mut text = if kind == "commandExecution" {
                        value["command"].as_str().unwrap_or("执行命令").into()
                    } else {
                        list(value, "changes")
                            .iter()
                            .filter_map(|change| change["path"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n")
                    };
                    if let Some(output) = value["aggregatedOutput"]
                        .as_str()
                        .filter(|text| !text.is_empty())
                    {
                        text.push('\n');
                        text.push_str(output);
                    }
                    text
                }
                "image" | "localImage" => value["path"]
                    .as_str()
                    .or_else(|| value["url"].as_str())
                    .unwrap_or("图片")
                    .into(),
                _ => serde_json::to_string_pretty(value).unwrap_or_default(),
            }
        }
        _ => value.to_string(),
    }
}

pub(crate) fn ensure_input(state: &mut Value, task: &Value) -> Result<(), String> {
    let id = format!("input:{}", task["id"].as_str().unwrap_or(""));
    if list(state, "conversation")
        .iter()
        .any(|entry| entry["id"] == id)
    {
        return Ok(());
    }
    let message = list(state, "messages").iter().find(|message| {
        !task["incomingMessageId"].is_null() && message["message_id"] == task["incomingMessageId"]
    });
    let handoff = list(state, "handoffs")
        .iter()
        .find(|handoff| handoff["id"] == task["id"]);
    let content = message
        .map(|message| message["request"]["content"].clone())
        .unwrap_or_else(|| {
            task.get("nativeInput")
                .filter(|input| !input.is_null())
                .cloned()
                .unwrap_or_else(|| {
                    let mut parts = vec![json!({"type":"text","text":task["instruction"]})];
                    if handoff.is_some() {
                        parts.push(json!({"type":"handoff","content":task["input"]}));
                    }
                    json!(parts)
                })
        });
    let text = if message.is_some() {
        content
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| serde_json::to_string_pretty(&content).unwrap_or_default())
    } else if task["nativeInput"].is_null() && handoff.is_some() {
        format!("{}\n\n{}",task["instruction"].as_str().unwrap_or(""),task["input"].as_str().map(str::to_owned).unwrap_or_else(||serde_json::to_string_pretty(&task["input"]).unwrap_or_default()))
    } else {
        content_text(&content)
    };
    let source = if let Some(message) = message {
        json!({"kind":"node","nodeId":message["fromNodeId"],"name":message["fromName"]})
    } else if let Some(handoff) = handoff {
        let name = list(state, "tasks")
            .iter()
            .find(|source| source["id"] == handoff["sourceTaskId"])
            .map(|source| source["nodeSnapshot"]["name"].clone())
            .filter(|name| !name.is_null())
            .or_else(|| {
                list(state, "nodes")
                    .iter()
                    .find(|node| node["id"] == handoff["fromNodeId"])
                    .map(|node| node["name"].clone())
            })
            .unwrap_or_else(|| handoff["fromNodeId"].clone());
        json!({"kind":"node","nodeId":handoff["fromNodeId"],"name":name})
    } else {
        json!({"kind":"user"})
    };
    let mut entry = json!({"id":id,"seq":list(state,"conversation").last().and_then(|entry|entry["seq"].as_u64()).unwrap_or(0)+1,"nodeId":task["nodeId"],"taskId":task["id"],"threadId":task["threadId"],"turnId":task["turnId"],"itemId":null,"direction":"input","source":source,"content":content,"text":text,"createdAt":task["createdAt"],"status":task["status"]});
    if let Some(message) = message {
        entry["messageId"] = message["message_id"].clone();
        entry["replyTo"] = message["request"]["reply_to"].clone();
    }
    state["conversation"]
        .as_array_mut()
        .ok_or("项目会话记录无效。")?
        .push(entry);
    Ok(())
}

pub(crate) fn import_item(
    state: &mut Value,
    node: &Value,
    thread_id: &str,
    entry: &Value,
) -> Result<(), String> {
    let item = &entry["item"];
    let Some(item_id) = item["id"].as_str() else {
        return Ok(());
    };
    let Some(kind) = item["type"].as_str() else {
        return Ok(());
    };
    let turn_id = entry["turnId"].as_str().ok_or("原生历史轮次无效。")?;
    let task = list(state, "tasks")
        .iter()
        .find(|task| {
            task["steering"].is_null()
                && task["threadId"] == thread_id
                && (task["turnId"] == turn_id
                    || list(task, "previousTurnIds").iter().any(|id| id == turn_id))
        })
        .cloned();
    let steered = if kind == "userMessage" && item["clientId"].is_string() {
        list(state, "tasks").iter().position(|task| {
            !task["steering"].is_null()
                && task["id"] == item["clientId"]
                && task["nodeId"] == node["id"]
                && task["threadId"] == thread_id
                && task["turnId"] == turn_id
        })
    } else {
        None
    };
    if let Some(index) = steered {
        ensure_input(state, &state["tasks"][index].clone())?;
    }
    let id = format!("native:{thread_id}:{turn_id}:{item_id}");
    let conversation = list(state, "conversation");
    let mut position = if let Some(index) = steered {
        conversation.iter().position(|record| {
            record["id"]
                == format!(
                    "input:{}",
                    state["tasks"][index]["id"].as_str().unwrap_or("")
                )
        })
    } else {
        conversation.iter().position(|record| {
            record["id"] == id
                || (record["threadId"] == thread_id
                    && record["turnId"] == turn_id
                    && record["itemId"] == item_id)
        })
    };
    if position.is_none() && kind == "userMessage" {
        if let Some(task) = &task {
            position = conversation.iter().position(|record| {
                record["taskId"] == task["id"]
                    && record["direction"] == "input"
                    && record["turnId"] == turn_id
                    && record["itemId"].is_null()
            });
            if position.is_none()
                && (task["turnId"].is_null() || task["turnId"] == turn_id)
                && !list(task, "previousTurnIds").iter().any(|id| id == turn_id)
            {
                let input_id = if task["resumeCount"].as_u64().unwrap_or(0) > 0 {
                    format!(
                        "continuation:{}:{}",
                        task["id"].as_str().unwrap_or(""),
                        task["resumeCount"]
                    )
                } else {
                    format!("input:{}", task["id"].as_str().unwrap_or(""))
                };
                position = conversation
                    .iter()
                    .position(|record| record["id"] == input_id && record["itemId"].is_null());
            }
        }
    }
    let created_at = timestamp(&entry["startedAtMs"])?.unwrap_or_default();
    let completed_at = timestamp(&entry["completedAtMs"])?;
    let completed = !entry["completedAtMs"].is_null()
        || task
            .as_ref()
            .is_some_and(|task| task["status"] == "completed");
    if position.is_some_and(|position| {
        let record = &conversation[position];
        (steered.is_none() || !record["rawItem"].is_null())
            && (!record["completedAt"].is_null() || record["status"] == "completed")
            && ((!completed && item["status"] != "completed")
                || item["status"]
                    .as_str()
                    .is_some_and(|status| ["inProgress", "running", "started"].contains(&status)))
    }) {
        return Ok(());
    }
    let mut record = position.map(|position|conversation[position].clone()).unwrap_or_else(|| {
        json!({"id":id,"seq":conversation.iter().filter_map(|entry|entry["seq"].as_u64()).max().unwrap_or(0)+1,"nodeId":node["id"],"taskId":task.as_ref().map(|task|task["id"].clone()),"threadId":thread_id,"turnId":turn_id,"itemId":item_id,"direction":if kind == "userMessage" {"input"} else if ["agentMessage","reasoning"].contains(&kind) {"output"} else {"event"},"source":if kind == "userMessage" {json!({"kind":"unknown"})} else {json!({"kind":"node","nodeId":node["id"],"name":task.as_ref().map(|task|&task["nodeSnapshot"]["name"]).filter(|name|!name.is_null()).unwrap_or(&node["name"])})},"text":"","content":null,"createdAt":created_at})
    });
    record["threadId"] = json!(thread_id);
    record["turnId"] = json!(turn_id);
    record["itemId"] = json!(item_id);
    record["fromHistory"] = json!(true);
    record["nativeRole"] = json!(if kind == "userMessage" {
        "user"
    } else if ["agentMessage", "reasoning"].contains(&kind) {
        "assistant"
    } else {
        "tool"
    });
    record["rawItem"] = item.clone();
    let input = record["direction"] == "input"
        && record["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("input:") || id.starts_with("continuation:"));
    if input {
        if record["messageId"].is_null() && record["content"]["type"] != "reviewDecision" {
            let content = record["content"].clone();
            record["content"] = json!({"input":if content.is_array(){content}else{content["input"].clone()},"native":item});
        }
    } else {
        record["content"] = item.clone();
        record["text"] = json!(content_text(item));
    }
    record["status"] = item
        .get("status")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| json!(if completed { "completed" } else { "inProgress" }));
    if let Some(at) = completed_at {
        record["completedAt"] = json!(at);
    } else if completed && record["completedAt"].is_null() {
        record["completedAt"] = json!(created_at);
    }
    if let Some(index) = steered {
        let task = &state["tasks"][index];
        if task["steering"] == "unknown"
            && !list(state, "tasks")
                .iter()
                .enumerate()
                .any(|(other_index, other)| {
                    other_index != index
                        && other["nodeId"] == node["id"]
                        && other["status"] == "needs_reconciliation"
                })
        {
            if let Some(node) = state["nodes"]
                .as_array_mut()
                .and_then(|nodes| nodes.iter_mut().find(|entry| entry["id"] == node["id"]))
            {
                if node["status"] == "blocked" {
                    node["status"] = json!("idle");
                }
            }
        }
        let at = if created_at.is_empty() {
            crate::workflow::now()
        } else {
            created_at.clone()
        };
        let task = &mut state["tasks"][index];
        task["steering"] = json!("accepted");
        task["status"] = json!("completed");
        task["error"] = Value::Null;
        if task["finishedAt"].is_null() {
            task["finishedAt"] = json!(at);
        }
        record["status"] = json!("steered");
        if record["completedAt"].is_null() {
            record["completedAt"] = json!(at);
        }
    }
    if let Some(position) = position {
        state["conversation"][position] = record;
    } else {
        state["conversation"]
            .as_array_mut()
            .ok_or("项目会话记录无效。")?
            .push(record);
    }
    Ok(())
}

pub fn catalog(session: &NativeSession, root: &Path) -> Result<Value, String> {
    discover(session, root, false)
}

pub fn catalog_reload(session: &NativeSession, root: &Path) -> Result<Value, String> {
    discover(session, root, true)
}

fn discover(session: &NativeSession, root: &Path, reload: bool) -> Result<Value, String> {
    let host = env::var_os("MIXCAT_HOST_CODEX_HOME")
        .or_else(|| env::var_os("CODEX_HOME"))
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|home| PathBuf::from(home).join(".codex"))
        });
    catalog_with(
        |method, mut params| {
            if reload && method == "skills/list" {
                params["forceReload"] = json!(true);
            }
            session.rpc(method, params)
        },
        root,
        host.as_deref(),
    )
}

fn catalog_with(
    mut rpc: impl FnMut(&str, Value) -> Result<Value, CodexError>,
    root: &Path,
    host: Option<&Path>,
) -> Result<Value, String> {
    let mut models = Vec::new();
    let mut skills = Vec::new();
    let mut plugins = Vec::new();
    let mut hooks = Vec::new();
    let mut mcp = Vec::new();
    let mut errors = Vec::new();
    let project_plugins =
        cached_plugins(&root.join(".mixcat").join("codex")).unwrap_or_else(|_| {
            errors.push("项目插件缓存元数据无法读取，请核对已有安装。".into());
            Vec::new()
        });
    if let Err(error) = load_models(&mut rpc, &mut models) {
        errors.push(format!("model/list: {error}"));
    }
    if let Err(error) = load_skills(&mut rpc, root, &mut skills, &mut errors) {
        errors.push(format!("skills/list: {error}"));
    }
    if let Err(error) = load_plugins(&mut rpc, root, &project_plugins, &mut plugins, &mut errors) {
        errors.push(format!("plugin/installed: {error}"));
    }
    if let Some(host) = host {
        match cached_plugins(host) {
            Ok(cached) => {
                for mut plugin in cached {
                    if !plugins.iter().any(|entry| entry["id"] == plugin["id"]) {
                        plugin["installed"] = json!(false);
                        plugins.push(plugin);
                    }
                }
            }
            Err(error) => errors.push(format!("宿主插件目录: {error}")),
        }
    }
    if let Err(error) = load_hooks(&mut rpc, root, &mut hooks, &mut errors) {
        errors.push(format!("hooks/list: {error}"));
    }
    if let Err(error) = load_mcp(&mut rpc, &mut mcp, &mut errors) {
        errors.push(format!("mcpServerStatus/list: {error}"));
    }
    Ok(
        json!({"models":models,"skills":skills,"plugins":plugins,"hooks":hooks,"mcpServers":mcp,"errors":errors}),
    )
}

fn decimal_order(left: &str, right: &str) -> Ordering {
    let a = left.trim_start_matches('0');
    let b = right.trim_start_matches('0');
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

fn semver(value: &str) -> Option<([&str; 3], Option<Vec<&str>>)> {
    let (value, build) = value
        .split_once('+')
        .map(|(left, right)| (left, Some(right)))
        .unwrap_or((value, None));
    if build.is_some_and(|part| {
        part.is_empty()
            || !part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte))
    }) {
        return None;
    }
    let (version, prerelease) = value
        .split_once('-')
        .map(|(left, right)| (left, Some(right)))
        .unwrap_or((value, None));
    if prerelease.is_some_and(|part| {
        part.is_empty()
            || !part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte))
    }) {
        return None;
    }
    let parts = version.split('.').collect::<Vec<_>>();
    if parts.len() != 3
        || parts.iter().any(|part| {
            part.is_empty()
                || !part.bytes().all(|byte| byte.is_ascii_digit())
                || (part.len() > 1 && part.starts_with('0'))
        })
    {
        return None;
    }
    Some((
        [parts[0], parts[1], parts[2]],
        prerelease.map(|part| part.split('.').collect()),
    ))
}

fn version_order(left: &str, right: &str) -> Ordering {
    if left == "local" || right == "local" {
        return (left == "local").cmp(&(right == "local"));
    }
    let (Some((a, pre_a)), Some((b, pre_b))) = (semver(left), semver(right)) else {
        return left.cmp(right);
    };
    for (a, b) in a.into_iter().zip(b) {
        let order = decimal_order(a, b);
        if order != Ordering::Equal {
            return order;
        }
    }
    match (pre_a, pre_b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(a), Some(b)) => {
            for (a, b) in a.iter().zip(&b) {
                if a == b {
                    continue;
                }
                let numeric_a = !a.is_empty() && a.bytes().all(|byte| byte.is_ascii_digit());
                let numeric_b = !b.is_empty() && b.bytes().all(|byte| byte.is_ascii_digit());
                return match (numeric_a, numeric_b) {
                    (true, true) => decimal_order(a, b),
                    (true, false) => Ordering::Less,
                    (false, true) => Ordering::Greater,
                    _ => a.cmp(b),
                };
            }
            a.len().cmp(&b.len())
        }
    }
}

fn directories(path: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let mut entries = fs::read_dir(path)
        .map_err(|error| error.to_string())?
        .map(|entry| {
            let entry = entry.map_err(|error| error.to_string())?;
            let kind = entry.file_type().map_err(|error| error.to_string())?;
            Ok(kind.is_dir().then(|| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                )
            }))
        })
        .collect::<Result<Vec<_>, String>>()?
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
    Ok(entries)
}

fn capability_fingerprint(path: &Path) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut pending = vec![path.to_path_buf()];
    while let Some(path) = pending.pop() {
        let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        let path_text = path.to_string_lossy();
        hash.update(
            if cfg!(windows) {
                path_text.replace('/', "\\")
            } else {
                path_text.into_owned()
            }
            .as_bytes(),
        );
        #[cfg(windows)]
        let linked = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let linked = metadata.is_symlink();
        if linked {
            hash.update(
                fs::read_link(&path)
                    .map_err(|error| error.to_string())?
                    .to_string_lossy()
                    .as_bytes(),
            );
        } else if metadata.is_dir() {
            let mut entries = fs::read_dir(&path)
                .map_err(|error| error.to_string())?
                .map(|entry| {
                    entry
                        .map(|entry| entry.path())
                        .map_err(|error| error.to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
            entries.sort_by(|left, right| {
                left.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .encode_utf16()
                    .cmp(right.file_name().unwrap().to_string_lossy().encode_utf16())
            });
            pending.extend(entries);
        } else {
            hash.update(fs::read(&path).map_err(|error| error.to_string())?);
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn cached_plugins(home: &Path) -> Result<Vec<Value>, String> {
    let root = home.join("plugins").join("cache");
    let mut plugins = Vec::new();
    if !root.try_exists().map_err(|error| error.to_string())? {
        return Ok(plugins);
    }
    let safe_name = |name: &str| {
        name.as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    };
    for (marketplace, marketplace_path) in directories(&root)?
        .into_iter()
        .filter(|(name, _)| safe_name(name))
    {
        for (name, base) in directories(&marketplace_path)?
            .into_iter()
            .filter(|(name, _)| safe_name(name))
        {
            let mut versions = directories(&base)?
                .into_iter()
                .filter(|(name, _)| {
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"_.+-".contains(&byte))
                })
                .collect::<Vec<_>>();
            versions.sort_by(|(a, _), (b, _)| version_order(b, a));
            for (version, source) in versions {
                let manifest = [
                    source.join(".codex-plugin").join("plugin.json"),
                    source.join(".claude-plugin").join("plugin.json"),
                    source.join(".cursor-plugin").join("plugin.json"),
                    source.join("plugin.json"),
                ]
                .into_iter()
                .find(|path| fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file()));
                let Some(manifest) = manifest else {
                    continue;
                };
                let metadata: Value =
                    serde_json::from_slice(&fs::read(manifest).map_err(|error| error.to_string())?)
                        .map_err(|error| error.to_string())?;
                if !metadata.is_object() {
                    return Err("Invalid plugin cache metadata".into());
                }
                if metadata["name"] != name {
                    continue;
                }
                let mut plugin = json!({"id":format!("{name}@{marketplace}"),"name":name,"version":metadata["version"].as_str().unwrap_or(&version),"fingerprint":capability_fingerprint(&base)?});
                if metadata["description"].is_string() {
                    plugin["description"] = metadata["description"].clone();
                }
                plugins.push(plugin);
                break;
            }
        }
    }
    Ok(plugins)
}

fn native_errors(method: &str, entries: &Value, errors: &mut Vec<String>) {
    for entry in entries.as_array().into_iter().flatten() {
        if let Some(message) = entry["message"].as_str() {
            errors.push(format!("{method}: {message}"));
        }
    }
}

fn next_cursor(
    page: &Value,
    seen: &mut HashSet<String>,
    error: &str,
) -> Result<Option<String>, String> {
    match &page["nextCursor"] {
        Value::Null => Ok(None),
        Value::String(cursor) if !cursor.is_empty() && seen.insert(cursor.clone()) => {
            Ok(Some(cursor.clone()))
        }
        _ => Err(error.into()),
    }
}

pub(crate) fn load_models(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, CodexError>,
    models: &mut Vec<Value>,
) -> Result<(), String> {
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let mut params = json!({"limit":100});
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let response = rpc("model/list", params).map_err(|error| error.message)?;
        for model in response["data"]
            .as_array()
            .ok_or("Invalid model catalog response")?
        {
            if !model["model"].is_string() || !model["displayName"].is_string() {
                return Err("Invalid model catalog entry".into());
            }
            if let Some(options) = model.get("supportedReasoningEfforts") {
                if !options.as_array().is_some_and(|options| {
                    options.iter().all(|option| {
                        option["reasoningEffort"]
                            .as_str()
                            .is_some_and(|effort| !effort.trim().is_empty())
                            && option["description"].is_string()
                    })
                }) {
                    return Err("Invalid model reasoning effort options".into());
                }
            }
            if let Some(default) = model
                .get("defaultReasoningEffort")
                .filter(|value| !value.is_null())
            {
                if !default
                    .as_str()
                    .is_some_and(|effort| !effort.trim().is_empty())
                {
                    return Err("Invalid model default reasoning effort".into());
                }
            }
            if !models.iter().any(|entry| entry["id"] == model["model"]) {
                let mut entry = json!({"id":model["model"],"name":model["displayName"],"isDefault":model["isDefault"] == true});
                if let Some(options) = model.get("supportedReasoningEfforts") {
                    entry["supportedReasoningEfforts"]=json!(options.as_array().unwrap().iter().map(|option|json!({"reasoningEffort":option["reasoningEffort"],"description":option["description"]})).collect::<Vec<_>>());
                }
                if let Some(default) = model.get("defaultReasoningEffort") {
                    entry["defaultReasoningEffort"] = default.clone();
                }
                models.push(entry);
            }
        }
        cursor = next_cursor(
            &response,
            &mut seen,
            "Invalid or repeated model catalog cursor",
        )?;
        if cursor.is_none() {
            return Ok(());
        }
    }
}

fn load_skills(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, CodexError>,
    root: &Path,
    skills: &mut Vec<Value>,
    errors: &mut Vec<String>,
) -> Result<(), String> {
    let response = rpc("skills/list", json!({"cwds":[root]})).map_err(|error| error.message)?;
    for group in response["data"]
        .as_array()
        .ok_or("Invalid skills response")?
    {
        native_errors("skills/list", &group["errors"], errors);
        for skill in group["skills"].as_array().ok_or("Invalid skills entry")? {
            if !truthy(&skill["enabled"]) {
                continue;
            }
            if !skill["name"].is_string() || !skill["path"].is_string() {
                return Err("Invalid skill".into());
            }
            if !skills.iter().any(|entry| entry["path"] == skill["path"]) {
                let mut entry = json!({"name":skill["name"],"path":skill["path"]});
                if skill["description"].is_string() {
                    entry["description"] = skill["description"].clone();
                }
                skills.push(entry);
            }
        }
    }
    Ok(())
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

fn load_plugins(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, CodexError>,
    root: &Path,
    cached_plugins: &[Value],
    plugins: &mut Vec<Value>,
    errors: &mut Vec<String>,
) -> Result<(), String> {
    let response =
        rpc("plugin/installed", json!({"cwds":[root]})).map_err(|error| error.message)?;
    let marketplaces = response["marketplaces"]
        .as_array()
        .ok_or("Invalid installed plugins response")?;
    native_errors(
        "plugin/installed",
        &response["marketplaceLoadErrors"],
        errors,
    );
    for marketplace in marketplaces {
        for plugin in marketplace["plugins"]
            .as_array()
            .ok_or("Invalid plugin marketplace")?
        {
            if !truthy(&plugin["installed"]) {
                continue;
            }
            if !plugin["id"].is_string() || !plugin["name"].is_string() {
                return Err("Invalid installed plugin".into());
            }
            if !plugins.iter().any(|entry| entry["id"] == plugin["id"]) {
                let mut entry = json!({"id":plugin["id"],"name":plugin["interface"]["displayName"].as_str().map(str::to_owned).unwrap_or_else(||plugin["name"].as_str().unwrap().into())});
                if !truthy(&plugin["enabled"]) {
                    entry["enabled"] = json!(false);
                }
                if plugin["interface"]["shortDescription"].is_string() {
                    entry["description"] = plugin["interface"]["shortDescription"].clone();
                }
                let cached = cached_plugins
                    .iter()
                    .find(|entry| entry["id"] == plugin["id"]);
                let version = plugin["version"]
                    .as_str()
                    .or_else(|| cached.and_then(|entry| entry["version"].as_str()));
                if let Some(version) = version.filter(|version| !version.is_empty()) {
                    entry["version"] = json!(version);
                }
                if let Some(cached) = cached {
                    entry["fingerprint"] = cached["fingerprint"].clone();
                }
                plugins.push(entry);
            }
        }
    }
    Ok(())
}

pub fn runtime_capabilities(session: &NativeSession, root: &Path, thread: &str) -> Value {
    let (mut hooks, mut servers, mut errors) = (vec![], vec![], vec![]);
    let mut rpc = |method: &str, mut params: Value| {
        if method == "mcpServerStatus/list" {
            params["threadId"] = json!(thread);
        }
        session.rpc(method, params)
    };
    if let Err(error) = load_hooks(&mut rpc, root, &mut hooks, &mut errors) {
        errors.push(format!("hooks/list: {error}"));
    }
    if let Err(error) = load_mcp(&mut rpc, &mut servers, &mut errors) {
        errors.push(format!("mcpServerStatus/list: {error}"));
    }
    json!({"hooks":hooks,"mcpServers":servers,"errors":errors})
}

fn load_hooks(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, CodexError>,
    root: &Path,
    hooks: &mut Vec<Value>,
    errors: &mut Vec<String>,
) -> Result<(), String> {
    let response = rpc("hooks/list", json!({"cwds":[root]})).map_err(|error| error.message)?;
    for group in response["data"]
        .as_array()
        .ok_or("原生 hooks 目录响应无效。")?
    {
        let entries = group["hooks"].as_array().ok_or("原生 hooks 条目无效。")?;
        native_errors("hooks/list", &group["errors"], errors);
        for warning in list(group, "warnings").iter().filter_map(Value::as_str) {
            errors.push(format!("hooks/list: {warning}"));
        }
        for hook in entries {
            if ["eventName", "sourcePath", "key", "trustStatus"]
                .iter()
                .any(|key| !hook[*key].is_string())
                || !hook["enabled"].is_boolean()
            {
                return Err("原生 hook 状态无效。".into());
            }
            let mut entry = json!({"eventName":hook["eventName"],"enabled":hook["enabled"],"trustStatus":hook["trustStatus"],"sourcePath":hook["sourcePath"],"key":hook["key"],"currentHash":hook["currentHash"].as_str()});
            if hook["command"].is_string() {
                entry["command"] = hook["command"].clone();
            }
            if let Some(matcher) = hook
                .get("matcher")
                .filter(|value| value.is_null() || value.is_string())
            {
                entry["matcher"] = matcher.clone();
            }
            hooks.push(entry);
        }
    }
    Ok(())
}

fn load_mcp(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, CodexError>,
    servers: &mut Vec<Value>,
    errors: &mut Vec<String>,
) -> Result<(), String> {
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let mut params = json!({"limit":100});
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let response = rpc("mcpServerStatus/list", params).map_err(|error| error.message)?;
        for server in response["data"]
            .as_array()
            .ok_or("原生 MCP 状态响应无效。")?
        {
            let name = server["name"].as_str().ok_or("原生 MCP 状态条目无效。")?;
            let tools = server["tools"]
                .as_object()
                .ok_or("原生 MCP 状态条目无效。")?;
            let status = if server["toolsError"]
                .as_str()
                .is_some_and(|error| !error.is_empty())
            {
                "failed"
            } else {
                server["runtimeStatus"].as_str().unwrap_or("unknown")
            };
            servers.push(json!({"name":name,"toolCount":tools.len(),"status":status}));
            if truthy(&server["toolsError"]) {
                errors.push(format!("MCP「{name}」工具发现失败。"));
            }
        }
        cursor = next_cursor(&response, &mut seen, "原生 MCP 状态分页游标无效。")?;
        if cursor.is_none() {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, path::PathBuf};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let project = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .parent()
                .unwrap();
            let mut bytes = [0; 12];
            getrandom::fill(&mut bytes).unwrap();
            let id = bytes
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let root = project
                .join(".runtime/migration-task1/session-queries")
                .join(id);
            assert!(root.starts_with(project));
            crate::paths::check_root(&root).unwrap();
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn plugin(
            &self,
            base: &str,
            marketplace: &str,
            name: &str,
            version: &str,
            metadata: Value,
        ) {
            let source = self
                .0
                .join(base)
                .join("plugins/cache")
                .join(marketplace)
                .join(name)
                .join(version)
                .join(".codex-plugin");
            assert!(source.starts_with(&self.0));
            crate::paths::check_root(&source).unwrap();
            fs::create_dir_all(&source).unwrap();
            fs::write(
                source.join("plugin.json"),
                serde_json::to_vec(&metadata).unwrap(),
            )
            .unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            if crate::paths::check_root(&self.0).is_ok() {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
    }

    fn empty_catalog(method: &str) -> Value {
        match method {
            "model/list" | "mcpServerStatus/list" => json!({"data":[],"nextCursor":null}),
            "skills/list" | "hooks/list" => json!({"data":[]}),
            "plugin/installed" => json!({"marketplaces":[]}),
            other => panic!("Unexpected catalog method: {other}"),
        }
    }

    fn project() -> Value {
        json!({"project":{"mode":"codex"},"nodes":[{"id":"node","name":"Writer","threads":{"codex":"old-thread"}}],"archivedNodes":[],"tasks":[],"conversation":[]})
    }

    #[test]
    fn stored_thread_history_imports_native_output_without_starting_a_turn() {
        let mut state = project();
        let pending = history_with(
            |method, params| {
                assert_eq!(method, "thread/items/list");
                assert_eq!(params, json!({"threadId":"old-thread","sortDirection":"asc","limit":100}));
                Ok(json!({"data":[{"turnId":"turn","item":{"id":"reply","type":"agentMessage","text":"Saved answer"},"startedAtMs":1700000000000_i64,"completedAtMs":1700000001000_i64}],"nextCursor":null}))
            },
            &mut state,
            "node",
        ).unwrap();
        assert!(!pending);
        assert_eq!(state["conversation"][0]["text"], "Saved answer");
        assert_eq!(
            state["conversation"][0]["id"],
            "native:old-thread:turn:reply"
        );
        assert_eq!(
            state["conversation"][0]["createdAt"],
            "2023-11-14T22:13:20.000Z"
        );
        assert_eq!(
            state["conversation"][0]["completedAt"],
            "2023-11-14T22:13:21.000Z"
        );
        assert_eq!(state["conversation"][0]["fromHistory"], true);
    }

    #[test]
    fn paged_history_reuses_an_archived_thread_and_keeps_the_human_input() {
        let mut state = project();
        state["archivedNodes"] = state["nodes"].clone();
        state["nodes"] = json!([]);
        state["tasks"] = json!([{"id":"task","nodeId":"node","threadId":"old-thread","turnId":"turn","status":"completed","nodeSnapshot":{"name":"Original writer"}}]);
        state["conversation"] = json!([{"id":"input:task","seq":1,"nodeId":"node","taskId":"task","threadId":"old-thread","turnId":"turn","itemId":null,"direction":"input","source":{"kind":"user"},"text":"Human input","content":[{"type":"text","text":"Human input"}],"createdAt":"original-time"}]);
        for _ in 0..2 {
            history_with(|method, params| {
                assert_eq!(method, "thread/items/list");
                assert_eq!(params["threadId"], "old-thread");
                Ok(if params["cursor"].is_null() {
                    json!({"data":[{"turnId":"turn","item":{"id":"input","type":"userMessage","content":[{"type":"text","text":"Extra project context and human input"}]}}],"nextCursor":"page-2"})
                } else {
                    assert_eq!(params["cursor"], "page-2");
                    json!({"data":[{"turnId":"turn","item":{"id":"reply","type":"agentMessage","text":"Answer"}}],"nextCursor":null})
                })
            }, &mut state, "node").unwrap();
        }
        assert_eq!(state["conversation"].as_array().unwrap().len(), 2);
        assert_eq!(state["conversation"][0]["text"], "Human input");
        assert_eq!(state["conversation"][0]["source"], json!({"kind":"user"}));
        assert_eq!(state["conversation"][0]["itemId"], "input");
        assert_eq!(
            state["conversation"][0]["content"]["input"],
            json!([{"type":"text","text":"Human input"}])
        );
        assert_eq!(
            state["conversation"][0]["rawItem"]["content"][0]["text"],
            "Extra project context and human input"
        );
        assert_eq!(
            state["conversation"][1]["source"]["name"],
            "Original writer"
        );
        assert_eq!(state["conversation"][1]["taskId"], "task");
    }

    #[test]
    fn old_hosts_fall_back_to_thread_read_with_seconds_timestamps() {
        let mut state = project();
        history_with(|method, params| {
            if method == "thread/items/list" {
                Err(CodexError{message:"Method not found".into(),code:Some(-32601),outcome:None,data:None})
            } else {
                assert_eq!(method,"thread/read");
                assert_eq!(params,json!({"threadId":"old-thread","includeTurns":true}));
                Ok(json!({"thread":{"id":"old-thread","turns":[{"id":"turn","startedAt":1700000000,"completedAt":1700000001,"items":[{"id":"reply","type":"agentMessage","text":"Legacy saved answer"}]}]}}))
            }
        }, &mut state, "node").unwrap();
        assert_eq!(state["conversation"][0]["text"], "Legacy saved answer");
        assert_eq!(
            state["conversation"][0]["createdAt"],
            "2023-11-14T22:13:20.000Z"
        );
        assert_eq!(
            state["conversation"][0]["completedAt"],
            "2023-11-14T22:13:21.000Z"
        );
    }

    #[test]
    fn a_failed_history_page_cannot_publish_partial_items_or_hide_the_native_error() {
        let mut state = project();
        let before = state.clone();
        let result = history_with(
            |method, params| {
                assert_eq!(method, "thread/items/list");
                if params["cursor"].is_null() {
                    Ok(
                        json!({"data":[{"turnId":"turn","item":{"id":"reply","type":"agentMessage","text":"Partial result"}}],"nextCursor":"page-2"}),
                    )
                } else {
                    Err(CodexError {
                        message: "rollout is empty".into(),
                        code: Some(-32000),
                        outcome: None,
                        data: None,
                    })
                }
            },
            &mut state,
            "node",
        );
        assert_eq!(result, Err("rollout is empty".into()));
        assert_eq!(state, before);
    }

    #[test]
    fn late_in_progress_history_cannot_downgrade_a_completed_native_item() {
        let mut state = project();
        state["conversation"] = json!([{"id":"native:old-thread:turn:reply","seq":1,"nodeId":"node","threadId":"old-thread","turnId":"turn","itemId":"reply","direction":"output","text":"Final answer","content":{"type":"agentMessage","text":"Final answer"},"status":"completed","completedAt":"finished"}]);
        history_with(|_,_|Ok(json!({"data":[{"turnId":"turn","item":{"id":"reply","type":"agentMessage","text":"Old partial answer","status":"inProgress"}}]})),&mut state,"node").unwrap();
        assert_eq!(state["conversation"][0]["text"], "Final answer");
        assert_eq!(state["conversation"][0]["status"], "completed");
        assert_eq!(state["conversation"][0]["completedAt"], "finished");
    }

    #[test]
    fn history_keeps_early_events_and_native_tool_payloads_readable() {
        let mut state = project();
        let records = json!([
            {"turnId":"","item":{"id":"hook","type":"hookExecution","command":"echo ready","extra":{"preserved":true}}},
            {"turnId":"turn","item":{"id":"thought","type":"reasoning","summary":["Summary A","Summary B"],"content":["Private thought"]}},
            {"turnId":"turn","item":{"id":"cmd","type":"commandExecution","command":"echo hello","aggregatedOutput":"hello\n"}},
            {"turnId":"turn","item":{"id":"files","type":"fileChange","changes":[{"path":"src/a.rs"},{"path":"src/b.rs"}]}},
            {"turnId":"turn","item":{"id":"mcp","type":"mcpToolCall","server":"project","tool":"read_document"}},
            {"turnId":"turn","item":{"id":"user","type":"userMessage","content":[{"type":"text","text":"Text input"},{"type":"localImage","path":"G:\\project\\image.png"}]}}
        ]);
        history_with(|_, _| Ok(json!({"data":records})), &mut state, "node").unwrap();
        assert_eq!(state["conversation"][0]["turnId"], "");
        assert_eq!(state["conversation"][0]["rawItem"], records[0]["item"]);
        assert_eq!(state["conversation"][0]["direction"], "event");
        assert_eq!(state["conversation"][1]["text"], "Summary A\n\nSummary B");
        assert_eq!(state["conversation"][2]["text"], "echo hello\nhello\n");
        assert_eq!(state["conversation"][3]["text"], "src/a.rs\nsrc/b.rs");
        assert_eq!(state["conversation"][4]["text"], "project / read_document");
        assert_eq!(
            state["conversation"][5]["text"],
            "Text input\nG:\\project\\image.png"
        );
        assert_eq!(
            state["conversation"][5]["source"],
            json!({"kind":"unknown"})
        );
    }

    #[test]
    fn confirmed_steering_history_completes_the_matching_task_and_releases_its_node() {
        let mut state = project();
        state["nodes"][0]["status"] = json!("blocked");
        state["tasks"] = json!([{"id":"steer","nodeId":"node","threadId":"old-thread","turnId":"turn","steering":"unknown","status":"needs_reconciliation","instruction":"New direction","nativeInput":[{"type":"text","text":"New direction"}],"createdAt":"original-time","nodeSnapshot":{"name":"Original writer"},"error":"Acknowledgement lost"}]);
        history_with(|_,_|Ok(json!({"data":[{"turnId":"turn","item":{"id":"steered-input","clientId":"steer","type":"userMessage","content":[{"type":"text","text":"New direction"}]},"startedAtMs":1700000000000_i64}]})),&mut state,"node").unwrap();
        assert_eq!(state["tasks"][0]["steering"], "accepted");
        assert_eq!(state["tasks"][0]["status"], "completed");
        assert_eq!(state["tasks"][0]["finishedAt"], "2023-11-14T22:13:20.000Z");
        assert!(state["tasks"][0]["error"].is_null());
        assert_eq!(state["nodes"][0]["status"], "idle");
        assert_eq!(state["conversation"].as_array().unwrap().len(), 1);
        assert_eq!(state["conversation"][0]["id"], "input:steer");
        assert_eq!(state["conversation"][0]["text"], "New direction");
        assert_eq!(state["conversation"][0]["status"], "steered");
        assert_eq!(state["conversation"][0]["rawItem"]["id"], "steered-input");
    }

    #[test]
    fn malformed_history_pages_fail_without_publishing_a_false_completion() {
        for page in [
            json!({"data":[],"nextCursor":false}),
            json!({"data":[],"nextCursor":""}),
            json!({"data":[{"turnId":42,"item":{"id":"reply","type":"agentMessage","text":"Answer"}}]}),
            json!({"data":[{"turnId":"turn","item":{"id":"reply","type":"agentMessage","text":"Answer"},"completedAtMs":"invalid"}]}),
            json!({"data":[{"turnId":"turn","item":{"id":"reply","type":"agentMessage","text":"Answer"},"startedAtMs":1e30}]}),
        ] {
            let mut state = project();
            let before = state.clone();
            assert!(
                history_with(|_, _| Ok(page.clone()), &mut state, "node").is_err(),
                "accepted malformed history: {page}"
            );
            assert_eq!(state, before);
        }
    }

    #[test]
    fn catalog_exposes_native_models_skills_plugins_hooks_and_mcp_status() {
        let fixture = Fixture::new();
        let root = fixture.0.as_path();
        let result=catalog_with(|method,params|Ok(match method {
            "model/list"=>{
                assert_eq!(params["limit"],100);assert!(params.get("includeHidden").is_none());
                if params["cursor"].is_null(){json!({"data":[{"model":"native-model","displayName":"Native model","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"future-effort","description":"Native effort"}],"defaultReasoningEffort":"future-effort"}],"nextCursor":"next-models"})}
                else{json!({"data":[{"model":"native-model","displayName":"Duplicate ignored"},{"model":"second-model","displayName":"Second model"}],"nextCursor":null})}
            },
            "skills/list"=>{assert_eq!(params,json!({"cwds":[root]}));json!({"data":[{"skills":[{"name":"Writing","path":"G:\\project\\SKILL.md","enabled":true,"description":"Write clearly"},{"name":"Disabled","path":"G:\\project\\off.md","enabled":false}]}]})},
            "plugin/installed"=>{assert_eq!(params,json!({"cwds":[root]}));json!({"marketplaces":[{"plugins":[{"id":"plugin@market","name":"plugin","installed":true,"enabled":true,"version":"1.2.3","interface":{"displayName":"Plugin label","shortDescription":"Installed plugin"}},{"id":"off@market","name":"off","installed":true,"enabled":false},{"id":"absent@market","name":"absent","installed":false}]}]})},
            "hooks/list"=>{assert_eq!(params,json!({"cwds":[root]}));json!({"data":[{"hooks":[{"eventName":"SessionStart","sourcePath":"G:\\project\\hooks.json","key":"hook-key","enabled":true,"trustStatus":"untrusted","currentHash":"native-hash","command":"echo hello","matcher":null}]}]})},
            "mcpServerStatus/list"=>if params["cursor"].is_null(){json!({"data":[{"name":"documents","tools":{"read":{},"write":{}},"runtimeStatus":"ready"}],"nextCursor":"next-mcp"})}else{json!({"data":[{"name":"offline","tools":{},"toolsError":"Cannot discover"}],"nextCursor":null})},
            other=>panic!("Unexpected catalog method: {other}"),
        }),root,None).unwrap();
        assert_eq!(
            result,
            json!({
                "models":[{"id":"native-model","name":"Native model","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"future-effort","description":"Native effort"}],"defaultReasoningEffort":"future-effort"},{"id":"second-model","name":"Second model","isDefault":false}],
                "skills":[{"name":"Writing","path":"G:\\project\\SKILL.md","description":"Write clearly"}],
                "plugins":[{"id":"plugin@market","name":"Plugin label","description":"Installed plugin","version":"1.2.3"},{"id":"off@market","name":"off","enabled":false}],
                "hooks":[{"eventName":"SessionStart","sourcePath":"G:\\project\\hooks.json","key":"hook-key","enabled":true,"trustStatus":"untrusted","currentHash":"native-hash","command":"echo hello","matcher":null}],
                "mcpServers":[{"name":"documents","toolCount":2,"status":"ready"},{"name":"offline","toolCount":0,"status":"failed"}],
                "errors":["MCP「offline」工具发现失败。"]
            })
        );
    }

    #[test]
    fn catalog_reports_native_project_cache_versions_and_host_plugins_without_importing_them() {
        let fixture = Fixture::new();
        fixture.plugin(
            "project/.mixcat/codex",
            "market",
            "selected",
            "1.2.0",
            json!({"name":"selected","version":"1.2.0"}),
        );
        for version in ["1.0.0-beta.2", "1.0.0-beta.10"] {
            fixture.plugin(
                "host",
                "market",
                "preview",
                version,
                json!({"name":"preview","description":version}),
            );
        }
        for version in ["1.0.0", "local"] {
            fixture.plugin(
                "host",
                "market",
                "latest",
                version,
                json!({"name":"latest","description":version}),
            );
        }
        fixture.plugin(
            "host",
            "market",
            "selected",
            "2.0.0",
            json!({"name":"selected","version":"2.0.0"}),
        );
        let project = fixture.0.join("project");
        let host = fixture.0.join("host");
        let result=catalog_with(|method,_|Ok(if method == "plugin/installed"{json!({"marketplaces":[{"plugins":[{"id":"selected@market","name":"selected","installed":true,"enabled":true}]}]})}else{empty_catalog(method)}),&project,Some(&host)).unwrap();
        let plugins = result["plugins"].as_array().unwrap();
        let selected = plugins
            .iter()
            .find(|entry| entry["id"] == "selected@market")
            .unwrap();
        assert_eq!(selected["version"], "1.2.0");
        assert_eq!(selected["fingerprint"].as_str().unwrap().len(), 64);
        assert!(selected.get("installed").is_none());
        let preview = plugins
            .iter()
            .find(|entry| entry["id"] == "preview@market")
            .unwrap();
        assert_eq!(preview["version"], "1.0.0-beta.10");
        assert_eq!(preview["description"], "1.0.0-beta.10");
        assert_eq!(preview["installed"], false);
        assert_eq!(
            plugins
                .iter()
                .find(|entry| entry["id"] == "latest@market")
                .unwrap()["version"],
            "local"
        );
        assert_eq!(plugins.len(), 3);
        assert!(!project
            .join(".mixcat/codex/plugins/cache/market/preview")
            .exists());
    }

    #[test]
    fn an_explicit_empty_native_plugin_version_does_not_use_a_cached_version() {
        let fixture = Fixture::new();
        fixture.plugin(
            "project/.mixcat/codex",
            "market",
            "selected",
            "1.2.0",
            json!({"name":"selected","version":"1.2.0"}),
        );
        let result=catalog_with(|method,_|Ok(if method == "plugin/installed"{json!({"marketplaces":[{"plugins":[{"id":"selected@market","name":"selected","installed":true,"enabled":true,"version":""}]}]})}else{empty_catalog(method)}),&fixture.0.join("project"),None).unwrap();
        assert!(result["plugins"][0].get("version").is_none());
        assert_eq!(
            result["plugins"][0]["fingerprint"].as_str().unwrap().len(),
            64
        );
    }

    #[test]
    fn corrupt_project_plugin_metadata_is_reported_while_native_discovery_continues() {
        let fixture = Fixture::new();
        fixture.plugin(
            "project/.mixcat/codex",
            "market",
            "selected",
            "1.2.0",
            Value::Null,
        );
        let result = catalog_with(
            |method, _| {
                Ok(if method == "model/list" {
                    json!({"data":[{"model":"native-model","displayName":"Native model"}]})
                } else {
                    empty_catalog(method)
                })
            },
            &fixture.0.join("project"),
            None,
        )
        .unwrap();
        assert_eq!(result["models"][0]["id"], "native-model");
        assert_eq!(
            result["errors"],
            json!(["项目插件缓存元数据无法读取，请核对已有安装。"])
        );
    }

    #[test]
    fn malformed_legacy_history_does_not_confirm_an_empty_or_different_thread() {
        for response in [
            json!({}),
            json!({"thread":{"turns":"invalid"}}),
            json!({"thread":{"id":"other-thread","turns":[]}}),
            json!({"thread":{"turns":[{"id":"turn","startedAt":"invalid","items":[{"id":"reply","type":"agentMessage"}]}]}}),
        ] {
            let mut state = project();
            let before = state.clone();
            let result = history_with(
                |method, _| {
                    Ok(if method == "thread/items/list" {
                        json!({})
                    } else {
                        response.clone()
                    })
                },
                &mut state,
                "node",
            );
            assert!(
                result.is_err(),
                "accepted malformed legacy history: {response}"
            );
            assert_eq!(state, before);
        }
    }

    #[test]
    fn catalog_retains_successful_entries_and_reports_partial_native_discovery_errors() {
        let fixture = Fixture::new();
        let result=catalog_with(|method,_|Ok(match method{
            "model/list"=>json!({"data":[{"model":"working-model","displayName":"Working model"},{"model":"broken-model","displayName":42}]}),
            "skills/list"=>json!({"data":[{"errors":[{"message":"Broken skill file"}],"skills":[{"name":"Writing","path":"/writing/SKILL.md","enabled":true},{"name":"Broken","enabled":true}]}]}),
            "plugin/installed"=>json!({"marketplaceLoadErrors":[{"message":"Marketplace offline"}],"marketplaces":[{"plugins":[{"id":"working@market","name":"working","enabled":true,"installed":true},{"id":42,"name":"broken","installed":true}]}]}),
            "hooks/list"=>json!({"data":[{"errors":[{"message":"Hook discovery issue"}],"warnings":["Hook requires review"],"hooks":[{"eventName":"SessionStart","sourcePath":"/hooks.json","key":"working","enabled":false,"trustStatus":"untrusted"},{"eventName":"Broken"}]}]}),
            "mcpServerStatus/list"=>json!({"data":[{"name":"working","tools":{"read":{}}}],"nextCursor":false}),
            other=>panic!("Unexpected method {other}"),
        }),&fixture.0,None).unwrap();
        for field in ["models", "skills", "plugins", "hooks", "mcpServers"] {
            assert_eq!(
                result[field].as_array().unwrap().len(),
                1,
                "lost successful entries in {field}"
            );
        }
        let errors = result["errors"].as_array().unwrap();
        for expected in [
            "model/list: Invalid model catalog entry",
            "skills/list: Broken skill file",
            "skills/list: Invalid skill",
            "plugin/installed: Marketplace offline",
            "plugin/installed: Invalid installed plugin",
            "hooks/list: Hook discovery issue",
            "hooks/list: Hook requires review",
            "hooks/list: 原生 hook 状态无效。",
            "mcpServerStatus/list: 原生 MCP 状态分页游标无效。",
        ] {
            assert!(
                errors.iter().any(|error| error == expected),
                "missing native error {expected}"
            );
        }
    }
}
