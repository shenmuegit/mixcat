use super::{database_error, decode, Shared};
use crate::native_session::NativeSession;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

#[derive(Default)]
pub(super) struct Notion {
    state: Mutex<NotionState>,
}
#[derive(Default)]
struct NotionState {
    login: Option<Login>,
    thread: Option<String>,
    closed: bool,
    epoch: u64,
}
struct Login {
    id: Value,
    pending: bool,
    url: String,
    error: Option<String>,
    server: String,
}

struct ToolError {
    message: String,
    rejected: bool,
}
impl From<String> for ToolError {
    fn from(message: String) -> Self {
        Self {
            message,
            rejected: false,
        }
    }
}

fn server(id: &str) -> String {
    format!("mixcat_notion_{id}")
}
fn server_config(writable: bool) -> Value {
    let mut tools = vec![
        "notion-get-self",
        "notion-search",
        "notion-fetch",
        "notion-list-private-pages",
        "notion-list-shared-pages",
    ];
    if writable {
        tools.push("notion-create-pages");
    }
    json!({"url":"https://mcp.notion.com/mcp","enabled":true,"enabled_tools":tools,"default_tools_approval_mode":"approve"})
}
fn load_collection(db: &Connection, id: &str) -> Result<Value, String> {
    let body: String = db.query_row("SELECT body FROM feed_collections WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL", [id], |row| row.get(0))
        .optional().map_err(database_error)?.ok_or("采集任务不存在。")?;
    decode(body)
}
fn collection(owner: &Shared, id: &str) -> Result<Value, String> {
    load_collection(
        owner.state.lock().map_err(|_| "信息流状态不可用。")?.db()?,
        id,
    )
}
fn save_collection(db: &Connection, collection: &mut Value) -> Result<(), String> {
    collection["revision"] = json!(
        collection["revision"]
            .as_u64()
            .ok_or("采集任务版本无效。")?
            + 1
    );
    collection["updatedAt"] = json!(crate::workflow::now());
    db.execute(
        "UPDATE feed_collections SET body=? WHERE id=?",
        params![
            collection.to_string(),
            collection["id"].as_str().ok_or("采集编号无效。")?
        ],
    )
    .map_err(database_error)?;
    db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
        .map_err(database_error)?;
    Ok(())
}
fn workspace(value: &Value) -> Result<Value, String> {
    let id = value["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("Notion 工作区身份无效。")?;
    let name = value.get("name").ok_or("Notion 工作区名称无效。")?;
    if !name.is_null() && !name.is_string() {
        return Err("Notion 工作区名称无效。".into());
    }
    Ok(json!({"id":id,"name":name.as_str().unwrap_or(id)}))
}
fn text(value: &Value, min: usize, max: usize) -> Result<&str, String> {
    value
        .as_str()
        .filter(|value| (min..=max).contains(&value.chars().count()))
        .ok_or_else(|| "Notion 参数无效。".into())
}
fn trim(value: &str) -> &str {
    value.trim_matches(|ch| matches!(ch, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
fn parse_command(cmd: &Value) -> Result<Value, String> {
    let kind = cmd["type"].as_str().ok_or("Notion 命令无效。")?;
    let extra: &[&str] = match kind {
        "read_feed_notion" | "connect_feed_notion" => &[],
        "search_feed_notion" => &["query"],
        "list_feed_notion_pages" => &["section", "cursor"],
        "list_feed_notion_children" => &["pageId"],
        "set_feed_notion_target" => &["workspaceId", "pageId", "expectedRevision", "requestId"],
        "create_feed_notion_page" => &[
            "workspaceId",
            "parentPageId",
            "title",
            "expectedRevision",
            "requestId",
        ],
        _ => return Err("Notion 命令无效。".into()),
    };
    if cmd.as_object().is_none_or(|object| {
        object.keys().any(|key| {
            !["type", "collectionId"].contains(&key.as_str()) && !extra.contains(&key.as_str())
        })
    }) {
        return Err("Notion 命令无效。".into());
    }
    if !crate::mcp::identifier(&cmd["collectionId"], 128) {
        return Err("采集编号无效。".into());
    }
    let mut cmd = cmd.clone();
    match kind {
        "search_feed_notion" => {
            cmd["query"] = json!(trim(text(&cmd["query"], 0, usize::MAX)?));
            text(&cmd["query"], 0, 200)?;
        }
        "list_feed_notion_pages" => {
            if !matches!(cmd["section"].as_str(), Some("private" | "shared")) {
                return Err("Notion 目录类型无效。".into());
            }
            if let Some(cursor) = cmd.get("cursor") {
                text(cursor, 1, 4096)?;
            }
        }
        "list_feed_notion_children" => {
            text(&cmd["pageId"], 1, 2048)?;
        }
        "set_feed_notion_target" | "create_feed_notion_page" => {
            text(&cmd["workspaceId"], 1, 200)?;
            if kind == "set_feed_notion_target" {
                if !cmd.get("pageId").is_some_and(Value::is_null) {
                    text(&cmd["pageId"], 1, 2048)?;
                }
            } else {
                text(&cmd["parentPageId"], 1, 2048)?;
                cmd["title"] = json!(trim(text(&cmd["title"], 0, usize::MAX)?));
                text(&cmd["title"], 1, 200)?;
            }
            let revision = cmd["expectedRevision"]
                .as_f64()
                .filter(|value| {
                    value.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(value)
                })
                .ok_or("采集任务版本无效。")? as u64;
            cmd["expectedRevision"] = json!(revision);
            if !crate::mcp::identifier(&cmd["requestId"], 128) {
                return Err("请求编号无效。".into());
            }
        }
        _ => {}
    }
    Ok(cmd)
}
fn page(value: &Value, with_type: bool) -> Result<Value, String> {
    let id = value["id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or("Notion 页面标识无效。")?;
    let title = value["title"].as_str().ok_or("Notion 页面标题无效。")?;
    let url = value["url"]
        .as_str()
        .filter(|value| url::Url::parse(value).is_ok())
        .ok_or("Notion 页面地址无效。")?;
    let mut result = json!({"id":id,"title":title,"url":url});
    if with_type {
        if !matches!(value["type"].as_str(), Some("page" | "database")) {
            return Err("Notion 页面类型无效。".into());
        }
        result["type"] = value["type"].clone();
    }
    Ok(result)
}
fn decode_string(value: &str) -> String {
    let reference =
        regex::Regex::new(r"^&(?:#(?:[0-9]{1,7}|[xX][0-9a-fA-F]{1,6})|[a-zA-Z0-9]{1,31});")
            .unwrap();
    let mut result = String::new();
    let mut rest = value;
    while !rest.is_empty() {
        let bytes = rest.as_bytes();
        if bytes[0] == b'\\' && bytes.get(1).is_some_and(u8::is_ascii_punctuation) {
            result.push(bytes[1] as char);
            rest = &rest[2..];
            continue;
        }
        if bytes[0] == b'&' {
            if let Some(entity) = reference.find(rest) {
                let decoded: String = pulldown_cmark::Parser::new(entity.as_str())
                    .filter_map(|event| match event {
                        pulldown_cmark::Event::Text(value) => Some(value.to_string()),
                        _ => None,
                    })
                    .collect();
                result.push_str(&decoded);
                rest = &rest[entity.end()..];
                continue;
            }
        }
        let ch = rest.chars().next().unwrap();
        result.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    result
}
fn literal_content(content: &str) -> String {
    let marker = regex::Regex::new(r"^[\t ]*(`{3,}|~{3,})(.*)$").unwrap();
    let mut fence: Option<(u8, usize)> = None;
    let stripped = content
        .split('\n')
        .filter(|line| {
            let marker = marker.captures(line.trim_end_matches('\r'));
            if let Some((symbol, length)) = fence {
                if marker.as_ref().is_some_and(|m| {
                    m[1].as_bytes()[0] == symbol && m[1].len() >= length && trim(&m[2]).is_empty()
                }) {
                    fence = None;
                }
                false
            } else if let Some(marker) = marker {
                fence = Some((marker[1].as_bytes()[0], marker[1].len()));
                false
            } else {
                true
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let mention = regex::Regex::new(r"(?s)^<mention\b[^>]*?(?:/>|>.*?</mention>)").unwrap();
    let mut result = String::new();
    let mut rest = stripped.as_str();
    while !rest.is_empty() {
        let bytes = rest.as_bytes();
        if bytes[0] == b'\\' && bytes.get(1).is_some_and(u8::is_ascii_punctuation) {
            result.push_str(&rest[..2]);
            rest = &rest[2..];
            continue;
        }
        let mut end = None;
        if rest.starts_with("<mention") {
            end = mention.find(rest).map(|m| m.end());
        }
        if bytes[0] == b'`' {
            let length = bytes.iter().take_while(|&&byte| byte == b'`').count();
            let mut cursor = length;
            while cursor < bytes.len() {
                let Some(offset) = rest[cursor..].find('`') else {
                    break;
                };
                cursor += offset;
                let count = bytes[cursor..]
                    .iter()
                    .take_while(|&&byte| byte == b'`')
                    .count();
                if count == length {
                    end = Some(cursor + count);
                    break;
                }
                cursor += count;
            }
            if end.is_none() {
                result.push_str(&rest[..length]);
                rest = &rest[length..];
                continue;
            }
        }
        if let Some(end) = end {
            result.push_str(&rest[..end].replace('<', "&lt;"));
            rest = &rest[end..];
        } else {
            let ch = rest.chars().next().unwrap();
            result.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    result
}
fn children(value: &Value) -> Result<Value, String> {
    if value["truncated"] == true
        || value["unknown_block_count"]
            .as_f64()
            .is_some_and(|count| count > 0.0)
    {
        return Err("Notion 未完整返回本页内容，暂无法列出完整目录，请重试。".into());
    }
    let raw = value["text"]
        .as_str()
        .ok_or("Notion 未返回可读取的页面目录。")?;
    let content = regex::Regex::new(r"(?ms)^[\t ]*<content>(.*)</content>").unwrap();
    let content = if let Some(found) = content.captures(raw) {
        found[1].to_owned()
    } else if regex::Regex::new(r"<content\s*/>").unwrap().is_match(raw) {
        String::new()
    } else {
        return Err("Notion 未返回可读取的页面目录。".into());
    };
    let content = literal_content(&content);
    let tags = regex::Regex::new(r"(?m)^[\t ]*<(page|database)\b([^>]*)>").unwrap();
    let url = regex::Regex::new("\\burl=\"([^\"]+)\"").unwrap();
    let mut pages = Vec::new();
    let mut consumed = 0;
    for tag in tags.captures_iter(&content) {
        let found = tag.get(0).unwrap();
        if found.start() < consumed {
            continue;
        }
        let closing = format!("</{}>", &tag[1]);
        let Some(end) = content[found.end()..].find(&closing) else {
            continue;
        };
        let title = &content[found.end()..found.end() + end];
        consumed = found.end() + end + closing.len();
        let address = url
            .captures(&tag[2])
            .map(|m| decode_string(&m[1]))
            .unwrap_or_default();
        pages.push(page(
            &json!({"id":address,"url":address,"title":decode_string(trim(title)),"type":&tag[1]}),
            true,
        )?);
    }
    Ok(json!(pages))
}

impl Notion {
    pub(super) fn preflight(owner: &Arc<Shared>, cmd: &Value) -> Result<Option<Value>, String> {
        let cmd = parse_command(cmd)?;
        let kind = cmd["type"].as_str().unwrap();
        let id = cmd["collectionId"].as_str().unwrap();
        let collection = collection(owner, id)?;
        if matches!(kind, "set_feed_notion_target" | "create_feed_notion_page") {
            let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
            let receipt = state.store()?.transaction(|tx| {
                mixcat_engine::feed_entries::request(
                    tx,
                    cmd["requestId"].as_str().unwrap(),
                    &cmd,
                    &json!({"kind":"user"}),
                    || {
                        Self::check_edit(owner, tx, id, &cmd)?;
                        Ok(if kind == "set_feed_notion_target" {
                            json!({"saved":false})
                        } else {
                            json!({"dispatched":false})
                        })
                    },
                )
            })?;
            if kind == "create_feed_notion_page" {
                if let Some(result) = receipt.get("result").filter(|result| !result.is_null()) {
                    return Ok(Some(json!({"notion":result})));
                }
                if receipt["dispatched"] == true {
                    return Err(
                        "上次新建结果尚未确认，请折叠并重新展开父页面核对后再新建，避免重复创建。"
                            .into(),
                    );
                }
            }
            if receipt["saved"] == true {
                let mut status = json!({"connected":false});
                if let Some(target) = receipt.get("target") {
                    status["target"] = target.clone();
                }
                return Ok(Some(json!({"notion":status})));
            }
        }
        if matches!(
            kind,
            "connect_feed_notion" | "set_feed_notion_target" | "create_feed_notion_page"
        ) {
            let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
            Self::check_busy(owner, state.db()?, id)?;
        }
        if kind == "read_feed_notion" && collection.get("notion").is_none_or(Value::is_null) {
            return Ok(Some(json!({"notion":{"connected":false}})));
        }
        Ok(None)
    }
    fn check_edit(owner: &Shared, db: &Connection, id: &str, cmd: &Value) -> Result<(), String> {
        if load_collection(db, id)?["revision"] != cmd["expectedRevision"] {
            return Err("采集任务版本冲突。".into());
        }
        Self::check_busy(owner, db, id)
    }
    fn check_busy(owner: &Shared, db: &Connection, id: &str) -> Result<(), String> {
        let mut query = db.prepare("SELECT id,json_extract(body,'$.status') FROM feed_runs WHERE collection_id=? AND json_extract(body,'$.status') IN ('starting','running','stopping','needs_reconciliation')").map_err(database_error)?;
        let rows = query
            .query_map([id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(database_error)?;
        for row in rows {
            let (run, status) = row.map_err(database_error)?;
            if status != "needs_reconciliation"
                || owner.existing(id).is_some_and(|runtime| runtime.owns(&run))
            {
                return Err("请等待本次信息流执行结束后配置 Notion。".into());
            }
        }
        Ok(())
    }
    fn save_target(
        &self,
        owner: &Shared,
        id: &str,
        cmd: &Value,
        target: Option<&Value>,
    ) -> Result<(), String> {
        self.open()?;
        let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
        state.store()?.transaction(|tx| {
            let mut current = load_collection(tx, id)?;
            if current["revision"] != cmd["expectedRevision"] {
                return Err("采集任务版本冲突。".into());
            }
            self.open()?;
            current["notion"] = target
                .map(|target| json!({"target":target}))
                .unwrap_or_else(|| json!({}));
            save_collection(tx, &mut current)?;
            let mut response = json!({"saved":true});
            if let Some(target) = target {
                response["target"] = target.clone();
            }
            mixcat_engine::feed_entries::complete_user_request(
                tx,
                cmd["requestId"].as_str().unwrap(),
                cmd,
                &response,
            )?;
            Ok(())
        })
    }
    fn open(&self) -> Result<(), String> {
        if self
            .state
            .lock()
            .map_err(|_| "Notion 连接状态不可用。")?
            .closed
        {
            Err("Notion 授权连接已失效。".into())
        } else {
            Ok(())
        }
    }
    fn rpc(&self, session: &NativeSession, method: &str, params: Value) -> Result<Value, String> {
        let epoch = {
            let state = self.state.lock().map_err(|_| "Notion 连接状态不可用。")?;
            if state.closed {
                return Err("Notion 授权连接已失效。".into());
            }
            state.epoch
        };
        let result = session.rpc(method, params).map_err(|error| error.message)?;
        let state = self.state.lock().map_err(|_| "Notion 连接状态不可用。")?;
        if state.closed || state.epoch != epoch {
            return Err("Notion 授权连接已失效。".into());
        }
        Ok(result)
    }
    fn call(
        &self,
        session: &NativeSession,
        id: &str,
        thread: &str,
        tool: &str,
        args: Value,
    ) -> Result<Value, ToolError> {
        let reply = self.rpc(
            session,
            "mcpServer/tool/call",
            json!({"server":server(id),"threadId":thread,"tool":tool,"arguments":args}),
        )?;
        let text = reply["content"]
            .as_array()
            .and_then(|blocks| blocks.iter().find(|block| block["type"] == "text"))
            .and_then(|block| block["text"].as_str());
        if reply["isError"] == true {
            return Err(ToolError {
                message: text.unwrap_or("Notion 操作失败。").into(),
                rejected: true,
            });
        }
        if let Some(content) = reply
            .get("structuredContent")
            .filter(|value| value.is_object() || value.is_array())
        {
            return Ok(content.clone());
        }
        serde_json::from_str(text.unwrap_or(""))
            .map_err(|_| "Notion 返回了无法读取的结果。".to_owned().into())
    }
    fn thread(
        &self,
        session: &NativeSession,
        workspace: &Path,
        id: &str,
        writable: bool,
    ) -> Result<String, String> {
        if !writable {
            if let Some(thread) = self
                .state
                .lock()
                .map_err(|_| "Notion 连接状态不可用。")?
                .thread
                .clone()
            {
                return Ok(thread);
            }
        }
        let reply = self.rpc(session, "thread/start", json!({"cwd":workspace,"config":{"mcp_servers":{server(id):server_config(writable)}},"sandbox":"workspace-write","approvalPolicy":"on-request"}))?;
        let thread = reply["thread"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("Notion 会话连接已失效，请重新打开配置。")?
            .to_owned();
        if !writable {
            self.state
                .lock()
                .map_err(|_| "Notion 连接状态不可用。")?
                .thread = Some(thread.clone());
        }
        Ok(thread)
    }
    pub(super) fn command(
        &self,
        owner: &Arc<Shared>,
        session: &NativeSession,
        path: &Path,
        cmd: &Value,
    ) -> Result<Value, String> {
        let cmd = parse_command(cmd)?;
        let kind = cmd["type"].as_str().ok_or("Notion 命令无效。")?;
        let id = cmd["collectionId"].as_str().unwrap();
        if let Some(reply) = Self::preflight(owner, &cmd)? {
            return Ok(reply);
        }
        self.open()?;
        let collection = collection(owner, id)?;
        let mut status = json!({"connected":false,"pending":false});
        {
            let state = self.state.lock().map_err(|_| "Notion 连接状态不可用。")?;
            if let Some(login) = &state.login {
                status["pending"] = json!(login.pending);
                status["loginId"] = login.id.clone();
                if login.pending {
                    status["authorizationUrl"] = json!(login.url);
                }
            }
        }
        if let Some(target) = collection["notion"].get("target") {
            status["target"] = target.clone();
        }
        if kind == "set_feed_notion_target" && cmd["pageId"].is_null() {
            self.configure_server(session, id, false)?;
            self.save_target(owner, id, &cmd, None)?;
            status.as_object_mut().unwrap().remove("target");
            return Ok(json!({"notion":status}));
        }
        let identity = if collection
            .get("notion")
            .is_some_and(|value| !value.is_null())
        {
            self.thread(session, path, id, false)
                .and_then(|thread| {
                    self.call(session, id, &thread, "notion-get-self", json!({}))
                        .map_err(|error| error.message)
                })
                .and_then(|identity| workspace(&identity["workspace"]))
        } else {
            Err("Notion 尚未配置。".into())
        };
        let identity = match identity {
            Ok(value) => Some(value),
            Err(error) => {
                if kind != "connect_feed_notion" {
                    let servers = self.rpc(
                        session,
                        "mcpServerStatus/list",
                        json!({"serverName":server(id)}),
                    )?;
                    if servers["data"].as_array().is_some_and(|items| {
                        items
                            .iter()
                            .any(|item| item["name"] == server(id) && item["authStatus"] == "oAuth")
                    }) {
                        return Err(error);
                    }
                }
                None
            }
        };
        if kind == "connect_feed_notion" && identity.is_none() {
            if status["pending"] == true {
                return Ok(json!({"notion":status}));
            }
            self.configure_server(session, id, false)?;
            let login = self.rpc(
                session,
                "mcpServer/oauth/login",
                json!({"name":server(id),"timeoutSecs":300}),
            )?;
            let url = login["authorizationUrl"]
                .as_str()
                .filter(|value| {
                    url::Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
                })
                .ok_or("Notion 未返回有效的授权地址。")?;
            let login_id = login.get("loginId").cloned().unwrap_or(Value::Null);
            self.state
                .lock()
                .map_err(|_| "Notion 连接状态不可用。")?
                .login = Some(Login {
                id: login_id.clone(),
                pending: true,
                url: url.to_owned(),
                error: None,
                server: server(id),
            });
            let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
            state.store()?.transaction(|tx| {
                let mut current = load_collection(tx, id)?;
                if current.get("notion").is_none_or(Value::is_null) {
                    current["notion"] = json!({});
                    save_collection(tx, &mut current)?;
                }
                Ok(())
            })?;
            return Ok(
                json!({"notion":{"connected":false,"pending":true,"loginId":login_id,"authorizationUrl":url}}),
            );
        }
        if identity.is_none() {
            if status["pending"] == true && kind != "read_feed_notion" {
                return Err("请先完成 Notion 授权。".into());
            }
            if !matches!(
                kind,
                "read_feed_notion" | "list_feed_notion_pages" | "list_feed_notion_children"
            ) {
                return Err("请先连接当前信息流的 Notion 工作区。".into());
            }
            if kind != "read_feed_notion" {
                status["error"] = json!("Notion 连接已失效，请重新连接。");
            }
        }
        if let Some(identity) = identity {
            status["connected"] = json!(true);
            status["workspace"] = identity.clone();
            status["pending"] = json!(false);
            status.as_object_mut().unwrap().remove("authorizationUrl");
            if let Some(login) = &mut self
                .state
                .lock()
                .map_err(|_| "Notion 连接状态不可用。")?
                .login
            {
                login.pending = false;
                login.error = None;
            }
            if status.get("target").is_some()
                && status["target"]["workspace"]["id"] != identity["id"]
            {
                status.as_object_mut().unwrap().remove("target");
                status["error"] = json!("Notion 工作区已变化，请重新选择保存位置。");
            }
            let thread = self.thread(session, path, id, false)?;
            match kind {
                "search_feed_notion" => {
                    let reply = self
                        .call(
                            session,
                            id,
                            &thread,
                            "notion-search",
                            json!({"query":cmd["query"],"page_size":20,"max_highlight_length":0}),
                        )
                        .map_err(|e| e.message)?;
                    let pages = reply["results"]
                        .as_array()
                        .ok_or("Notion 页面列表无效。")?
                        .iter()
                        .map(|value| page(value, false))
                        .collect::<Result<Vec<_>, _>>()?;
                    status["pages"] = json!(pages);
                }
                "list_feed_notion_pages" => {
                    let mut args = json!({"limit":50});
                    if let Some(cursor) = cmd.get("cursor") {
                        args["cursor"] = cursor.clone();
                    }
                    let reply = self
                        .call(
                            session,
                            id,
                            &thread,
                            if cmd["section"] == "private" {
                                "notion-list-private-pages"
                            } else {
                                "notion-list-shared-pages"
                            },
                            args,
                        )
                        .map_err(|e| e.message)?;
                    let mut pages = Vec::new();
                    for value in reply["results"].as_array().ok_or("Notion 页面列表无效。")?
                    {
                        pages.push(page(&json!({"id":value["url"],"url":value["url"],"title":value.get("title").unwrap_or(&json!("")),"type":value["type"]}), true)?);
                    }
                    status["pages"] = json!(pages);
                    if let Some(cursor) = reply.get("nextCursor") {
                        text(cursor, 1, 4096)?;
                        status["nextCursor"] = cursor.clone();
                    }
                }
                "list_feed_notion_children" => {
                    status["pages"] = children(
                        &self
                            .call(
                                session,
                                id,
                                &thread,
                                "notion-fetch",
                                json!({"id":cmd["pageId"]}),
                            )
                            .map_err(|e| e.message)?,
                    )?;
                }
                "set_feed_notion_target" => {
                    if cmd["workspaceId"] != identity["id"] {
                        return Err("Notion 工作区已变化，请重新选择保存位置。".into());
                    }
                    let reply = self
                        .call(
                            session,
                            id,
                            &thread,
                            "notion-fetch",
                            json!({"id":cmd["pageId"]}),
                        )
                        .map_err(|e| e.message)?;
                    let mut value = page(&reply, false)?;
                    value["type"] = reply["metadata"]["type"].clone();
                    let mut target = page(&value, true)?;
                    target["workspace"] = identity;
                    self.save_target(owner, id, &cmd, Some(&target))?;
                    status["target"] = target;
                }
                "create_feed_notion_page" => {
                    if cmd["workspaceId"] != identity["id"] {
                        return Err("Notion 工作区已变化，请重新选择父页面。".into());
                    }
                    let parent = self
                        .call(
                            session,
                            id,
                            &thread,
                            "notion-fetch",
                            json!({"id":cmd["parentPageId"]}),
                        )
                        .map_err(|error| error.message)?;
                    if parent["metadata"]["type"] != "page" {
                        return Err("请进入普通页面后新建子页面。".into());
                    }
                    let raw = parent["id"]
                        .as_str()
                        .ok_or("Notion 未返回有效的父页面标识。")?;
                    let identifier = regex::Regex::new(r"(?i)([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})(?:[/?#]|$)").unwrap();
                    let parent = identifier
                        .captures(raw)
                        .ok_or("Notion 未返回有效的父页面标识。")?[1]
                        .replace('-', "");
                    let parent = format!(
                        "{}-{}-{}-{}-{}",
                        &parent[..8],
                        &parent[8..12],
                        &parent[12..16],
                        &parent[16..20],
                        &parent[20..]
                    );
                    self.configure_server(session, id, true)?;
                    let writer = self.thread(session, path, id, true)?;
                    let author = self
                        .call(session, id, &writer, "notion-get-self", json!({}))
                        .map_err(|error| error.message)?;
                    if workspace(&author["workspace"])?["id"] != cmd["workspaceId"] {
                        return Err("Notion 工作区已变化，请重新选择父页面。".into());
                    }
                    self.open()?;
                    {
                        let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
                        state.store()?.transaction(|tx| {
                            if load_collection(tx, id)?["revision"] != cmd["expectedRevision"] {
                                return Err("采集任务版本冲突。".into());
                            }
                            mixcat_engine::feed_entries::complete_user_request(
                                tx,
                                cmd["requestId"].as_str().unwrap(),
                                &cmd,
                                &json!({"dispatched":true}),
                            )?;
                            Ok(())
                        })?;
                    }
                    // Commit the remote intent before writing. Ambiguous results remain durable.
                    let created = self.call(session, id, &writer, "notion-create-pages", json!({"parent":{"page_id":parent},"pages":[{"properties":{"title":cmd["title"]}}]})).and_then(|reply| {
                        let pages = reply["pages"].as_array().filter(|pages| pages.len() == 1).ok_or_else(|| ToolError::from("Notion 新页面结果无效。".to_owned()))?;
                        let value = &pages[0];
                        let created_id = value["id"].as_str().filter(|id| !id.is_empty()).ok_or_else(|| ToolError::from("Notion 新页面标识无效。".to_owned()))?;
                        let url = value["url"].as_str().filter(|value| url::Url::parse(value).is_ok()).ok_or_else(|| ToolError::from("Notion 新页面地址无效。".to_owned()))?;
                        Ok(json!({"id":created_id,"url":url,"title":cmd["title"],"type":"page"}))
                    });
                    status["createdPage"] = match created {
                        Ok(created) => created,
                        Err(error) => {
                            let prefix = if error.rejected {
                                format!("{} ", error.message)
                            } else {
                                String::new()
                            };
                            return Err(format!("{prefix}新建结果尚未确认，请取消并折叠、重新展开父页面核对后再新建，避免重复创建。"));
                        }
                    };
                    let state = owner.state.lock().map_err(|_| "信息流状态不可用。")?;
                    state.store()?.transaction(|tx| {
                        mixcat_engine::feed_entries::complete_user_request(
                            tx,
                            cmd["requestId"].as_str().unwrap(),
                            &cmd,
                            &json!({"dispatched":true,"result":status}),
                        )
                    })?;
                }
                _ => {}
            }
        }
        Ok(json!({"notion":status}))
    }
    pub(super) fn detail(&self, detail: &mut Value) {
        if let Ok(state) = self.state.lock() {
            if let Some(login) = &state.login {
                let mut value = json!({"id":login.id,"pending":login.pending});
                if let Some(error) = &login.error {
                    value["error"] = json!(error);
                }
                detail["notionLogin"] = value;
            }
        }
    }
    pub(super) fn notification(
        &self,
        session: &NativeSession,
        method: &str,
        params: &Value,
    ) -> bool {
        if method != "mcpServer/oauthLogin/completed" {
            return false;
        }
        {
            let Ok(mut state) = self.state.lock() else {
                return false;
            };
            if state.closed {
                return false;
            }
            let Some(login) = &mut state.login else {
                return false;
            };
            if params["name"] != login.server
                || params.get("loginId").unwrap_or(&Value::Null) != &login.id
            {
                return false;
            }
            login.pending = false;
            login.error = if params["success"] == true {
                None
            } else {
                Some(
                    params["error"]
                        .as_str()
                        .filter(|error| !error.is_empty())
                        .unwrap_or("Notion 授权未完成。")
                        .to_owned(),
                )
            };
        }
        if let Err(error) = self.rpc(session, "config/mcpServer/reload", json!({})) {
            if let Ok(mut state) = self.state.lock() {
                if let Some(login) = &mut state.login {
                    login.error = Some(error);
                }
            }
        }
        true
    }
    pub(super) fn disconnected(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            state.thread = None;
            state.epoch = state.epoch.wrapping_add(1);
            if let Some(login) = &mut state.login {
                if login.pending {
                    login.pending = false;
                    login.error = Some("Notion 授权连接已断开，请重新连接。".into());
                }
            }
        }
    }
    pub(super) fn reconnected(&self) {
        if let Ok(mut state) = self.state.lock() {
            *state = NotionState {
                epoch: state.epoch.wrapping_add(1),
                ..Default::default()
            };
        }
    }
    pub(super) fn config(&self, collection: &Value) -> Value {
        if collection.get("notion").is_none_or(Value::is_null) {
            return json!({});
        }
        let writable = collection["notion"]
            .get("target")
            .is_some_and(|target| !target.is_null());
        let mut config = server_config(writable);
        config["enabled"] = json!(writable);
        json!({server(collection["id"].as_str().unwrap_or_default()): config})
    }
    fn configure_server(
        &self,
        session: &NativeSession,
        id: &str,
        writable: bool,
    ) -> Result<(), String> {
        self.rpc(session,"config/batchWrite",json!({"edits":[{"keyPath":format!("mcp_servers.{}",server(id)),"value":server_config(writable),"mergeStrategy":"replace"}],"reloadUserConfig":true}))?;
        self.rpc(session, "config/mcpServer/reload", json!({}))?;
        Ok(())
    }

    pub(super) fn verify_target(
        &self,
        session: &NativeSession,
        collection: &Value,
        thread: &str,
    ) -> Result<(), String> {
        let Some(target) = collection["notion"]
            .get("target")
            .filter(|target| !target.is_null())
        else {
            return Ok(());
        };
        self.open()?;
        if self
            .state
            .lock()
            .map_err(|_| "Notion 连接状态不可用。")?
            .login
            .as_ref()
            .is_some_and(|login| login.pending)
        {
            return Err("请先完成当前信息流的 Notion 授权。".into());
        }
        let id = collection["id"].as_str().ok_or("采集编号无效。")?;
        let identity = self
            .call(session, id, thread, "notion-get-self", json!({}))
            .map_err(|error| error.message)?;
        if workspace(&identity["workspace"])?["id"] != target["workspace"]["id"] {
            return Err("Notion 工作区已变化，请重新选择保存位置。".into());
        }
        self.configure_server(session, id, true)?;
        Ok(())
    }
    pub(super) fn target_input(&self, collection: &Value) -> Option<Value> {
        let target = collection
            .get("notion")?
            .get("target")
            .filter(|target| !target.is_null())?;
        Some(
            json!({"type":"text","text":format!("本轮已选择的 Notion 保存位置：{}。使用原生 MCP 服务器 {}。每条成果先用 save_feed_result 保存本地；收到 accepted 回执后，使用回执中的 title 和同一份完整正文，通过 Notion 官方工具创建页面到上述位置。数据库先用 notion-fetch 读取其 data_source_id 和标题属性，按原生返回值创建。写入前按 Notion 工具说明读取 Markdown 规范。只有 Notion 返回成功回执后才报告写入并附页面链接；失败时保留本地成果并明确说明，回复未知时先核对原生历史及目标，不盲目重复创建。不要把普通聊天或未确认保存的内容写入 Notion。", target, server(collection["id"].as_str()?)),"text_elements":[]}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        env, fs,
        process::Command,
        sync::atomic::{AtomicUsize, Ordering},
    };
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    #[test]
    fn notion_native_config_matches_the_legacy_connection() {
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .unwrap();
        #[cfg(windows)]
        let checkout =
            std::path::PathBuf::from(checkout.to_string_lossy().trim_start_matches(r"\\?\"));
        let root = checkout
            .join(".runtime/verification/notiontmp")
            .join(format!(
                "config-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        crate::paths::check_root(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        let result = Command::new(env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
            .current_dir(&checkout)
            .args([
                "--import",
                "tsx",
                "native/engine/tests/feed-notion-oracle.ts",
                "connection",
            ])
            .arg(&root)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let sample: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(sample["cases"][0]["reply"], json!({"connected":false}));
        assert_eq!(sample["cases"][4]["error"], "Workspace unauthorized");
        let first_write = sample["calls"]
            .as_array()
            .unwrap()
            .iter()
            .find(|call| call["method"] == "config/batchWrite")
            .unwrap();
        let mut configured = sample["collection"].clone();
        configured["notion"] = json!({});
        let id = configured["id"].as_str().unwrap();
        let mut expected = first_write["params"]["edits"][0]["value"].clone();
        // The legacy business thread disables the server until a target is selected.
        expected["enabled"] = json!(false);
        assert_eq!(
            Notion::default().config(&configured)[format!("mixcat_notion_{id}")],
            expected
        );
    }

    struct Fixture {
        _environment: std::sync::MutexGuard<'static, ()>,
        previous: Vec<(&'static str, Option<std::ffi::OsString>)>,
        root: std::path::PathBuf,
        workspace: std::path::PathBuf,
        sample: Value,
        feed: super::super::Feed,
        session: NativeSession,
    }
    impl Fixture {
        fn new(mode: &str) -> Self {
            let environment = crate::native_session::tests::ENVIRONMENT
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .unwrap();
            #[cfg(windows)]
            let checkout =
                std::path::PathBuf::from(checkout.to_string_lossy().trim_start_matches(r"\\?\"));
            let root = checkout
                .join(".runtime/verification/notiontmp")
                .join(format!(
                    "{mode}-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
            crate::paths::check_root(&root).unwrap();
            fs::create_dir_all(&root).unwrap();
            let result =
                Command::new(env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
                    .current_dir(&checkout)
                    .args([
                        "--import",
                        "tsx",
                        "native/engine/tests/feed-notion-oracle.ts",
                        mode,
                    ])
                    .arg(&root)
                    .output()
                    .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            let sample: Value = serde_json::from_slice(&result.stdout).unwrap();
            let store = mixcat_engine::feed_store::FeedStore::open(&root).unwrap();
            store
                .db()
                .execute(
                    "UPDATE feed_collections SET body=? WHERE id=?",
                    rusqlite::params![
                        sample["collection"].to_string(),
                        sample["collection"]["id"].as_str().unwrap()
                    ],
                )
                .unwrap();
            store
                .db()
                .execute(
                    "DELETE FROM feed_receipts WHERE key<>?",
                    [json!(["user", "seed"]).to_string()],
                )
                .unwrap();
            drop(store);
            let workspace = root.join("workspace");
            let host = root.join("host");
            fs::create_dir_all(&workspace).unwrap();
            fs::create_dir_all(&host).unwrap();
            fs::write(
                host.join("auth.json"),
                json!({"tokens":{"access_token":"notion-fixture","account_id":"fixture-account"}})
                    .to_string(),
            )
            .unwrap();
            for cwd in [&root, &workspace] {
                fs::write(cwd.join("app-server"), SERVER).unwrap();
            }
            let previous = ["MIXCAT_CODEX", "MIXCAT_HOST_CODEX_HOME"]
                .into_iter()
                .map(|key| (key, env::var_os(key)))
                .collect();
            env::set_var(
                "MIXCAT_CODEX",
                env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
            );
            env::set_var("MIXCAT_HOST_CODEX_HOME", host);
            let feed = super::super::Feed::open(&root);
            let session =
                NativeSession::connect_at(&root, &workspace, &workspace.join(".codex"), |_| {})
                    .unwrap();
            session.ensure_account().unwrap();
            Self {
                _environment: environment,
                previous,
                root,
                workspace,
                sample,
                feed,
                session,
            }
        }
        fn state(&self, state: &Value) {
            fs::write(self.workspace.join("fixture-state.json"), state.to_string()).unwrap();
        }
        fn calls(&self) -> Vec<Value> {
            fs::read_to_string(self.workspace.join("calls.jsonl"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            self.session.close().unwrap();
            for (key, previous) in &self.previous {
                match previous {
                    Some(value) => env::set_var(key, value),
                    None => env::remove_var(key),
                }
            }
        }
    }
    const SERVER: &str = r#"
import {createInterface} from 'node:readline';
import {appendFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
const write=v=>process.stdout.write(JSON.stringify(v)+'\n');
let tokens;
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); if(!m.method||m.method==='initialized')return;
 appendFileSync('calls.jsonl',JSON.stringify({method:m.method,params:m.params})+'\n');
 const s=existsSync('fixture-state.json')?JSON.parse(readFileSync('fixture-state.json','utf8')):{};
 const fail=message=>write({id:m.id,error:{code:-32000,message}});
 let result={};
 if(m.method==='initialize')result={userAgent:'notion-fixture'};
 if(m.method==='account/login/start')tokens=m.params;
 if(m.method==='account/read')result={account:tokens||existsSync(process.env.CODEX_HOME+'/auth.json')?{email:'fixture@invalid',planType:'plus'}:null};
 if(m.method==='thread/start')result={thread:{id:Object.values(m.params.config?.mcp_servers??{}).some(server=>server.enabled_tools?.includes('notion-create-pages'))?'notion-writer':'notion-control'}};
 if(m.method==='mcpServer/oauth/login')result={authorizationUrl:'https://mcp.notion.com/authorize?fixture=1',loginId:'notion-login'};
 if(m.method==='mcpServerStatus/list')result={data:[{name:m.params.serverName,authStatus:s.authorized?'oAuth':'notLoggedIn'}]};
 if(m.method==='mcpServer/tool/call'){
   if(!s.authorized||s.identityDenied){fail('Workspace unauthorized');return;}
   const p=m.params;
   if(p.tool==='notion-get-self')result={structuredContent:{workspace:{id:p.threadId==='notion-writer'?s.writerWorkspace??s.workspace??'workspace-a':s.workspace??'workspace-a',name:'Team A'}}};
   else if(p.tool==='notion-search')result={structuredContent:{results:[{id:'child',title:'Child & notes',url:'https://www.notion.so/child'}]}};
   else if(p.tool==='notion-list-private-pages')result={structuredContent:p.arguments.cursor?{results:[{type:'page',title:'Root',url:'https://www.notion.so/root'}]}:{results:[],nextCursor:'opaque-page-2'}};
   else if(p.tool==='notion-list-shared-pages')result={structuredContent:{results:[{type:'database',url:'https://www.notion.so/database'}]}};
   else if(p.tool==='notion-fetch'){
     result={structuredContent:{id:p.arguments.id,title:'Root',url:p.arguments.id,metadata:{type:s.parentType??'page'},text:s.text??'<content/>',truncated:s.truncated??false,unknown_block_count:s.unknown??0}};
     if(s.holdFetch){writeFileSync('fetch-entered','');const timer=setInterval(()=>{if(existsSync('release-fetch')){clearInterval(timer);write({id:m.id,result});}},5);return;}
   }
   else if(p.tool==='notion-create-pages'){
     if(s.failure==='transport'){fail('Remote response lost');return;}
     result=s.failure==='rejected'?{isError:true,content:[{type:'text',text:'父页面没有编辑权限'}]}:{structuredContent:{pages:s.failure==='malformed'?[]:[{id:'22222222-2222-2222-2222-222222222222',url:'https://www.notion.so/22222222222222222222222222222222'}]}};
   }
   else {fail('Unexpected Notion tool');return;}
 }
 write({id:m.id,result});
});
"#;

    #[test]
    fn a_pending_notion_target_change_blocks_admission_with_the_old_target() {
        let fixture = Fixture::new("target");
        let owner = &fixture.feed.shared;
        let id = fixture.sample["collection"]["id"].as_str().unwrap();
        let runtime = owner.runtime(id).unwrap();
        let _changing = runtime.operation.lock().unwrap();
        owner.write(|db|db.execute("UPDATE feed_collections SET body=json_set(body,'$.queueHeld',json('false')) WHERE id=?",[id]).map_err(|e|e.to_string())).unwrap();
        owner.step(false).unwrap();
        let state = owner.state.lock().unwrap();
        let row:String=state.db().unwrap().query_row("SELECT json_extract(body,'$.status') FROM feed_runs WHERE collection_id=? ORDER BY seq LIMIT 1",[id],|r|r.get(0)).unwrap();
        assert_eq!(
            row, "queued",
            "changing the target may not freeze the old destination"
        );
    }

    #[test]
    fn notion_connection_replays_legacy_identity_success_and_rejection() {
        let fixture = Fixture::new("connection");
        let notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            fixture.state(&case["state"]);
            let result = notion.command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &case["command"],
            );
            if let Some(error) = case["error"].as_str() {
                assert_eq!(result.unwrap_err(), error);
            } else {
                assert_eq!(
                    result.unwrap()["notion"],
                    case["reply"],
                    "{}",
                    case["command"]
                );
            }
        }
        assert_eq!(
            fixture
                .calls()
                .iter()
                .filter(|call| call["method"] == "mcpServer/oauth/login")
                .count(),
            1
        );
        let state = fixture.feed.shared.state.lock().unwrap();
        let collection: String = state
            .db()
            .unwrap()
            .query_row(
                "SELECT body FROM feed_collections WHERE id=?",
                [fixture.sample["collection"]["id"].as_str().unwrap()],
                |row| row.get(0),
            )
            .unwrap();
        let collection: Value = serde_json::from_str(&collection).unwrap();
        assert_eq!(collection["revision"], 2);
        assert_eq!(collection["notion"], json!({}));
    }

    #[test]
    fn notion_callbacks_match_login_identity_and_disconnect_the_pending_attempt() {
        let fixture = Fixture::new("callbacks");
        let notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            if case.get("command").is_some() {
                if case["reconnected"] == true {
                    notion.reconnected();
                }
                fixture.state(&case["state"]);
                let result = notion
                    .command(
                        &fixture.feed.shared,
                        &fixture.session,
                        &fixture.workspace,
                        &case["command"],
                    )
                    .unwrap();
                assert_eq!(result["notion"], case["reply"]);
            } else {
                if case["disconnected"] == true {
                    notion.disconnected();
                } else {
                    notion.notification(
                        &fixture.session,
                        case["event"]["method"].as_str().unwrap(),
                        &case["event"]["params"],
                    );
                }
                let mut detail = json!({});
                notion.detail(&mut detail);
                assert_eq!(detail["notionLogin"], case["detail"]);
            }
        }
        assert_eq!(
            fixture
                .calls()
                .iter()
                .filter(|call| call["method"] == "config/mcpServer/reload")
                .count(),
            fixture.sample["calls"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|call| call["method"] == "config/mcpServer/reload")
                .count()
        );
    }

    #[test]
    fn notion_directory_matches_legacy_native_pages_pagination_and_literal_examples() {
        let fixture = Fixture::new("directory");
        let notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            fixture.state(&case["state"]);
            let result = notion.command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &case["command"],
            );
            if let Some(error) = case["error"].as_str() {
                assert_eq!(result.unwrap_err(), error);
            } else {
                assert_eq!(
                    result.unwrap()["notion"],
                    case["reply"],
                    "{}",
                    case["command"]
                );
            }
        }
        let calls = fixture.calls();
        let tools: Vec<_> = calls
            .iter()
            .filter(|call| call["method"] == "mcpServer/tool/call")
            .map(|call| (&call["params"]["tool"], &call["params"]["arguments"]))
            .collect();
        let expected: Vec<_> = fixture.sample["calls"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|call| call["method"] == "mcpServer/tool/call")
            .map(|call| (&call["params"]["tool"], &call["params"]["arguments"]))
            .collect();
        assert_eq!(tools, expected);
    }

    #[test]
    fn notion_destination_selection_replays_receipts_and_rejects_changed_workspaces() {
        let fixture = Fixture::new("target");
        let mut notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            if case["resetRuntime"] == true {
                notion = Notion::default();
            }
            fixture.state(&case["state"]);
            let before = fixture.calls().len();
            let result = notion.command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &case["command"],
            );
            if let Some(error) = case["error"].as_str() {
                assert_eq!(result.unwrap_err(), error);
            } else {
                assert_eq!(
                    result.unwrap()["notion"],
                    case["reply"],
                    "{}",
                    case["command"]
                );
            }
            if case["resetRuntime"] == true {
                assert_eq!(fixture.calls().len(), before);
            }
        }
        let state = fixture.feed.shared.state.lock().unwrap();
        let collection = load_collection(
            state.db().unwrap(),
            fixture.sample["collection"]["id"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(collection["notion"], json!({}));
        assert_eq!(collection["revision"], 4);
    }

    #[test]
    fn notion_creation_never_resends_a_confirmed_or_unknown_native_intent() {
        let fixture = Fixture::new("create");
        let mut notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            if case["resetRuntime"] == true {
                notion = Notion::default();
            }
            fixture.state(&case["state"]);
            let before = fixture.calls().len();
            let result = notion.command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &case["command"],
            );
            if let Some(error) = case["error"].as_str() {
                let actual = result.unwrap_err();
                if error.starts_with('[') {
                    assert!(!actual.is_empty());
                } else {
                    assert_eq!(actual, error);
                }
            } else {
                assert_eq!(
                    result.unwrap()["notion"],
                    case["reply"],
                    "{}",
                    case["command"]
                );
            }
            if case["resetRuntime"] == true {
                assert_eq!(fixture.calls().len(), before);
            }
        }
        let calls = fixture.calls();
        let writes: Vec<_> = calls
            .iter()
            .filter(|call| {
                call["method"] == "mcpServer/tool/call"
                    && call["params"]["tool"] == "notion-create-pages"
            })
            .map(|call| &call["params"]["arguments"])
            .collect();
        let expected: Vec<_> = fixture.sample["calls"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|call| {
                call["method"] == "mcpServer/tool/call"
                    && call["params"]["tool"] == "notion-create-pages"
            })
            .map(|call| &call["params"]["arguments"])
            .collect();
        assert_eq!(writes, expected);
        let state = fixture.feed.shared.state.lock().unwrap();
        let collection = load_collection(
            state.db().unwrap(),
            fixture.sample["collection"]["id"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(collection["notion"], json!({}));
        assert_eq!(collection["revision"], 2);
    }

    #[test]
    fn notion_business_run_proves_the_native_workspace_before_enabling_writes() {
        let fixture = Fixture::new("run");
        let notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            fixture.state(&case["state"]);
            assert_eq!(
                notion
                    .command(
                        &fixture.feed.shared,
                        &fixture.session,
                        &fixture.workspace,
                        &case["command"]
                    )
                    .unwrap()["notion"],
                case["reply"]
            );
        }
        for check in fixture.sample["checks"].as_array().unwrap() {
            if let Some(before) = check.get("before") {
                fixture.state(&before["state"]);
                assert_eq!(
                    notion
                        .command(
                            &fixture.feed.shared,
                            &fixture.session,
                            &fixture.workspace,
                            &before["command"]
                        )
                        .unwrap()["notion"],
                    before["reply"]
                );
            }
            fixture.state(&check["state"]);
            let start = fixture.calls().len();
            let result =
                notion.verify_target(&fixture.session, &check["collection"], "business-thread");
            if let Some(error) = check["error"].as_str() {
                assert_eq!(result.unwrap_err(), error);
            } else {
                result.unwrap();
                assert_eq!(
                    notion.config(&check["collection"])
                        [server(check["collection"]["id"].as_str().unwrap())],
                    check["config"]
                );
                assert_eq!(
                    notion.target_input(&check["collection"]).unwrap(),
                    check["input"]
                );
            }
            assert_eq!(
                &fixture.calls()[start..],
                check["calls"].as_array().unwrap()
            );
        }
    }

    #[test]
    fn notion_live_reconciliation_blocks_new_configuration_and_allows_saved_replay() {
        let fixture = Fixture::new("target");
        let notion = Notion::default();
        let id = fixture.sample["collection"]["id"].as_str().unwrap();
        fixture.state(&json!({"authorized":false}));
        notion
            .command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &json!({"type":"connect_feed_notion","collectionId":id}),
            )
            .unwrap();
        fixture.state(&json!({"authorized":true}));
        let run_id: String = {
            let state = fixture.feed.shared.state.lock().unwrap();
            let run_id = state
                .db()
                .unwrap()
                .query_row(
                    "SELECT id FROM feed_runs WHERE collection_id=? LIMIT 1",
                    [id],
                    |row| row.get(0),
                )
                .unwrap();
            state.db().unwrap().execute("UPDATE feed_runs SET body=json_set(body,'$.status','needs_reconciliation') WHERE id=?", [&run_id]).unwrap();
            run_id
        };
        let runtime = fixture.feed.shared.runtime(id).unwrap();
        let live = runtime.listen(&run_id, false).unwrap();
        let before = fixture.calls().len();
        for command in [
            json!({"type":"connect_feed_notion","collectionId":id}),
            json!({"type":"create_feed_notion_page","collectionId":id,"workspaceId":"workspace-a","parentPageId":"https://www.notion.so/11111111111111111111111111111111","title":"new","expectedRevision":2,"requestId":"busy-create"}),
        ] {
            assert_eq!(
                notion
                    .command(
                        &fixture.feed.shared,
                        &fixture.session,
                        &fixture.workspace,
                        &command
                    )
                    .unwrap_err(),
                "请等待本次信息流执行结束后配置 Notion。"
            );
        }
        assert_eq!(fixture.calls().len(), before);
        assert_eq!(
            notion
                .command(
                    &fixture.feed.shared,
                    &fixture.session,
                    &fixture.workspace,
                    &json!({"type":"read_feed_notion","collectionId":id})
                )
                .unwrap()["notion"]["connected"],
            true
        );
        drop(live);
        let command = &fixture.sample["cases"][2]["command"];
        let saved = notion
            .command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                command,
            )
            .unwrap();
        let _live = runtime.listen(&run_id, false).unwrap();
        let before = fixture.calls().len();
        let replay = notion
            .command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                command,
            )
            .unwrap();
        assert_eq!(replay["notion"]["target"], saved["notion"]["target"]);
        assert_eq!(replay["notion"]["connected"], false);
        assert_eq!(fixture.calls().len(), before);
    }

    #[test]
    fn notion_parameters_preserve_javascript_trimming_character_limits_and_strict_fields() {
        let fixture = Fixture::new("parameters");
        let notion = Notion::default();
        for case in fixture.sample["cases"].as_array().unwrap() {
            fixture.state(&case["state"]);
            let start = fixture.calls().len();
            let result = notion.command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &case["command"],
            );
            if case["error"].is_string() {
                assert!(result.is_err(), "{}", case["command"]);
                assert_eq!(fixture.calls().len(), start);
            } else {
                assert_eq!(result.unwrap()["notion"], case["reply"]);
            }
        }
        let calls = fixture.calls();
        let tools: Vec<_> = calls
            .iter()
            .filter(|call| call["method"] == "mcpServer/tool/call")
            .map(|call| &call["params"]["arguments"])
            .collect();
        let expected: Vec<_> = fixture.sample["calls"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|call| call["method"] == "mcpServer/tool/call")
            .map(|call| &call["params"]["arguments"])
            .collect();
        assert_eq!(tools, expected);
    }

    #[test]
    fn notion_local_preflight_resolves_unconfigured_reads_and_receipts_without_a_session() {
        let fixture = Fixture::new("target");
        let notion = Notion::default();
        let read =
            json!({"type":"read_feed_notion","collectionId":fixture.sample["collection"]["id"]});
        let before = fixture.calls().len();
        assert_eq!(
            Notion::preflight(&fixture.feed.shared, &read).unwrap(),
            Some(json!({"notion":{"connected":false}}))
        );
        assert_eq!(fixture.calls().len(), before);
        fixture.state(&json!({"authorized":false}));
        notion
            .command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &fixture.sample["cases"][0]["command"],
            )
            .unwrap();
        fixture.state(&json!({"authorized":true}));
        let target = &fixture.sample["cases"][2]["command"];
        notion
            .command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                target,
            )
            .unwrap();
        notion.disconnected();
        let before = fixture.calls().len();
        assert_eq!(
            Notion::preflight(&fixture.feed.shared, target)
                .unwrap()
                .unwrap()["notion"],
            fixture.sample["cases"][3]["reply"]
        );
        assert!(
            Notion::preflight(&fixture.feed.shared, &fixture.sample["cases"][4]["command"])
                .is_err()
        );
        assert_eq!(fixture.calls().len(), before);
        let create = json!({"type":"create_feed_notion_page","collectionId":fixture.sample["collection"]["id"],"workspaceId":"workspace-a","parentPageId":"parent","title":"new","expectedRevision":3,"requestId":"intent-before-native"});
        assert!(Notion::preflight(&fixture.feed.shared, &create)
            .unwrap()
            .is_none());
        let mut changed = create;
        changed["title"] = json!("changed");
        assert_eq!(
            Notion::preflight(&fixture.feed.shared, &changed).unwrap_err(),
            "请求标识与已保存参数冲突。"
        );
        assert_eq!(fixture.calls().len(), before);
    }

    #[test]
    fn notion_parent_read_releases_the_store_and_cannot_create_after_an_edit() {
        let fixture = Fixture::new("create");
        let notion = Notion::default();
        fixture.state(&json!({"authorized":false}));
        notion
            .command(
                &fixture.feed.shared,
                &fixture.session,
                &fixture.workspace,
                &fixture.sample["cases"][0]["command"],
            )
            .unwrap();
        fixture.state(&json!({"authorized":true,"holdFetch":true}));
        let entered = fixture.root.join("workspace/fetch-entered");
        let release = fixture.root.join("workspace/release-fetch");
        std::thread::scope(|scope| {
            let create = scope.spawn(|| {
                notion.command(
                    &fixture.feed.shared,
                    &fixture.session,
                    &fixture.workspace,
                    &fixture.sample["cases"][1]["command"],
                )
            });
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while !entered.is_file() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let edit = match fixture.feed.shared.state.try_lock() {
                Ok(state) => state.store().unwrap().transaction(|tx| mixcat_engine::feed_collections::command(tx, &fixture.root, &json!({"type":"edit_feed_collection","collectionId":fixture.sample["collection"]["id"],"expectedRevision":2,"requestId":"edit-during-fetch","changes":{"name":"Updated during fetch"}}), &crate::workflow::now())),
                Err(_) => Err("Notion 在等待原生 RPC 时占用了存储锁。".into()),
            };
            fs::write(release, "").unwrap();
            let result = create.join().unwrap();
            assert!(entered.is_file());
            edit.unwrap();
            assert_eq!(result.unwrap_err(), "采集任务版本冲突。");
        });
        assert!(!fixture
            .calls()
            .iter()
            .any(|call| call["method"] == "mcpServer/tool/call"
                && call["params"]["tool"] == "notion-create-pages"));
    }
}
