use crate::feed_store::{canonical, uuid};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension, ToSql,
};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub fn command(db: &Connection, cmd: &Value) -> Result<Value, String> {
    match cmd["type"].as_str() {
        Some("search_feed_entries") => {
            object(cmd, &["type", "query"])?;
            Ok(json!({"entries":query(db, &cmd["query"])?}))
        }
        Some("update_feed_entry") => {
            object(cmd, &["type", "mutation"])?;
            let receipt = mutate(db, &cmd["mutation"])?;
            if cmd["mutation"]["operation"] == "delete" {
                return Ok(json!({"receipt":receipt}));
            }
            let entry = crate::feed_reads::entry(
                db,
                receipt["entryId"].as_str().ok_or("条目回执无效。")?,
                None,
            )?;
            Ok(json!({"receipt":receipt,"entry":entry}))
        }
        _ => Err("信息流条目命令尚未接入。".into()),
    }
}

fn positive(value: &Value) -> Result<u64, String> {
    value
        .as_f64()
        .filter(|number| number.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(number))
        .map(|number| number as u64)
        .ok_or_else(|| "条目版本无效。".into())
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn bump(db: &Connection) -> Result<(), String> {
    db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn mutate(db: &Connection, mutation: &Value) -> Result<Value, String> {
    let operation = mutation["operation"].as_str().ok_or("条目操作无效。")?;
    if operation == "createText" {
        object(mutation, &["operation", "input", "requestId"])?;
        return save_text(db, identifier(&mutation["requestId"])?, &mutation["input"]);
    }
    if operation == "saveAnswer" {
        object(
            mutation,
            &[
                "operation",
                "collectionId",
                "conversationEntryId",
                "title",
                "requestId",
            ],
        )?;
        let request_id = identifier(&mutation["requestId"])?;
        let collection_id = identifier(&mutation["collectionId"])?;
        let history_id = identifier(&mutation["conversationEntryId"])?;
        text(&mutation["title"], 512)?;
        return request(db, request_id, mutation, &json!({"kind":"user"}), || {
            let answer = db.query_row("SELECT h.body FROM feed_history h JOIN feed_collections c ON c.id=h.collection_id WHERE h.id=? AND h.collection_id=? AND json_extract(c.body,'$.deletedAt') IS NULL", params![history_id,collection_id], |row| row.get::<_,String>(0))
                .optional().map_err(|error| error.to_string())?.map(|body| serde_json::from_str::<Value>(&body).map_err(|error| error.to_string())).transpose()?;
            let answer = answer
                .filter(|answer| {
                    answer["source"] == "assistant"
                        && answer["rawItem"]["type"] == "agentMessage"
                        && answer["completed"] == true
                        && answer["text"]
                            .as_str()
                            .is_some_and(|text| !text.trim_matches(whitespace).is_empty())
                })
                .ok_or("只能保存本采集任务已完成的文字回答。")?;
            let mut receipt = save_text(
                db,
                &format!("answer-{}", uuid()?),
                &json!({"title":mutation["title"],"body":answer["text"],"coverage":"full"}),
            )?;
            let id = receipt["entryId"].as_str().ok_or("条目回执无效。")?;
            let body = db
                .query_row("SELECT body FROM feed_entries WHERE id=?", [id], |row| {
                    row.get::<_, String>(0)
                })
                .map_err(|error| error.to_string())?;
            let mut entry: Value =
                serde_json::from_str(&body).map_err(|error| error.to_string())?;
            entry["answerOrigin"] = json!({"collectionId":answer["collectionId"],"runId":answer["runId"],"threadId":answer["threadId"],"turnId":answer["turnId"],"conversationEntryId":answer["id"]});
            db.execute(
                "UPDATE feed_entries SET body=? WHERE id=?",
                params![entry.to_string(), id],
            )
            .map_err(|error| error.to_string())?;
            db.execute("UPDATE feed_discoveries SET collection_id=? WHERE entry_id=? AND json_extract(actor,'$.kind')='user'", params![answer["collectionId"].as_str(),id]).map_err(|error| error.to_string())?;
            receipt["requestId"] = json!(request_id);
            Ok(receipt)
        });
    }
    let field = match operation {
        "saveNote" => Some("note"),
        "setRead" => Some("read"),
        "setStarred" => Some("starred"),
        "delete" => None,
        _ => return Err("条目操作尚未接入。".into()),
    };
    let mut allowed = vec!["operation", "id", "expectedRevision", "requestId"];
    if let Some(field) = field {
        allowed.push(field);
    }
    object(mutation, &allowed)?;
    let id = identifier(&mutation["id"])?;
    let request_id = identifier(&mutation["requestId"])?;
    let revision = positive(&mutation["expectedRevision"])?;
    match operation {
        "saveNote" => {
            text(&mutation["note"], 131072)?;
        }
        "setRead" | "setStarred" => {
            if !mutation[field.unwrap()].is_boolean() {
                return Err("条目状态必须是布尔值。".into());
            }
        }
        _ => {}
    }
    let mut input = mutation.clone();
    input["expectedRevision"] = json!(revision);
    request(db, request_id, &input, &json!({"kind":"user"}), || {
        let mut entry = crate::feed_reads::entry(db, id, None)?;
        let fields = entry.as_object_mut().ok_or("信息条目内容无效。")?;
        fields.remove("discoveries");
        fields.remove("references");
        if entry["revision"].as_u64() != Some(revision) {
            return Err("条目版本冲突，请重新读取。".into());
        }
        if operation == "delete" {
            delete_entries(db, &[id.to_owned()])?;
        } else {
            let at = now();
            match operation {
                "saveNote" => entry["note"] = mutation["note"].clone(),
                "setStarred" => entry["starred"] = mutation["starred"].clone(),
                "setRead" => {
                    entry["readAt"] = if mutation["read"] == true {
                        json!(at)
                    } else {
                        Value::Null
                    }
                }
                _ => unreachable!(),
            }
            entry["revision"] = json!(revision + 1);
            entry["updatedAt"] = json!(at);
            db.execute(
                "UPDATE feed_entries SET body=? WHERE id=?",
                params![entry.to_string(), id],
            )
            .map_err(|error| error.to_string())?;
        }
        bump(db)?;
        Ok(
            json!({"accepted":true,"requestId":request_id,"entryId":id,"outcome":"duplicate","revision":revision + 1}),
        )
    })
}

pub(crate) fn whitespace(value: char) -> bool {
    matches!(
        value,
        '\t' | '\n' | '\u{000b}' | '\u{000c}' | '\r' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

pub(crate) fn datetime(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[17] > b'5'
    {
        return false;
    }
    let suffix = if bytes.last() == Some(&b'Z') {
        bytes.len() - 1
    } else {
        let offset = bytes.len() - 6;
        if !matches!(bytes[offset], b'+' | b'-') || bytes[offset + 3] != b':' {
            return false;
        }
        offset
    };
    if suffix != 19
        && !(bytes[19] == b'.' && suffix > 20 && bytes[20..suffix].iter().all(u8::is_ascii_digit))
    {
        return false;
    }
    chrono::DateTime::parse_from_rfc3339(value).is_ok()
}

fn normalize_url(value: &str) -> Result<String, String> {
    let invalid = || "来源链接只允许不含账号的 HTTP/HTTPS URL。".to_owned();
    let url = url::Url::parse(value).map_err(|_| invalid())?;
    let separator = value.find("://").ok_or_else(invalid)?;
    if !value[..separator].eq_ignore_ascii_case("http")
        && !value[..separator].eq_ignore_ascii_case("https")
    {
        return Err(invalid());
    }
    let rest = &value[separator + 3..];
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if value.chars().any(|character| {
        whitespace(character)
            || character == '\\'
            || character <= '\u{001f}'
            || character == '\u{007f}'
    }) || rest[..end].contains('@')
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid());
    }
    let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let path = rest[end..].split('#').next().unwrap_or("");
    Ok(format!("{}://{host}{path}", url.scheme()))
}

fn validate_input(input: &Value) -> Result<(), String> {
    let fields = object(
        input,
        &[
            "title",
            "body",
            "aiSummary",
            "sourceUrl",
            "publishedAt",
            "coverage",
            "referenceEntryIds",
        ],
    )?;
    if text(&input["title"], 512)?
        .trim_matches(whitespace)
        .is_empty()
    {
        return Err("标题不能为空。".into());
    }
    let body = input["body"].as_str().ok_or("正文必须是文本。")?;
    if body.len() > 256 * 1024 || body.trim_matches(whitespace).is_empty() {
        return Err("正文不能为空，且不能超过 256 KiB。".into());
    }
    if !input["coverage"]
        .as_str()
        .is_some_and(|coverage| ["full", "partial", "excerpt"].contains(&coverage))
    {
        return Err("成果覆盖范围无效。".into());
    }
    if let Some(summary) = fields.get("aiSummary") {
        text(summary, 131072)?;
    }
    if let Some(source) = fields.get("sourceUrl") {
        normalize_url(source.as_str().ok_or("来源链接必须是文本。")?)?;
    }
    if let Some(at) = fields.get("publishedAt") {
        if !at.as_str().is_some_and(datetime) {
            return Err("发布时间必须是有效的带时区 ISO 日期。".into());
        }
    }
    if let Some(references) = fields.get("referenceEntryIds") {
        let ids = references
            .as_array()
            .filter(|ids| ids.len() <= 50)
            .ok_or("成果最多引用 50 个有效条目编号。")?;
        let mut unique = std::collections::HashSet::new();
        for id in ids {
            if !unique.insert(identifier(id)?) {
                return Err("引用不能重复。".into());
            }
        }
    }
    Ok(())
}

fn save_text(db: &Connection, request_id: &str, input: &Value) -> Result<Value, String> {
    validate_input(input)?;
    request(
        db,
        request_id,
        &json!({"operation":"createText","input":input,"requestId":request_id}),
        &json!({"kind":"user"}),
        || {
            for reference in input["referenceEntryIds"].as_array().into_iter().flatten() {
                crate::feed_reads::entry(db, reference.as_str().unwrap(), None)?;
            }
            let id = uuid()?;
            let at = now();
            let source = input
                .get("sourceUrl")
                .map(|source| normalize_url(source.as_str().unwrap()))
                .transpose()?;
            let entry = json!({"id":id,"title":input["title"],"body":input["body"],"aiSummary":input.get("aiSummary").unwrap_or(&Value::Null),"sourceUrl":source,
            "publishedAt":input.get("publishedAt").unwrap_or(&Value::Null),"coverage":input["coverage"],"referenceEntryIds":input.get("referenceEntryIds").cloned().unwrap_or(json!([])),
            "firstCollectedAt":at,"updatedAt":at,"readAt":null,"starred":false,"note":"","revision":1});
            db.execute(
                "INSERT INTO feed_entries VALUES(?,?,?)",
                params![id, Option::<String>::None, entry.to_string()],
            )
            .map_err(|error| error.to_string())?;
            db.execute("INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES(?,?,?,?)", params![id, Option::<String>::None, json!({"kind":"user"}).to_string(),at]).map_err(|error| error.to_string())?;
            bump(db)?;
            Ok(
                json!({"accepted":true,"requestId":request_id,"entryId":id,"outcome":"new","revision":1}),
            )
        },
    )
}

fn object<'a>(value: &'a Value, allowed: &[&str]) -> Result<&'a Map<String, Value>, String> {
    let object = value.as_object().ok_or("信息流参数必须是对象。")?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("信息流参数包含不支持的字段。".into());
    }
    Ok(object)
}

