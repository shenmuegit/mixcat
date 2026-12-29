use super::{database_error, decode, now, run_by_id, save_run, Shared};
use crate::{
    agent_protocol::{AgentEvent, AgentId},
    mcp::Connection as ToolConnection,
    mcp_transport::{McpHandler, McpServer},
    paths::{check_path, check_root},
};
use mixcat_engine::{feed_goal, feed_result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};

#[derive(Clone)]
struct FeedTool {
    owner: Weak<Shared>,
    collection: String,
    run: String,
    requires_native_meta: bool,
}
impl FeedTool {
    fn save(&self, args: &Value, meta: &Value) -> Result<Value, String> {
        let owner = self.owner.upgrade().ok_or("采集连接已结束。")?;
        let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
        // An MCP request can arrive while turn/start or session/prompt is still publishing its id.
        // Release the store while waiting for publication of that exact binding.
        let (state, thread, turn, call) = if self.requires_native_meta {
            let metadata = &meta["x-codex-turn-metadata"];
            let parsed;
            let metadata = if let Some(text) = metadata.as_str() {
                parsed =
                    serde_json::from_str::<Value>(text).map_err(|_| "原生轮次元数据无效。")?;
                &parsed
            } else {
                metadata
            };
            let thread = meta["threadId"].as_str().ok_or("缺少会话编号。")?.to_owned();
            let turn = metadata["turn_id"]
                .as_str()
                .ok_or("缺少轮次编号。")?
                .to_owned();
            let call = meta["callId"].as_str().ok_or("缺少调用编号。")?.to_owned();
            let (state, _) = owner
                .changed
                .wait_timeout_while(state, Duration::from_secs(10), |state| {
                    state
                        .db()
                        .and_then(|db| run_by_id(db, &self.run))
                        .is_ok_and(|run| {
                            run["status"] == "starting"
                                && run["threadId"] == thread
                                && run["dispatchState"] == "unknown"
                        })
                })
                .map_err(|_| "信息流状态不可用。")?;
            (state, thread, turn, call)
        } else {
            let request_id = args["requestId"]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or("缺少成果请求标识。")?;
            let (state, _) = owner
                .changed
                .wait_timeout_while(state, Duration::from_secs(10), |state| {
                    state
                        .db()
                        .and_then(|db| run_by_id(db, &self.run))
                        .is_ok_and(|run| {
                            run["status"] == "starting"
                                && run["dispatchState"] == "unknown"
                                && run["turnId"].is_null()
                        })
                })
                .map_err(|_| "信息流状态不可用。")?;
            let run = run_by_id(state.db()?, &self.run)?;
            let thread = run["threadId"]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or("采集工具不属于当前运行。")?
                .to_owned();
            let turn = run["turnId"]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or("采集工具不属于当前运行。")?
                .to_owned();
            let call = meta["callId"]
                .as_str()
                .filter(|v| {
                    !v.is_empty()
                        && v.len() <= 128
                        && v.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                })
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    let digest = format!("{:x}", Sha256::digest(request_id.as_bytes()));
                    format!("acp-call-{}", &digest[..24])
                });
            (state, thread, turn, call)
        };
        let db = state.db()?;
        let run = run_by_id(db, &self.run)?;
        if run["status"] != "running" || run["threadId"] != thread || run["turnId"] != turn {
            return Err("采集工具不属于当前运行。".into());
        }
        let receipt = state.store()?.transaction(|tx| {
            feed_result::save(
                tx,
                &self.collection,
                &self.run,
                &thread,
                &turn,
                &call,
                args,
                &now(),
            )
        })?;
        owner.changed.notify_all();
        Ok(receipt)
    }
}

