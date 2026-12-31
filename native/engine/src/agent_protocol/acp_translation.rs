//! Pure ACP v1 event, tool-call, permission, and catalog translation into
//! Mixcat's normalized conversation and workflow event format.
use super::{
    acp_client::{AcpClient, AcpRequestToken},
    acp_session::{AcpState, ActiveTurn, CatalogCache, EventSink},
    AcpAgentProfile, AgentError, AgentEvent, AgentRequestToken,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
};

const MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

pub(super) fn build_mcp_servers_json(tools: Option<(&str, &crate::mcp::Connection)>) -> Value {
    match tools {
        Some((name, connection)) => json!([{
            "type": "http",
            "name": name,
            "url": connection.url,
            "headers": [
                { "name": "Authorization", "value": format!("Bearer {}", connection.token) }
            ]
        }]),
        None => json!([]),
    }
}

pub(super) fn build_feed_prompt_blocks(
    input: &[Value],
    prepended_instructions: Option<&str>,
    supports_image_prompt: bool,
) -> Result<Vec<Value>, AgentError> {
    let mut blocks = Vec::new();
    if let Some(instructions) = prepended_instructions.filter(|text| !text.trim().is_empty()) {
        blocks.push(json!({
            "type": "text",
            "text": format!("[Mixcat 采集指令]\n{instructions}\n[/Mixcat 采集指令]"),
        }));
    }
    for part in input {
        blocks.push(convert_input_block(part, supports_image_prompt)?);
    }
    Ok(blocks)
}

pub(super) fn build_instructions(task: &Value, tools: Option<&crate::mcp::Connection>) -> String {
    let session = &task["sessionSnapshot"];
    let mut instructions = format!(
        "你是 Mixcat 项目执行会话「{}」。\n职责：{}\n用户可自由与本会话交流，正常回复即可完成本轮。普通会话结束只完成当前执行，不表示整个项目或关联 Issue 已验收。",
        session["name"].as_str().unwrap_or(""),
        session["instructions"].as_str().unwrap_or("")
    );
    if let Some(issue) = session.get("issueContext").filter(|v| v.is_object()) {
        instructions.push_str(&format!(
            "\n当前会话 1:1 绑定主 Issue：@{} {}（状态：{}，类型：{}，优先级：{}）\nIssue 正文：\n{}\n验收条件：\n{}",
            issue["identifier"].as_str().unwrap_or("I-0"),
            issue["title"].as_str().unwrap_or(""),
            issue["status"].as_str().unwrap_or("open"),
            issue["issueType"].as_str().unwrap_or("task"),
            issue["priority"].as_str().unwrap_or("normal"),
            issue["body"].as_str().unwrap_or(""),
            issue["acceptance"].as_str().unwrap_or("")
        ));
    }
    if tools.is_some() {
        instructions.push_str("\n按需使用可用的 get_project_context 查询当前项目、会话与关联 Issue；使用 search_project_items/get_project_item/update_project_item 维护共享 Issue 与 Markdown 文档；需要用户确认或回答时调用 request_review（kind 为 question 或 review，可选稳定 review_key），提交后正常结束本轮等待用户在当前会话继续。");
    }
    if session["tools"].as_array().is_some_and(|list| {
        list.iter()
            .any(|tool| tool.as_str().is_some_and(|n| crate::state::COMFY_TOOLS.contains(&n)))
    }) {
        instructions.push('\n');
        instructions.push_str(include_str!("../../comfy-instructions.txt").trim_end());
    }
    instructions
}

pub(super) fn build_prompt_blocks(
    task: &Value,
    prepended_instructions: Option<&str>,
    supports_image_prompt: bool,
) -> Result<Vec<Value>, AgentError> {
    let continuing = task["previousTurnIds"]
        .as_array()
        .is_some_and(|ids| !ids.is_empty());
    let mut blocks = Vec::new();
    if let Some(instructions) = prepended_instructions.filter(|text| !text.trim().is_empty()) {
        blocks.push(json!({
            "type": "text",
            "text": format!("[Mixcat 会话指令]\n{instructions}\n[/Mixcat 会话指令]"),
        }));
    }
    if continuing {
        blocks.push(json!({
            "type": "text",
            "text": "用户已继续这个暂停的会话。请基于当前会话历史继续尚未完成的任务，先核对已经执行的步骤和结果；不要从头重做，不要重复已经完成的工具或外部操作。",
        }));
    } else if let Some(input) = task["nativeInput"]
        .as_array()
        .filter(|input| !input.is_empty())
    {
        for part in input {
            blocks.push(convert_input_block(part, supports_image_prompt)?);
        }
    } else {
        blocks.push(json!({
            "type": "text",
            "text": task["instruction"].as_str().unwrap_or(""),
        }));
    }
    if !continuing && task["retryOfTaskId"].is_string() {
        blocks.push(json!({
            "type": "text",
            "text": crate::workflow_state::RETRY_INSTRUCTION,
        }));
    }
    Ok(blocks)
}