fn text(value: &Value, max: usize) -> Result<&str, String> {
    value
        .as_str()
        .filter(|text| text.chars().count() <= max)
        .ok_or_else(|| "文字参数格式无效或超过长度限制。".into())
}

fn identifier(value: &Value) -> Result<&str, String> {
    text(value, 128).and_then(|id| {
        if !id.is_empty()
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            Ok(id)
        } else {
            Err("标识格式不正确。".into())
        }
    })
}

fn query(db: &Connection, query: &Value) -> Result<Value, String> {
    let fields = object(query, &["text", "view", "collectionId", "cursor", "limit"])?;
    let term = fields
        .get("text")
        .map(|value| text(value, 131072))
        .transpose()?
        .unwrap_or("");
    let view = fields
        .get("view")
        .map(|value| text(value, 20))
        .transpose()?
        .unwrap_or("all");
    if !["all", "unread", "saved"].contains(&view) {
        return Err("信息流视图无效。".into());
    }
    let collection = fields.get("collectionId").map(identifier).transpose()?;
    let encoded = fields
        .get("cursor")
        .map(|value| text(value, 524288))
        .transpose()?;
    let limit = fields
        .get("limit")
        .map(|value| {
            value
                .as_f64()
                .filter(|number| number.fract() == 0.0 && (1.0..=200.0).contains(number))
                .map(|number| number as usize)
                .ok_or("分页大小必须为 1 至 200 的整数。")
        })
        .transpose()?
        .unwrap_or(50);
    let scope = canonical(&json!({"text":term, "view":view, "collectionId":collection}));
    let mut filters = vec!["json_extract(body,'$.deletedAt') IS NULL"];
    let mut parameters = Vec::<SqlValue>::new();
    if view == "unread" {
        filters.push("json_extract(body,'$.readAt') IS NULL");
    }
    if view == "saved" {
        filters.push("json_extract(body,'$.starred')=1");
    }
    if collection == Some("manual") {
        filters.push("id IN (SELECT entry_id FROM feed_discoveries WHERE json_extract(actor,'$.kind')='user')");
    } else if let Some(collection) = collection {
        filters.push("id IN (SELECT entry_id FROM feed_discoveries WHERE collection_id=?)");
        parameters.push(collection.to_owned().into());
    }
    if !term.is_empty() {
        filters.push("instr(lower(json_extract(body,'$.title') || char(10) || json_extract(body,'$.body') || char(10) || coalesce(json_extract(body,'$.aiSummary'),'') || char(10) || json_extract(body,'$.note')),lower(?))>0");
        parameters.push(term.to_owned().into());
    }
    if let Some(encoded) = encoded.filter(|encoded| !encoded.is_empty()) {
        let encoded = encoded
            .trim_end_matches('=')
            .replace('+', "-")
            .replace('/', "_");
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| "信息流游标无效。")?;
        let cursor: Value = serde_json::from_slice(&bytes).map_err(|_| "信息流游标无效。")?;
        if !cursor
            .as_array()
            .is_some_and(|array| array.len() == 3 && array.iter().all(Value::is_string))
            || cursor[0] != scope
        {
            return Err("信息流游标与查询不匹配。".into());
        }
        filters.push("(json_extract(body,'$.firstCollectedAt')<? OR (json_extract(body,'$.firstCollectedAt')=? AND id<?))");
        parameters.extend([
            cursor[1].as_str().unwrap().to_owned().into(),
            cursor[1].as_str().unwrap().to_owned().into(),
            cursor[2].as_str().unwrap().to_owned().into(),
        ]);
    }
    parameters.push(((limit + 1) as i64).into());
    let sql = format!("SELECT body FROM feed_entries WHERE {} ORDER BY json_extract(body,'$.firstCollectedAt') DESC,id DESC LIMIT ?", filters.join(" AND "));
    let mut statement = db.prepare(&sql).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params_from_iter(parameters), |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let mut items = Vec::new();
    for body in rows.iter().take(limit) {
        let mut entry: Value = serde_json::from_str(body).map_err(|error| error.to_string())?;
        let excerpt = String::from_utf16_lossy(
            &entry["body"]
                .as_str()
                .ok_or("条目正文无效。")?
                .encode_utf16()
                .take(240)
                .collect::<Vec<_>>(),
        );
        let fields = entry.as_object_mut().ok_or("信息条目内容无效。")?;
        for key in ["body", "note", "deletedAt"] {
            fields.remove(key);
        }
        entry["excerpt"] = json!(excerpt);
        items.push(entry);
    }
    let next = if rows.len() > limit {
        let last = items.last().unwrap();
        Some(
            URL_SAFE_NO_PAD
                .encode(json!([scope, last["firstCollectedAt"], last["id"]]).to_string()),
        )
    } else {
        None
    };
    let revision: i64 = db
        .query_row("SELECT revision FROM feed_meta WHERE id=1", [], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())?;
    Ok(json!({"items":items,"nextCursor":next,"revision":revision}))
}