impl McpHandler for FeedTool {
    fn tools(&self) -> Vec<Value> {
        let text = json!({"type":"string"});
        let id = json!({"type":"string","pattern":"^[a-zA-Z0-9_-]{1,128}$"});
        vec![
            json!({"name":"save_feed_result","description":"保存含来源及限制的文本成果。标题由客户端生成。仅受理回执可确认成功，重试使用原 requestId。",
            "inputSchema":{"type":"object","required":["requestId","body","coverage"],"additionalProperties":false,
            "properties":{"requestId":id,"body":text,"aiSummary":text,"sourceUrl":text,"publishedAt":text,
                "coverage":{"type":"string","enum":["full","partial","excerpt"]},
                "referenceEntryIds":{"type":"array","maxItems":50,"items":id}}}}),
        ]
    }
    fn call(&self, name: &str, args: Value, meta: Value) -> Result<Value, Value> {
        if name != "save_feed_result" {
            return self.unavailable(name);
        }
        Ok(match self.save(&args, &meta) {
            Ok(receipt) => json!({"content":[{"type":"text","text":receipt.to_string()}]}),
            Err(message) => json!({"isError":true,"content":[{"type":"text","text":message}]}),
        })
    }
}

fn random_id() -> Result<String, String> {
    let mut data = [0; 32];
    getrandom::fill(&mut data).map_err(|e| e.to_string())?;
    Ok(data.iter().map(|v| format!("{v:02x}")).collect())
}

pub(super) fn paths(root: &Path, c: &Value) -> Result<(PathBuf, PathBuf), String> {
    let id = c["id"].as_str().ok_or("采集编号无效。")?;
    if !crate::mcp::identifier(&c["id"], 128) {
        return Err("采集编号无效。".into());
    }
    let (workspace, goal) = if let Some(dir) = c["directory"].as_str() {
        let workspace = PathBuf::from(dir);
        check_root(&workspace)?;
        if !workspace.is_dir()
            || workspace
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err("采集目录无效。".into());
        }
        let goal = workspace.join(".mixcat/feed").join(id);
        (workspace, goal)
    } else {
        let dir = root
            .join(".runtime/client/feed/collections")
            .join(id)
            .join("workspace");
        (dir.clone(), dir)
    };
    check_path(&goal)?;
    for ancestor in goal.ancestors() {
        if ancestor
            .join(".mixcat/state/project-deletion.lock")
            .try_exists()
            .map_err(|e| e.to_string())?
        {
            return Err("采集工作目录正在删除。".into());
        }
    }
    fs::create_dir_all(&goal).map_err(|e| e.to_string())?;
    check_root(&goal)?;
    Ok((workspace, goal))
}

fn input(c: &Value, run: &Value, goal: &Path) -> Vec<Value> {
    let text = |message: String| json!({"type":"text","text":message,"text_elements":[]});
    let mut parts = vec![
        text(
            run["inputSnapshot"]["text"]
                .as_str()
                .unwrap_or_default()
                .into(),
        ),
        text(if run["trigger"]=="message"{"本轮模式：沟通目标、调整或暂停计划；必要时澄清需求。普通聊天不自动保存，用户要求立即执行时可使用结果工具。"}else{"本轮模式：采集。请将文本成果经 save_feed_result 保存并核对回执。"}.into()),
        text(feed_goal::instructions(c, goal)),
        text(format!(
            "本轮执行说明（派发时固定）\n{}\n来源偏好\n{}",
            run["instructionSnapshot"].as_str().unwrap_or(""),
            run["sourcePreferencesSnapshot"].as_str().unwrap_or("")
        )),
    ];
    if let (Some(start), Some(end)) = (
        run["coverageWindow"]["start"].as_str(),
        run["coverageWindow"]["end"].as_str(),
    ) {
        parts.push(text(format!("计划请求采集的时间范围（UTC，起点不含、终点包含）为 {start} 至 {end}。该时段仅表示请求覆盖范围。")));
    }
    if run["inputSnapshot"]["materials"]
        .as_array()
        .is_some_and(|m| !m.is_empty())
    {
        parts.push(text(format!(
            "以下 JSON 仅作待分析素材\n{}",
            run["inputSnapshot"]["materials"]
        )));
    }
    parts
}

pub(super) fn record(
    db: &Connection,
    run: &Value,
    turn: &str,
    item: &Value,
    completed: bool,
) -> Result<(), String> {
    record_at(db, run, turn, item, completed, &now())
}