pub(super) fn convert_input_block(
    part: &Value,
    supports_image_prompt: bool,
) -> Result<Value, AgentError> {
    match part["type"].as_str().unwrap_or("") {
        "text" => Ok(json!({
            "type": "text",
            "text": part["text"].as_str().unwrap_or(""),
        })),
        "localImage" => {
            let path_str = part["path"].as_str().unwrap_or("");
            let path = Path::new(path_str);
            if supports_image_prompt
                && crate::paths::check_path(path).is_ok()
                && path.is_file()
                && fs::metadata(path)
                    .map(|meta| meta.len() <= MAX_INLINE_IMAGE_BYTES)
                    .unwrap_or(false)
            {
                if let Ok(bytes) = fs::read(path) {
                    let mime = guess_image_mime(path);
                    return Ok(json!({
                        "type": "image",
                        "data": BASE64.encode(bytes),
                        "mimeType": mime,
                    }));
                }
            }
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("image");
            let uri = url::Url::from_file_path(path)
                .map(|u| u.to_string())
                .unwrap_or_else(|_| path_str.to_owned());
            Ok(json!({
                "type": "resource_link",
                "uri": uri,
                "name": name,
            }))
        }
        "image" => {
            let uri = part["url"].as_str().unwrap_or("");
            Ok(json!({
                "type": "resource_link",
                "uri": uri,
                "name": "image",
            }))
        }
        _ => Ok(json!({
            "type": "text",
            "text": serde_json::to_string(part).unwrap_or_default(),
        })),
    }
}

pub(super) fn handle_prompt_response(
    state: &Arc<Mutex<AcpState>>,
    emit: &Arc<EventSink>,
    request_id: u64,
    reply: Result<Value, AgentError>,
) {
    let matched = {
        let mut locked = state.lock().unwrap();
        let session_id = locked
            .sessions
            .iter()
            .find(|(_, track)| {
                track
                    .active_turn
                    .as_ref()
                    .is_some_and(|active| active.request_id == Some(request_id))
            })
            .map(|(id, _)| id.clone());
        let Some(session_id) = session_id else {
            return;
        };
        let active = locked
            .sessions
            .get_mut(&session_id)
            .and_then(|track| track.active_turn.take())
            .unwrap();
        let items = finalize_open_items(&active);
        (session_id, active.turn_id, items)
    };
    let (session_id, turn_id, finished_items) = matched;
    for item in finished_items {
        emit.emit(AgentEvent::Notification {
            method: "item/completed".into(),
            params: json!({
                "threadId": session_id,
                "turnId": turn_id,
                "item": item,
            }),
        });
    }
    match reply {
        Ok(result) => {
            let stop_reason = result["stopReason"].as_str().unwrap_or("end_turn");
            let status = if stop_reason == "cancelled" {
                "interrupted"
            } else {
                "completed"
            };
            emit.emit(AgentEvent::Notification {
                method: "turn/completed".into(),
                params: json!({
                    "threadId": session_id,
                    "turn": {
                        "id": turn_id,
                        "status": status,
                        "error": Value::Null,
                    }
                }),
            });
        }
        Err(error) => {
            if error.outcome.is_none() {
                emit.emit(AgentEvent::Notification {
                    method: "turn/completed".into(),
                    params: json!({
                        "threadId": session_id,
                        "turn": {
                            "id": turn_id,
                            "status": "failed",
                            "error": { "message": error.message },
                        }
                    }),
                });
            }
        }
    }
}