/// Runs inside the caller's feed transaction, preserving the TypeScript request identity.
pub fn request(
    db: &Connection,
    request_id: &str,
    input: &Value,
    actor: &Value,
    operation: impl FnOnce() -> Result<Value, String>,
) -> Result<Value, String> {
    let key = if actor["kind"] == "user" {
        json!(["user", request_id])
    } else {
        json!([actor["collectionId"], actor["runId"], request_id])
    }
    .to_string();
    let mut identity = actor.clone();
    if identity["kind"] == "agent" {
        identity
            .as_object_mut()
            .ok_or("调用归属无效。")?
            .remove("callId");
    }
    let fingerprint = canonical(&json!({"input":input,"actor":identity}));
    if let Some(response) = read_receipt(db, &key, &fingerprint)? {
        return Ok(response);
    }
    let response = operation()?;
    db.execute(
        "INSERT INTO feed_receipts VALUES(?,?,?)",
        params![key, fingerprint, response.to_string()],
    )
    .map_err(|error| error.to_string())?;
    Ok(response)
}

fn read_receipt(db: &Connection, key: &str, fingerprint: &str) -> Result<Option<Value>, String> {
    let previous = db
        .query_row(
            "SELECT input,response FROM feed_receipts WHERE key=?",
            [key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((stored, response)) = previous else {
        return Ok(None);
    };
    if stored != fingerprint {
        let saved: Value = serde_json::from_str(&stored).map_err(|error| error.to_string())?;
        if saved["fingerprint"] != format!("{:x}", Sha256::digest(fingerprint.as_bytes())) {
            return Err("请求标识与已保存参数冲突。".into());
        }
    }
    let response: Value = serde_json::from_str(&response).map_err(|error| error.to_string())?;
    if response["removed"] == true {
        return Err("请求对应的内容已经永久删除。".into());
    }
    Ok(Some(response))
}

pub fn check_user_request(
    db: &Connection,
    request_id: &str,
    input: &Value,
) -> Result<Option<Value>, String> {
    read_receipt(
        db,
        &json!(["user", request_id]).to_string(),
        &canonical(&json!({"input":input,"actor":{"kind":"user"}})),
    )
}

pub fn complete_user_request(
    db: &Connection,
    request_id: &str,
    input: &Value,
    response: &Value,
) -> Result<Value, String> {
    request(db, request_id, input, &json!({"kind":"user"}), || {
        Err("操作意图尚未保存。".into())
    })?;
    db.execute(
        "UPDATE feed_receipts SET response=? WHERE key=?",
        params![
            response.to_string(),
            json!(["user", request_id]).to_string()
        ],
    )
    .map_err(|error| error.to_string())?;
    Ok(response.clone())
}

pub fn delete_entries(db: &Connection, ids: &[String]) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let values = json!(ids).to_string();
    let mut statement = db.prepare("SELECT body FROM feed_entries WHERE json_extract(body,'$.deletedAt') IS NULL AND id NOT IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM json_each(body,'$.referenceEntryIds') WHERE value IN (SELECT value FROM json_each(?)))").map_err(|error| error.to_string())?;
    let referents = statement
        .query_map(params![values, values], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let at = now();
    for referent in referents {
        let mut entry: Value =
            serde_json::from_str(&referent).map_err(|error| error.to_string())?;
        entry["referenceEntryIds"]
            .as_array_mut()
            .ok_or("条目引用内容无效。")?
            .retain(|id| !ids.iter().any(|removed| id.as_str() == Some(removed)));
        entry["updatedAt"] = json!(at);
        entry["revision"] = json!(positive(&entry["revision"])? + 1);
        db.execute(
            "UPDATE feed_entries SET body=? WHERE id=?",
            params![entry.to_string(), entry["id"].as_str()],
        )
        .map_err(|error| error.to_string())?;
    }
    retire_receipts(
        db,
        "json_extract(response,'$.entryId') IN (SELECT value FROM json_each(?))",
        &[&values],
    )?;
    db.execute(
        "DELETE FROM feed_discoveries WHERE entry_id IN (SELECT value FROM json_each(?))",
        [&values],
    )
    .map_err(|error| error.to_string())?;
    db.execute(
        "DELETE FROM feed_entries WHERE id IN (SELECT value FROM json_each(?))",
        [&values],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn retire_receipts(
    db: &Connection,
    where_sql: &str,
    parameters: &[&dyn ToSql],
) -> Result<(), String> {
    let mut statement = db
        .prepare(&format!(
            "SELECT key,input,response FROM feed_receipts WHERE {where_sql}"
        ))
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(parameters, |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    for (key, input, response) in rows {
        let stored: Value = serde_json::from_str(&input).map_err(|error| error.to_string())?;
        let response: Value = serde_json::from_str(&response).map_err(|error| error.to_string())?;
        let fingerprint = stored
            .get("fingerprint")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| json!(format!("{:x}", Sha256::digest(input.as_bytes()))));
        let mut retired_input = json!({"fingerprint":fingerprint,"actor":{}});
        if let Some(run_id) = stored["actor"].get("runId") {
            retired_input["actor"]["runId"] = run_id.clone();
        }
        let mut retired_response = json!({"removed":true});
        if let Some(outcome) = response.get("outcome") {
            retired_response["outcome"] = outcome.clone();
        }
        db.execute(
            "UPDATE feed_receipts SET input=?,response=? WHERE key=?",
            params![retired_input.to_string(), retired_response.to_string(), key],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "feed_entries/tests.rs"]
pub(crate) mod tests;