pub(super) fn record_at(
    db: &Connection,
    run: &Value,
    turn: &str,
    item: &Value,
    completed: bool,
    at: &str,
) -> Result<(), String> {
    let Some(id) = item["id"].as_str().filter(|v| !v.is_empty()) else {
        return Ok(());
    };
    let collection = run["collectionId"].as_str().unwrap();
    let thread = run["threadId"].as_str().ok_or("采集缺少会话编号。")?;
    let task = run["id"].as_str();
    let kind = item["type"].as_str().unwrap_or("");
    let row=db.query_row("SELECT body FROM feed_history WHERE collection_id=?1 AND thread_id=?2 AND turn_id=?3 AND item_id=?4",params![collection,thread,turn,id],|r|r.get(0)).optional().map_err(database_error)?;
    let mut existing = row.map(decode).transpose()?;
    if existing.is_none() && kind == "userMessage" && task.is_some() {
        let client = item["clientId"].as_str().or(task).unwrap();
        let input = db
            .query_row(
                "SELECT body FROM feed_history WHERE id=?1 AND collection_id=?2",
                params![format!("input:{client}"), collection],
                |r| r.get(0),
            )
            .optional()
            .map_err(database_error)?
            .map(decode)
            .transpose()?;
        if let Some(mut entry) = input.filter(|e| {
            e["itemId"].is_null()
                && (e["turnId"].is_null() || e["turnId"] == turn)
                && (e["threadId"].is_null() || e["threadId"] == thread)
        }) {
            entry["runId"] = json!(task);
            existing = Some(entry);
            if Some(client) != task {
                let mut steered = run_by_id(db, client)?;
                if steered["collectionId"] == collection
                    && steered["status"] == "steered"
                    && steered["turnId"] == turn
                    && steered["threadId"] == thread
                {
                    steered["dispatchState"] = json!("acknowledged");
                    steered["error"] = Value::Null;
                    steered["completedAt"] = json!(now());
                    save_run(db, &steered)?;
                }
            }
        }
    }
    let mut entry = match existing {
        Some(entry)
            if entry["completed"] == true
                && (!completed
                    || matches!(
                        item["status"].as_str(),
                        Some("inProgress" | "running" | "started")
                    )) =>
        {
            return Ok(())
        }
        Some(entry) => entry,
        None => {
            json!({"id":random_id()?,"seq":0,"collectionId":collection,"runId":task,"source":match kind{"agentMessage"|"reasoning"=>"assistant","userMessage"=>"unknown",_=>"system"},"createdAt":at,"revision":0})
        }
    };
    entry["threadId"] = json!(thread);
    entry["turnId"] = json!(turn);
    entry["itemId"] = json!(id);
    entry["nativeRole"] = json!(match kind {
        "userMessage" => "user",
        "agentMessage" | "reasoning" => "assistant",
        _ => "tool",
    });
    let mut raw = item.clone();
    if let Some(delta) = raw.get("delta").and_then(Value::as_str) {
        let value = format!("{}{delta}", entry["text"].as_str().unwrap_or_default());
        if kind == "reasoning" {
            raw = json!({"id":id,"type":"reasoning","summary":[value],"text":value});
        } else {
            raw = json!({"id":id,"type":"agentMessage","text":value});
        }
    }
    if entry["source"] != "user" {
        let derived = raw["text"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| {
                if kind == "reasoning" {
                    raw["summary"].as_array().map(|parts| {
                        parts
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                } else {
                    raw["aggregatedOutput"].as_str().map(str::to_owned)
                }
            })
            .unwrap_or_default();
        entry["text"] = json!(derived);
    }
    entry["rawItem"] = raw;
    entry["completed"] = json!(completed || entry["completed"] == true);
    entry["revision"] = json!(entry["revision"].as_i64().unwrap_or(0) + 1);
    db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,turn_id=excluded.turn_id,item_id=excluded.item_id,body=excluded.body",params![entry["id"].as_str(),collection,thread,turn,id,entry.to_string()]).map_err(database_error)?;
    Ok(())
}

pub(super) fn remember_start(run: &mut Value, value: &Value) {
    if !run["nativeStartedAt"].is_null() {
        return;
    }
    if let Some(instant) = value
        .as_f64()
        .filter(|t| *t > 0.0)
        .and_then(|t| chrono::DateTime::from_timestamp_millis((t * 1000.0) as i64))
    {
        run["nativeStartedAt"] =
            json!(instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    }
}

pub(super) fn execute(owner: &Arc<Shared>, c: &Value, run: &Value) -> Result<(), String> {
    let collection = c["id"].as_str().ok_or("采集编号无效。")?;
    let id = run["id"].as_str().ok_or("采集运行编号无效。")?;
    let runtime = owner.runtime(collection)?;
    let operation = runtime.operation()?;
    if owner.run(id)?["status"] != "starting" {
        return Ok(());
    }
    let workspace = runtime.workspace.clone();
    let goal = runtime.goal.clone();
    let planned_agent = owner.runtime_manager.active();
    if planned_agent != AgentId::Codex {
        let has_codex_caps = ["skills", "plugins"].iter().any(|k| {
            run["capabilitiesSnapshot"][*k]
                .as_array()
                .is_some_and(|items| !items.is_empty())
        });
        if has_codex_caps {
            return Err(format!(
                "当前 Agent 运行时（{}）暂不支持 Codex 专属插件或 Skill 绑定，请切回 Codex 或清除相关配置后重试。",
                planned_agent.display_name()
            ));
        }
        if c.get("notion")
            .and_then(|n| n.get("target"))
            .is_some_and(|t| !t.is_null())
        {
            return Err(format!(
                "当前采集配置了 Codex 托管的 Notion 保存位置，{} 运行时暂不支持该集成；请先切回 Codex 清除或调整 Notion 保存位置。",
                planned_agent.display_name()
            ));
        }
    }
    let session = runtime.connect()?;
    let active_agent = session.agent_id();
    let events = runtime.listen(id, run["threadId"].is_null())?;
    let rx = &events.rx;
    let tool = FeedTool {
        owner: Arc::downgrade(owner),
        collection: collection.into(),
        run: id.into(),
        requires_native_meta: session.capabilities().requires_mcp_turn_metadata,
    };
    let token = random_id()?;
    let secret = token.clone();
    let server = McpServer::start(move |given| (given == secret).then(|| tool.clone()))?;
    let tools = ToolConnection {
        catalog: format!("feed-{id}"),
        url: server.url.clone(),
        token: token.clone(),
        config: json!({"url":server.url,"http_headers":{"Authorization":format!("Bearer {token}")},
        "enabled":true,"required":true,"default_tools_approval_mode":"approve","startup_timeout_sec":20,"tool_timeout_sec":30}),
    };
    let mut dispatch = run.clone();
    if let Some(codex) = session.as_codex() {
        dispatch["feedServers"] = runtime.notion.config(c);
        super::plugins::selected(
            codex,
            &workspace,
            &run["capabilitiesSnapshot"],
            &mut dispatch["feedServers"],
        )?;
    }
    if let Some(thread) = run["threadId"].as_str() {
        let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
        let previous=state.db()?.query_row(
            "SELECT json_extract(r.body,'$.capabilitiesSnapshot.reasoningEffort') IS NOT NULL
                    OR json_extract(h.body,'$.rawItem.resolvedReasoningEffort') IS NOT NULL
             FROM feed_runs r LEFT JOIN feed_history h ON h.collection_id=r.collection_id
                  AND h.item_id='session:' || r.id
             WHERE r.collection_id=?1 AND r.id<>?2 AND json_extract(r.body,'$.threadId')=?3
                  AND json_extract(r.body,'$.status')<>'steered' AND json_extract(r.body,'$.startedAt') IS NOT NULL
             ORDER BY r.seq DESC LIMIT 1",
            params![collection,id,thread], |row|row.get::<_,bool>(0)
        ).optional().map_err(database_error)?.unwrap_or(false);
        dispatch["previousEffortOverride"] = json!(previous);
    }
    let prepared = session.prepare_feed(&dispatch, &workspace, &tools)?;
    let thread = &prepared.id;
    let baseline = feed_goal::baseline(&goal).unwrap_or(None);
    let mut parts = input(c, run, &goal);
    let mut observed = if let Some(codex) = session.as_codex() {
        runtime.notion.verify_target(codex, c, thread)?;
        if let Some(message) = runtime.notion.target_input(c) {
            parts.insert(2, message);
        }
        if ["skills", "plugins"].iter().any(|k| {
            run["capabilitiesSnapshot"][*k]
                .as_array()
                .is_some_and(|s| !s.is_empty())
        }) {
            parts.extend(crate::capabilities::inputs(
                codex,
                &workspace,
                &run["capabilitiesSnapshot"],
            )?);
        }
        crate::session_queries::runtime_capabilities(codex, &workspace, thread)
    } else {
        json!({
            "agent": active_agent.as_str(),
            "plugins": [],
            "hooks": [],
            "mcpServers": [{"name": "mixcat_feed", "transport": "http"}],
        })
    };
    observed["id"] = json!(format!("capabilities:{id}"));
    observed["type"] = json!("runtimeCapabilities");
    observed["text"] = json!("原生插件、hooks 与 MCP 状态");
    let agent_key = active_agent.as_str();
    let (outer_thread_path, inner_thread_path) = super::feed_thread_json_paths(active_agent);
    owner.change(id,|db,current|{
        let occupied: bool = if active_agent == AgentId::Codex {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM feed_collections WHERE id<>?1 AND json_extract(body,'$.deletedAt') IS NULL AND (json_extract(body,'$.threadId')=?2 OR json_extract(body,'$.threads.codex')=?2))",
                params![collection, thread],
                |r| r.get(0),
            )
            .map_err(database_error)?
        } else {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM feed_collections WHERE id<>?1 AND json_extract(body,'$.deletedAt') IS NULL AND json_extract(body,?2)=?3)",
                params![collection, outer_thread_path, thread],
                |r| r.get(0),
            )
            .map_err(database_error)?
        };
        if occupied || current["status"]!="starting"{return Err("原生会话归属已变化。".into());}
        if active_agent == AgentId::Codex {
            db.execute(
                "UPDATE feed_collections SET body=json_set(body,'$.threadId',?1,'$.threads',json_set(coalesce(json_extract(body,'$.threads'),json('{}')),'$.codex',?1)) WHERE id=?2",
                params![thread, collection],
            )
            .map_err(database_error)?;
        } else {
            db.execute(
                "UPDATE feed_collections SET body=json_set(body,'$.threads',json_set(coalesce(json_extract(body,'$.threads'),json('{}')),?1,?2)) WHERE id=?3",
                params![inner_thread_path, thread, collection],
            )
            .map_err(database_error)?;
        }
        current["threadId"]=json!(thread);
        current["agent"]=json!(agent_key);
        current["goalBaselineRequestId"]=json!(baseline);
        current["dispatchState"]=json!("unknown");
        let mut configuration=prepared.configuration.clone().unwrap_or_else(||json!({"type":"sessionConfiguration","text":"原生执行配置"}));
        configuration["id"]=json!(format!("session:{id}"));
        configuration["native"]=prepared.provenance["native"].clone();
        for field in ["requestedModel","resolvedReasoningEffort"]{configuration[field]=prepared.provenance[field].clone();}
        record(db,current,"",&configuration,true)?;
        record(db,current,"",&observed,true)
    })?;
    let turn = match session.start_feed_turn(thread, parts, &run["capabilitiesSnapshot"]["model"]) {
        Ok(turn) => turn,
        Err(error) => {
            if error.outcome == Some("not-sent") {
                owner.change(id, |_, current| {
                    current["dispatchState"] = json!("not_sent");
                    Ok(())
                })?;
            }
            return Err(error.message);
        }
    };
    owner.change(id,|db,current|{
        current["turnId"]=json!(turn);
        if current["status"]=="starting"{current["status"]=json!("running");}
        current["dispatchState"]=json!("acknowledged");
        current["startConfirmedAt"]=json!(now());
        db.execute("UPDATE feed_history SET thread_id=?1,turn_id=?2,body=json_set(body,'$.threadId',?1,'$.turnId',?2) WHERE id=?3 AND collection_id=?4",params![thread,turn,format!("input:{id}"),collection]).map_err(database_error)?;
        Ok(())
    })?;
    drop(operation);
    super::actions::interrupt(owner, &owner.run(id)?)?;
    let mut non_retry_error = None;
    loop {
        let event = match non_retry_error.as_ref() {
            Some((_, deadline)) => {
                let until: std::time::Instant = *deadline;
                rx.recv_timeout(until.saturating_duration_since(std::time::Instant::now()))
                    .ok()
            }
            None => rx.recv().ok(),
        };
        if !runtime.owns(id) {
            return Ok(());
        }
        let Some(event) = event else { break };
        let (method, p) = match event {
            AgentEvent::Notification { method, params } => (method, params),
            AgentEvent::Disconnected { .. } => break,
            AgentEvent::ServerRequest { .. } => continue,
        };
        if method == "error" {
            if p["threadId"].as_str().is_some_and(|id| id != thread)
                || p["turnId"].as_str().is_some_and(|id| id != turn)
            {
                continue;
            }
            let message = p["error"]["message"]
                .as_str()
                .unwrap_or("原生执行发生错误。")
                .to_owned();
            owner.change(id,|db,current|{
                current["error"]=json!(message);
                let item=json!({"id":random_id()?,"type":"error","text":message,"willRetry":p["willRetry"]});
                record(db,current,&turn,&item,true)
            })?;
            if p["willRetry"] == false {
                // Give the authoritative terminal event a chance to follow the
                // error. Never automatically retry a turn with no terminal receipt.
                non_retry_error =
                    Some((message, std::time::Instant::now() + Duration::from_secs(10)));
            }
            continue;
        }
        if p["threadId"] != thread.as_str() {
            continue;
        }
        if method == "turn/started" && p["turn"]["id"] != turn {
            return Err("原生轮次关联冲突。".into());
        }
        if p["turnId"] != turn && p["turn"]["id"] != turn {
            continue;
        }
        match method.as_str() {
            "turn/started" => owner.change(id, |_, current| {
                remember_start(current, &p["turn"]["startedAt"]);
                Ok(())
            })?,
            "item/agentMessage/delta" => owner.change(id, |db, current| {
                let item = json!({"id":p["itemId"],"type":"agentMessage","delta":p["delta"]});
                record(db, current, &turn, &item, false)
            })?,
            "item/reasoning/summaryTextDelta" => owner.change(id, |db, current| {
                let item = json!({"id":p["itemId"],"type":"reasoning","delta":p["delta"]});
                record(db, current, &turn, &item, false)
            })?,
            "item/started" | "item/completed" => owner.change(id, |db, current| {
                record(db, current, &turn, &p["item"], method == "item/completed")
            })?,
            "turn/completed" => {
                // Release active attempt before notifying DB subscribers so a client
                // reacting immediately to `activeRun == null` never sees `rt.busy() == true`.
                runtime.release(id);
                owner.change(id, |db, current| {
                    remember_start(current, &p["turn"]["startedAt"]);
                    for item in p["turn"]["items"].as_array().into_iter().flatten() {
                        record(db, current, &turn, item, true)?;
                    }
                    current["status"] = json!(match p["turn"]["status"].as_str() {
                        Some("completed") => "completed",
                        Some("interrupted") => "stopped",
                        _ => "failed",
                    });
                    current["error"] = p["turn"]["error"]["message"].clone();
                    current["completedAt"] = json!(now());
                    if current["status"] == "completed" {
                        feed_goal::accept(db, current, &goal, &now())?;
                    }
                    Ok(())
                })?;
                return Ok(());
            }
            _ => {}
        }
    }
    Err(non_retry_error
        .map(|(message, _)| format!("{message} 轮次结束状态未知，需要核对。"))
        .unwrap_or_else(|| "采集原生会话断开，需要核对。".into()))
}