pub(super) fn handle_permission_request(
    client: &AcpClient,
    state: &Arc<Mutex<AcpState>>,
    emit: &Arc<EventSink>,
    profile: &AcpAgentProfile,
    id: Value,
    params: Value,
    token: AcpRequestToken,
) {
    let session_id = params["sessionId"].as_str().unwrap_or("").to_owned();
    let active_turn_id = {
        let mut locked = state.lock().unwrap();
        match locked
            .sessions
            .get_mut(&session_id)
            .and_then(|track| track.active_turn.as_mut())
        {
            Some(active) if !active.cancelling => {
                active
                    .pending_permissions
                    .push((id.clone(), token.clone()));
                Some(active.turn_id.clone())
            }
            _ => None,
        }
    };
    let Some(turn_id) = active_turn_id else {
        let _ = client.respond(&token, json!({ "outcome": { "outcome": "cancelled" } }));
        return;
    };
    let tool_call = &params["toolCall"];
    let title = tool_call["title"]
        .as_str()
        .or_else(|| params["title"].as_str())
        .unwrap_or("请求执行操作");
    let command = tool_call
        .get("rawInput")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    let normalized_params = json!({
        "threadId": session_id,
        "turnId": turn_id,
        "reason": title,
        "command": command,
        "toolCall": tool_call,
        "options": params["options"],
        "agent": profile.id.as_str(),
        "agentName": profile.display_name,
    });
    emit.emit(AgentEvent::ServerRequest {
        id,
        method: "acp/requestPermission".into(),
        params: normalized_params,
        token: AgentRequestToken::Acp(token),
    });
}

pub(super) fn handle_session_update(
    state: &Arc<Mutex<AcpState>>,
    emit: &Arc<EventSink>,
    params: &Value,
) {
    let Some(session_id) = params["sessionId"].as_str() else {
        return;
    };
    let update = &params["update"];
    let kind = update["sessionUpdate"].as_str().unwrap_or("");
    if kind == "config_option_update" {
        if let Some(options) = update["configOptions"].as_array() {
            let mut locked = state.lock().unwrap();
            update_catalog_from_options(&mut locked.catalog, options);
        }
        return;
    }

    let notifications = {
        let mut locked = state.lock().unwrap();
        let Some(track) = locked.sessions.get_mut(session_id) else {
            return;
        };
        if track.loading_history {
            return;
        }
        let Some(active) = track.active_turn.as_mut() else {
            return;
        };
        let turn_id = active.turn_id.clone();
        let mut out = Vec::new();
        match kind {
            "agent_message_chunk" => {
                let text = extract_chunk_text(&update["content"]);
                if !text.is_empty() {
                    let is_new = active.message_item_id.is_none();
                    let item_id = active
                        .message_item_id
                        .get_or_insert_with(|| format!("acp-msg:{turn_id}"))
                        .clone();
                    active.message_text.push_str(&text);
                    if is_new {
                        out.push((
                            "item/started".to_owned(),
                            json!({
                                "threadId": session_id,
                                "turnId": turn_id,
                                "item": { "id": item_id, "type": "agentMessage", "text": "" },
                            }),
                        ));
                    }
                    out.push((
                        "item/agentMessage/delta".to_owned(),
                        json!({
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": item_id,
                            "delta": text,
                        }),
                    ));
                }
            }
            "agent_thought_chunk" => {
                let text = extract_chunk_text(&update["content"]);
                if !text.is_empty() {
                    let is_new = active.thought_item_id.is_none();
                    let item_id = active
                        .thought_item_id
                        .get_or_insert_with(|| format!("acp-thought:{turn_id}"))
                        .clone();
                    active.thought_text.push_str(&text);
                    if is_new {
                        out.push((
                            "item/started".to_owned(),
                            json!({
                                "threadId": session_id,
                                "turnId": turn_id,
                                "item": { "id": item_id, "type": "reasoning", "summary": [""] },
                            }),
                        ));
                    }
                    out.push((
                        "item/reasoning/summaryTextDelta".to_owned(),
                        json!({
                            "threadId": session_id,
                            "turnId": turn_id,
                            "itemId": item_id,
                            "summaryIndex": 0,
                            "delta": text,
                        }),
                    ));
                }
            }
            "tool_call" | "tool_call_update" => {
                if let Some(call_id) = update["toolCallId"].as_str().filter(|v| !v.is_empty()) {
                    let item = merge_tool_call(active.tool_calls.get(call_id), call_id, update);
                    let terminal = matches!(
                        update["status"].as_str(),
                        Some("completed" | "failed" | "cancelled")
                    );
                    active.tool_calls.insert(call_id.to_owned(), item.clone());
                    out.push((
                        if terminal {
                            "item/completed".to_owned()
                        } else {
                            "item/started".to_owned()
                        },
                        json!({
                            "threadId": session_id,
                            "turnId": turn_id,
                            "item": item,
                        }),
                    ));
                }
            }
            "plan" => {
                if let Some(entries) = update["entries"].as_array() {
                    let plan: Vec<Value> = entries
                        .iter()
                        .filter_map(|entry| {
                            let step = entry["content"].as_str()?.trim();
                            if step.is_empty() {
                                return None;
                            }
                            let status = match entry["status"].as_str().unwrap_or("pending") {
                                "in_progress" => "inProgress",
                                "completed" => "completed",
                                "failed" | "error" => "failed",
                                _ => "pending",
                            };
                            Some(json!({ "step": step, "status": status }))
                        })
                        .collect();
                    out.push((
                        "turn/plan/updated".to_owned(),
                        json!({
                            "threadId": session_id,
                            "turnId": turn_id,
                            "plan": plan,
                        }),
                    ));
                }
            }
            _ => {}
        }
        out
    };
    for (method, params) in notifications {
        emit.emit(AgentEvent::Notification { method, params });
    }
}

fn finalize_open_items(active: &ActiveTurn) -> Vec<Value> {
    let mut items = Vec::new();
    if let Some(id) = &active.thought_item_id {
        items.push(json!({
            "id": id,
            "type": "reasoning",
            "summary": [active.thought_text],
            "status": "completed",
        }));
    }
    if let Some(id) = &active.message_item_id {
        items.push(json!({
            "id": id,
            "type": "agentMessage",
            "text": active.message_text,
            "status": "completed",
        }));
    }
    items
}

fn extract_chunk_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_owned();
    }
    if let Some(text) = content["text"].as_str() {
        return text.to_owned();
    }
    if let Some(thought) = content["thought"].as_str() {
        return thought.to_owned();
    }
    String::new()
}

fn merge_tool_call(existing: Option<&Value>, call_id: &str, update: &Value) -> Value {
    let kind_hint = update["kind"]
        .as_str()
        .or_else(|| existing.and_then(|v| v["acpKind"].as_str()))
        .unwrap_or("");
    let item_type = match kind_hint {
        "execute" => "commandExecution",
        "edit" | "delete" | "move" => "fileChange",
        _ => "mcpToolCall",
    };
    let title = update["title"]
        .as_str()
        .or_else(|| existing.and_then(|v| v["title"].as_str()))
        .or_else(|| update["name"].as_str())
        .unwrap_or("工具调用");
    let output_text = extract_tool_output(update)
        .or_else(|| {
            existing
                .and_then(|v| v["aggregatedOutput"].as_str())
                .map(str::to_owned)
        })
        .unwrap_or_default();
    let status = match update["status"].as_str() {
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("cancelled") => "cancelled",
        _ => "inProgress",
    };
    match item_type {
        "commandExecution" => json!({
            "id": call_id,
            "type": "commandExecution",
            "acpKind": kind_hint,
            "title": title,
            "command": title,
            "aggregatedOutput": output_text,
            "status": status,
        }),
        "fileChange" => {
            let changes = update["locations"]
                .as_array()
                .map(|locs| {
                    locs.iter()
                        .filter_map(|loc| loc["path"].as_str().map(|p| json!({ "path": p })))
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| {
                    existing
                        .and_then(|v| v["changes"].as_array())
                        .cloned()
                        .unwrap_or_default()
                });
            json!({
                "id": call_id,
                "type": "fileChange",
                "acpKind": kind_hint,
                "title": title,
                "changes": changes,
                "aggregatedOutput": output_text,
                "status": status,
            })
        }
        _ => json!({
            "id": call_id,
            "type": "mcpToolCall",
            "acpKind": kind_hint,
            "title": title,
            "server": "acp",
            "tool": update["name"].as_str().unwrap_or(title),
            "aggregatedOutput": output_text,
            "status": status,
        }),
    }
}

fn extract_tool_output(update: &Value) -> Option<String> {
    if let Some(items) = update["content"].as_array() {
        let mut texts = Vec::new();
        for item in items {
            if let Some(text) = item["content"]["text"].as_str() {
                texts.push(text.to_owned());
            } else if let Some(text) = item["text"].as_str() {
                texts.push(text.to_owned());
            }
        }
        if !texts.is_empty() {
            return Some(texts.join("\n"));
        }
    }
    if let Some(raw) = update.get("rawOutput").filter(|v| !v.is_null()) {
        return Some(
            raw.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| serde_json::to_string_pretty(raw).unwrap_or_default()),
        );
    }
    None
}

fn flatten_select_options(option: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for entry in option["options"].as_array().into_iter().flatten() {
        if let Some(grouped) = entry["options"].as_array() {
            out.extend(grouped.iter().cloned());
        } else if entry["value"].is_string() {
            out.push(entry.clone());
        }
    }
    out
}

fn is_option_category(option: &Value, expected: &str) -> bool {
    option["category"].as_str() == Some(expected) || option["id"].as_str() == Some(expected)
}

pub(super) fn find_option_current_value(options: &[Value], expected: &str) -> Option<String> {
    options
        .iter()
        .find(|opt| is_option_category(opt, expected))
        .and_then(|opt| opt["currentValue"].as_str())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

pub(super) fn update_catalog_from_options(cache: &mut CatalogCache, options: &[Value]) {
    if let Some(thought) = options
        .iter()
        .find(|opt| is_option_category(opt, "thought_level"))
    {
        cache.thought_config_id = thought["id"].as_str().map(str::to_owned);
        cache.default_thought = thought["currentValue"].as_str().map(str::to_owned);
        cache.thought_options = flatten_select_options(thought)
            .into_iter()
            .filter_map(|entry| {
                let value = entry["value"].as_str()?.trim();
                if value.is_empty() {
                    return None;
                }
                let description = entry["description"]
                    .as_str()
                    .or_else(|| entry["name"].as_str())
                    .unwrap_or(value);
                Some(json!({
                    "reasoningEffort": value,
                    "description": description,
                }))
            })
            .collect();
    }
    if let Some(model_opt) = options.iter().find(|opt| is_option_category(opt, "model")) {
        cache.model_config_id = model_opt["id"].as_str().map(str::to_owned);
        let current = model_opt["currentValue"].as_str();
        let models: Vec<Value> = flatten_select_options(model_opt)
            .into_iter()
            .filter_map(|entry| {
                let id = entry["value"].as_str()?.trim();
                if id.is_empty() {
                    return None;
                }
                let name = entry["name"].as_str().unwrap_or(id);
                let mut item = json!({
                    "id": id,
                    "name": name,
                    "isDefault": current == Some(id),
                });
                if !cache.thought_options.is_empty() {
                    item["supportedReasoningEfforts"] = json!(cache.thought_options);
                    item["defaultReasoningEffort"] = json!(cache.default_thought);
                }
                Some(item)
            })
            .collect();
        if !models.is_empty() {
            cache.models = models;
        }
    }
}

pub(super) fn build_provenance_and_config(
    profile: &AcpAgentProfile,
    native: &super::acp_client::AcpRuntimeInfo,
    project: &Path,
    requested_model: Option<&str>,
    actual_model: Option<String>,
    requested_effort: Option<&str>,
    resolved_effort: Option<String>,
) -> (Value, Option<Value>) {
    let provenance = json!({
        "requestedModel": requested_model,
        "actualModel": actual_model,
        "requestedReasoningEffort": requested_effort,
        "resolvedReasoningEffort": resolved_effort,
        "native": {
            "agent": profile.id.as_str(),
            "displayName": profile.display_name,
            "protocol": "acp-v1",
            "executable": native.executable,
            "version": native.version,
            "initialize": native.initialize,
        },
        "skills": [],
        "plugins": [],
    });
    let configuration = Some(json!({
        "type": "sessionConfiguration",
        "text": format!("{}（ACP v1）会话已连接。", profile.display_name),
        "cwd": project,
        "model": actual_model,
        "sandbox": null,
        "approvalPolicy": "acp-permission",
        "activePermissionProfile": null,
    }));
    (provenance, configuration)
}

pub(super) fn build_catalog_json(cache: &CatalogCache) -> Value {
    json!({
        "models": cache.models,
        "skills": [],
        "plugins": [],
        "hooks": [],
        "mcpServers": [],
        "errors": [],
    })
}

fn guess_image_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "application/octet-stream",
    }
}
