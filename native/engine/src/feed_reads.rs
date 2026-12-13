use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, ToSql};
use serde_json::{json, Value};
use std::collections::HashSet;

pub fn snapshot(db: &Connection) -> Result<Value, String> {
    let collections=read_bodies(db,"SELECT body FROM feed_collections WHERE json_extract(body,'$.deletedAt') IS NULL ORDER BY rowid",&[])?
        .into_iter().map(|c|json!({"id":c["id"],"name":c["name"]})).collect::<Vec<_>>();
    let runs=read_bodies(db,"SELECT r.body FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE json_extract(c.body,'$.deletedAt') IS NULL ORDER BY r.seq",&[])?
        .into_iter().map(|r|with_counts(db,r)).collect::<Result<Vec<_>,_>>()?;
    let mut succeeded = HashSet::new();
    let mut attention = Vec::new();
    for run in runs.into_iter().rev() {
        let collection = run["collectionId"].as_str().unwrap_or_default().to_owned();
        match run["status"].as_str().unwrap_or_default() {
            "completed"
                if ["success", "zero"].contains(&run["outcome"].as_str().unwrap_or_default()) =>
            {
                succeeded.insert(collection);
            }
            "steered" if run["dispatchState"] == "unknown" => attention.push(run),
            "needs_reconciliation" | "waiting_account" => attention.push(run),
            "failed" if !succeeded.contains(&collection) => attention.push(run),
            _ => {}
        }
    }
    attention.reverse();
    let (generation, revision) = db
        .query_row(
            "SELECT generation,revision FROM feed_meta WHERE id=1",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let unread=db.query_row("SELECT count(*) FROM feed_entries WHERE json_extract(body,'$.deletedAt') IS NULL AND json_extract(body,'$.readAt') IS NULL",[],|r|r.get::<_,i64>(0)).map_err(|e|e.to_string())?;
    Ok(
        json!({"generation":generation,"revision":revision,"unreadCount":unread,"collections":collections,"runsNeedingAttention":attention,"storageError":null}),
    )
}

fn read_bodies(
    db: &Connection,
    sql: &str,
    parameters: &[&dyn ToSql],
) -> Result<Vec<Value>, String> {
    let mut statement = db.prepare(sql).map_err(|e| e.to_string())?;
    let rows = statement
        .query_map(parameters, |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.map(|r| serde_json::from_str(&r.map_err(|e| e.to_string())?).map_err(|e| e.to_string()))
        .collect()
}

pub(crate) fn with_counts(db: &Connection, mut run: Value) -> Result<Value, String> {
    let id = run["id"].as_str().ok_or("采集运行编号无效。")?.to_owned();
    let mut counts = json!({"new":0,"duplicate":0,"suppressed":0,"failed":0});
    let mut statement=db.prepare("SELECT json_extract(response,'$.outcome'),count(*) FROM feed_receipts WHERE json_extract(input,'$.actor.runId')=? GROUP BY 1").map_err(|e|e.to_string())?;
    let rows = statement
        .query_map([&id], |row| {
            Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (kind, count) = row.map_err(|e| e.to_string())?;
        let kind = if kind.as_deref() == Some("suppressed_deleted") {
            Some("suppressed")
        } else {
            kind.as_deref()
        };
        if let Some(kind) = kind.filter(|k| ["new", "duplicate", "suppressed"].contains(k)) {
            counts[kind] = json!(count);
        }
    }
    let failed = db
        .query_row(
            "SELECT count(*) FROM feed_source_failures WHERE run_id=?",
            [id],
            |r| r.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())?;
    counts["failed"] = json!(failed);
    let new = counts["new"].as_i64().unwrap();
    let accepted =
        new + counts["duplicate"].as_i64().unwrap() + counts["suppressed"].as_i64().unwrap();
    if run["sourcePreferencesSnapshot"].is_null() {
        run["sourcePreferencesSnapshot"] = Value::Null;
    }
    if run["status"] == "completed" {
        run["outcome"] = json!(if failed > 0 {
            if accepted > 0 {
                "partial"
            } else {
                "failed"
            }
        } else if new > 0 {
            "success"
        } else {
            "zero"
        });
    } else if run["status"] == "failed" {
        run["outcome"] = json!("failed");
    }
    run["counts"] = counts;
    Ok(run)
}

pub fn command(db: &Connection, cmd: &Value) -> Result<Value, String> {
    let fields = cmd.as_object().ok_or("信息流命令必须是对象。")?;
    let kind = cmd["type"].as_str().ok_or("缺少信息流命令类型。")?;
    let mut reply = json!({"snapshot":snapshot(db)?});
    match kind {
        "feed_snapshot" => {
            if fields.len() != 1 {
                return Err("信息流快照命令包含不支持的字段。".into());
            }
        }
        "get_feed_entry" => {
            if fields
                .keys()
                .any(|key| !["type", "entryId", "discoveryCursor"].contains(&key.as_str()))
            {
                return Err("条目读取命令包含不支持的字段。".into());
            }
            let id = identifier(&cmd["entryId"])?;
            let cursor = fields
                .get("discoveryCursor")
                .map(|v| string(v, 1024))
                .transpose()?;
            reply["entry"] = entry(db, id, cursor)?;
        }
        "get_feed_collection" => {
            if fields
                .keys()
                .any(|key| !["type", "collectionId"].contains(&key.as_str()))
            {
                return Err("采集读取命令包含不支持的字段。".into());
            }
            reply["collection"] = detail(db, identifier(&cmd["collectionId"])?)?;
        }
        "list_feed_collections" => {
            if fields
                .keys()
                .any(|key| !["type", "cursor", "limit"].contains(&key.as_str()))
            {
                return Err("采集分页命令包含不支持的字段。".into());
            }
            let encoded = fields
                .get("cursor")
                .map(|value| string(value, 4096))
                .transpose()?;
            let limit = page_limit(fields.get("limit"))?;
            reply["collectionPage"] = collection_page(db, encoded, limit)?;
        }
        "list_feed_runs" | "read_feed_history" | "list_feed_results" | "list_feed_failures" => {
            if fields.keys().any(|key| {
                !["type", "collectionId", "runId", "cursor", "limit"].contains(&key.as_str())
            }) {
                return Err("分页命令包含不支持的字段。".into());
            }
            let collection = identifier(&cmd["collectionId"])?;
            let run = fields.get("runId").map(identifier).transpose()?;
            let cursor = fields.get("cursor").map(|v| string(v, 4096)).transpose()?;
            let limit = fields
                .get("limit")
                .map(|v| {
                    v.as_f64()
                        .filter(|n| n.fract() == 0.0 && (1.0..=200.0).contains(n))
                        .map(|v| v as usize)
                        .ok_or("分页大小必须为 1 至 200 的整数。")
                })
                .transpose()?
                .unwrap_or(50);
            let kind = match kind {
                "list_feed_runs" => "runs",
                "read_feed_history" => "history",
                "list_feed_results" => "results",
                _ => "failures",
            };
            reply[kind] = page(db, kind, collection, run, cursor, limit)?;
        }
        _ => return Err("信息流读取命令尚未接入。".into()),
    }
    Ok(reply)
}

fn page_limit(value: Option<&Value>) -> Result<usize, String> {
    value
        .map(|value| {
            value
                .as_f64()
                .filter(|number| number.fract() == 0.0 && (1.0..=200.0).contains(number))
                .map(|number| number as usize)
                .ok_or_else(|| "分页大小必须为 1 至 200 的整数。".to_owned())
        })
        .transpose()
        .map(|value| value.unwrap_or(50))
}

fn string(value: &Value, max: usize) -> Result<&str, String> {
    value
        .as_str()
        .filter(|s| s.chars().count() <= max)
        .ok_or_else(|| "文字参数格式无效。".into())
}
fn identifier(value: &Value) -> Result<&str, String> {
    string(value, 128).and_then(|id| {
        if !id.is_empty()
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            Ok(id)
        } else {
            Err("标识格式不正确。".into())
        }
    })
}
fn revision(db: &Connection) -> Result<i64, String> {
    db.query_row("SELECT revision FROM feed_meta WHERE id=1", [], |r| {
        r.get(0)
    })
    .map_err(|e| e.to_string())
}
fn decode_cursor(cursor: &str, scope: &str) -> Result<i64, String> {
    let normalized = cursor
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_");
    let raw = URL_SAFE_NO_PAD
        .decode(normalized)
        .map_err(|_| "分页游标无效。")?;
    let parsed: Value = serde_json::from_slice(&raw).map_err(|_| "分页游标无效。")?;
    let position = parsed[1]
        .as_f64()
        .filter(|v| v.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(v));
    if !parsed.as_array().is_some_and(|v| v.len() == 2) || parsed[0] != scope || position.is_none()
    {
        return Err("分页游标不属于本次查询。".into());
    }
    Ok(position.unwrap() as i64)
}
fn cursor(scope: &str, position: i64) -> String {
    URL_SAFE_NO_PAD.encode(json!([scope, position]).to_string())
}

pub(crate) fn entry(db: &Connection, id: &str, encoded: Option<&str>) -> Result<Value, String> {
    let mut entry = read_bodies(
        db,
        "SELECT body FROM feed_entries WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL",
        &[&id],
    )?
    .into_iter()
    .next()
    .ok_or("信息条目不存在。")?;
    entry
        .as_object_mut()
        .ok_or("信息条目内容无效。")?
        .remove("deletedAt");
    if entry["answerOrigin"].is_null() {
        entry["answerOrigin"] = Value::Null;
    }
    let before = encoded
        .map(|s| {
            decode_cursor(s, id).map_err(|error| {
                if error == "分页游标无效。" {
                    "发现记录游标无效。".to_owned()
                } else {
                    "发现记录游标与条目不匹配。".to_owned()
                }
            })
        })
        .transpose()?
        .unwrap_or(9_007_199_254_740_991);
    let mut statement=db.prepare("SELECT id,collection_id,actor,collected_at FROM feed_discoveries WHERE entry_id=? AND id<? ORDER BY id DESC LIMIT 51").map_err(|e|e.to_string())?;
    let discoveries = statement
        .query_map(params![id, before], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let next = if discoveries.len() > 50 {
        Some(cursor(id, discoveries[49].0))
    } else {
        None
    };
    let mut items = Vec::new();
    for (seq, stored_collection, actor, collected_at) in discoveries.into_iter().take(50) {
        let actor: Value = serde_json::from_str(&actor).map_err(|e| e.to_string())?;
        let agent = actor["kind"] == "agent";
        let origin = if actor["kind"] == "user"
            && stored_collection.as_deref() == entry["answerOrigin"]["collectionId"].as_str()
        {
            &entry["answerOrigin"]
        } else {
            &Value::Null
        };
        let collection_id = if agent {
            actor["collectionId"].as_str()
        } else {
            origin["collectionId"].as_str()
        };
        let collection = if let Some(collection) = collection_id {
            read_bodies(db,"SELECT body FROM feed_collections WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL",&[&collection])?.into_iter().next()
        } else {
            None
        };
        let available = if collection.is_none() {
            false
        } else if agent {
            db.query_row("SELECT 1 FROM feed_history WHERE collection_id=? AND thread_id=? AND turn_id=? LIMIT 1",params![collection_id,actor["threadId"].as_str(),actor["turnId"].as_str()],|r|r.get::<_,i64>(0)).optional().map_err(|e|e.to_string())?.is_some()
        } else if !origin.is_null() {
            db.query_row(
                "SELECT 1 FROM feed_history WHERE id=? AND collection_id=? LIMIT 1",
                params![origin["conversationEntryId"].as_str(), collection_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .is_some()
        } else {
            false
        };
        let summary = collection.map(|c| json!({"id":c["id"],"name":c["name"]}));
        let run = if agent {
            actor["runId"].clone()
        } else {
            origin["runId"].clone()
        };
        items.push(json!({"id":seq,"actor":actor,"collectedAt":collected_at,"collection":summary,"runId":run,"historyAvailable":available}));
    }
    let mut references = Vec::new();
    for id in entry["referenceEntryIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let title=db.query_row("SELECT json_extract(body,'$.title') FROM feed_entries WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL",[id],|r|r.get::<_,String>(0)).optional().map_err(|e|e.to_string())?;
        if let Some(title) = title {
            references.push(json!({"id":id,"title":title}));
        }
    }
    entry["references"] = json!(references);
    entry["discoveries"] = json!({"items":items,"nextCursor":next,"revision":revision(db)?});
    Ok(entry)
}

pub fn collection(db: &Connection, id: &str) -> Result<Value, String> {
    let stored = read_bodies(
        db,
        "SELECT body FROM feed_collections WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL",
        &[&id],
    )?
    .into_iter()
    .next()
    .ok_or("采集任务不存在。")?;
    let mut collection = json!({"schedule":{"frequency":"manual"},"scheduleRevision":0,"scheduleCoverageStart":null,"nextDueAt":null,"sourcePreferences":""});
    for (key, value) in stored.as_object().ok_or("采集任务内容无效。")? {
        if key != "deletedAt" {
            collection[key] = value.clone();
        }
    }
    Ok(collection)
}

fn runs(db: &Connection, id: &str) -> Result<Vec<Value>, String> {
    read_bodies(
        db,
        "SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq",
        &[&id],
    )?
    .into_iter()
    .map(|run| with_counts(db, run))
    .collect()
}

fn active(run: &Value) -> bool {
    ["starting", "running", "stopping", "needs_reconciliation"]
        .contains(&run["status"].as_str().unwrap_or_default())
}

pub fn detail(db: &Connection, id: &str) -> Result<Value, String> {
    identifier(&json!(id))?;
    let collection = collection(db, id)?;
    let runs = runs(db, id)?;
    let mut succeeded = false;
    let mut attention = Vec::new();
    for run in runs.iter().rev() {
        match run["status"].as_str().unwrap_or_default() {
            "steered" if run["dispatchState"] == "unknown" => attention.push(run.clone()),
            "completed"
                if ["success", "zero"].contains(&run["outcome"].as_str().unwrap_or_default()) =>
            {
                succeeded = true
            }
            "needs_reconciliation" | "waiting_account" => attention.push(run.clone()),
            "failed" if !succeeded => attention.push(run.clone()),
            _ => {}
        }
    }
    attention.reverse();
    Ok(
        json!({"notionBusy":runs.iter().any(|run| active(run) && run["status"] != "needs_reconciliation"),"collection":collection,"activeRun":runs.iter().find(|run| active(run)),
        "queuedCount":runs.iter().filter(|run| ["queued", "waiting_account"].contains(&run["status"].as_str().unwrap_or_default())).count(),
        "attention":attention,"requests":[],"runtime":null}),
    )
}

fn latest_result(db: &Connection, collection: &str) -> Result<Value, String> {
    let result = db.query_row("SELECT e.id,json_extract(e.body,'$.title'),coalesce(json_extract(e.body,'$.aiSummary'),json_extract(e.body,'$.body')),d.collected_at FROM feed_discoveries d JOIN feed_entries e ON e.id=d.entry_id WHERE d.collection_id=? AND json_extract(e.body,'$.deletedAt') IS NULL ORDER BY d.id DESC LIMIT 1", [collection], |row| {
        Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,String>(3)?))
    }).optional().map_err(|error| error.to_string())?;
    let Some((id, title, source, at)) = result else {
        return Ok(Value::Null);
    };
    use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
    let mut plain = String::new();
    for event in Parser::new_ext(
        &source,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    ) {
        match event {
            Event::Start(Tag::Paragraph | Tag::Heading { .. } | Tag::CodeBlock(_) | Tag::Item)
            | Event::End(TagEnd::TableCell)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Rule => plain.push(' '),
            Event::Text(text) | Event::Code(text) => plain.push_str(&text),
            _ => {}
        }
    }
    let excerpt = plain
        .split(crate::feed_entries::whitespace)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(280)
        .collect::<String>();
    Ok(json!({"entryId":id,"title":title,"excerpt":excerpt,"collectedAt":at}))
}

fn collection_page(db: &Connection, encoded: Option<&str>, limit: usize) -> Result<Value, String> {
    let scope = json!(["collections", false]).to_string();
    let before = encoded
        .filter(|encoded| !encoded.is_empty())
        .map(|encoded| decode_cursor(encoded, &scope))
        .transpose()?
        .unwrap_or(9_007_199_254_740_991);
    let mut statement = db.prepare("SELECT rowid,id FROM feed_collections WHERE rowid<? AND json_extract(body,'$.deletedAt') IS NULL ORDER BY rowid DESC LIMIT ?").map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![before, (limit + 1) as i64], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let next = if rows.len() > limit {
        Some(cursor(&scope, rows[limit - 1].0))
    } else {
        None
    };
    let mut items = Vec::new();
    for (_, id) in rows.into_iter().take(limit) {
        let detail = detail(db, &id)?;
        let collection = &detail["collection"];
        let runs = runs(db, &id)?;
        let latest = runs.last().map(|run| {
            let mut summary = json!({});
            for key in [
                "id",
                "status",
                "trigger",
                "counts",
                "outcome",
                "error",
                "createdAt",
                "completedAt",
            ] {
                if let Some(value) = run.get(key) {
                    summary[key] = value.clone();
                }
            }
            summary
        });
        let mut summary = json!({"latestResult":latest_result(db, &id)?,"queuedCount":detail["queuedCount"],"requestCount":0,"attentionCount":detail["attention"].as_array().unwrap().len(),
            "activeRun":if detail["activeRun"].is_null(){Value::Null}else{json!({"id":detail["activeRun"]["id"],"status":detail["activeRun"]["status"]})},"latestRun":latest});
        for key in [
            "id",
            "name",
            "instruction",
            "revision",
            "schedule",
            "nextDueAt",
            "queueHeld",
        ] {
            if let Some(value) = collection.get(key) {
                summary[key] = value.clone();
            }
        }
        items.push(summary);
    }
    Ok(json!({"items":items,"revision":revision(db)?,"nextCursor":next}))
}

fn page(
    db: &Connection,
    kind: &str,
    collection: &str,
    run: Option<&str>,
    encoded: Option<&str>,
    limit: usize,
) -> Result<Value, String> {
    let active=db.query_row("SELECT 1 FROM feed_collections WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL",[collection],|r|r.get::<_,i64>(0)).optional().map_err(|e|e.to_string())?;
    if active.is_none() {
        return Err("采集任务不存在。".into());
    }
    if let Some(run) = run {
        let owner=db.query_row("SELECT r.collection_id FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE r.id=? AND json_extract(c.body,'$.deletedAt') IS NULL",[run],|r|r.get::<_,String>(0)).optional().map_err(|e|e.to_string())?.ok_or("采集运行不存在。")?;
        if owner != collection {
            return Err("运行不属于该采集任务。".into());
        }
    }
    let scope = json!([kind, collection, run]).to_string();
    let before = encoded
        .filter(|v| !v.is_empty())
        .map(|v| decode_cursor(v, &scope))
        .transpose()?
        .unwrap_or(9_007_199_254_740_991);
    let mut parameters = vec![
        rusqlite::types::Value::Text(collection.to_owned()),
        rusqlite::types::Value::Integer(before),
    ];
    if let Some(run) = run {
        parameters.push(rusqlite::types::Value::Text(run.to_owned()));
    }
    parameters.push(rusqlite::types::Value::Integer((limit + 1) as i64));
    let sql=match kind {
        "runs"=>format!("SELECT seq,body FROM feed_runs WHERE collection_id=? AND seq<? {} ORDER BY seq DESC LIMIT ?",if run.is_some(){"AND id=?"}else{""}),
        "history"=>format!("SELECT seq,body FROM feed_history WHERE collection_id=? AND seq<? {} ORDER BY seq DESC LIMIT ?",if run.is_some(){"AND json_extract(body,'$.runId')=?"}else{""}),
        "results"=>format!("SELECT d.id,json_object('discoveryId',d.id,'entryId',d.entry_id,'title',json_extract(e.body,'$.title'),'actor',json(d.actor),'answerOrigin',json(json_extract(e.body,'$.answerOrigin')),'collectedAt',d.collected_at)
FROM feed_discoveries d JOIN feed_entries e ON e.id=d.entry_id WHERE d.collection_id=? AND d.id<? AND json_extract(e.body,'$.deletedAt') IS NULL {} ORDER BY d.id DESC LIMIT ?",if run.is_some(){"AND coalesce(json_extract(d.actor,'$.runId'),json_extract(e.body,'$.answerOrigin.runId'))=?"}else{""}),
        "failures"=>format!("SELECT f.seq,f.body FROM feed_source_failures f JOIN feed_runs r ON r.id=f.run_id WHERE r.collection_id=? AND f.seq<? {} ORDER BY f.seq DESC LIMIT ?", if run.is_some(){"AND f.run_id=?"}else{""}),
        _=>return Err("读取分页类别无效。".into()),
    };
    let mut statement = db.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = statement
        .query_map(params_from_iter(parameters), |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let next = if rows.len() > limit {
        Some(cursor(&scope, rows[limit - 1].0))
    } else {
        None
    };
    let items = rows
        .into_iter()
        .take(limit)
        .map(|(seq, body)| {
            let mut value: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
            if kind == "runs" {
                return with_counts(db, value);
            }
            if kind == "history" {
                value["seq"] = json!(seq);
            }
            if kind == "failures" {
                value["id"] = json!(seq);
            }
            Ok(value)
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(json!({"items":items,"revision":revision(db)?,"nextCursor":next}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use serde_json::json;
    use std::{
        fs,
        path::Path,
        process::{Command, Stdio},
    };

    #[test]
    fn collection_lists_details_and_failures_match_typescript_on_legacy_rows() {
        let (root, fixture) = crate::feed_entries::tests::oracle("reads");
        let store = crate::feed_store::FeedStore::open(&root).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let result = command(store.db(), &case["command"]);
            if let Some(error) = case.get("error") {
                assert_eq!(
                    result.unwrap_err(),
                    error.as_str().unwrap(),
                    "{}",
                    case["command"]
                );
            } else {
                assert_eq!(result.unwrap(), case["reply"], "{}", case["command"]);
            }
        }
    }

    #[test]
    fn read_replies_match_the_existing_typescript_workbench_on_its_database() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .unwrap();
        #[cfg(windows)]
        let repo = std::path::PathBuf::from(repo.to_string_lossy().trim_start_matches(r"\\?\"));
        crate::paths::check_root(&repo).unwrap();
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).unwrap();
        let root = repo
            .join(".runtime/verification")
            .join(format!("reads-oracle-{:032x}", u128::from_ne_bytes(bytes)));
        crate::paths::check_path(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        let code = r#"import {FeedStore} from './src/core/feed-store.ts';
import {FeedCollections} from './src/core/feed-collections.ts';
import {FeedService} from './src/core/feed.ts';
import {FeedEngine} from './src/core/feed-runtime.ts';
const store=new FeedStore(process.argv[1]);
const collections=new FeedCollections(store);
const service=new FeedService(store);
const added=collections.create({type:'create_feed_collection',name:'科研原文',instruction:'保留原文',requestId:'seed',input:{text:'开始'}});
const id=added.collectionId,runId=added.runId;
const collection=collections.get(id);collection.queueHeld=true;collections.save(collection);
const run=collections.run(runId);run.status='completed';run.goalChecked=true;run.threadId='thread';run.turnId='turn';collections.saveRun(run);
collections.historySave({id:'history',collectionId:id,runId,threadId:'thread',turnId:'turn',itemId:'message',source:'assistant',text:'保留完整正文\n\n段落',rawItem:{id:'message',type:'agentMessage',text:'保留完整正文\n\n段落'},completed:true,createdAt:'2026-12-13T00:00:00Z'});
const manual=service.saveResult('manual',{title:'引用标题',body:'引用正文',coverage:'full'},{kind:'user'});
const actor={kind:'agent',collectionId:id,runId,threadId:'thread',turnId:'turn',callId:'native'};
const result=service.saveResult('result',{title:'原题',body:'原始正文\n\n保留段落。',coverage:'full',referenceEntryIds:[manual.entryId]},actor);
for(let i=0;i<52;i++)store.db.prepare('INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES(?,?,?,?)').run(result.entryId,id,JSON.stringify(actor),'2026-12-13T00:00:00Z');
const saved=service.mutate({operation:'saveAnswer',collectionId:id,conversationEntryId:'history',title:'保存的回答',requestId:'save-answer'},{kind:'user'});
store.db.prepare('INSERT INTO feed_source_failures(run_id,body) VALUES(?,?)').run(runId,JSON.stringify({actor,url:'https://example.org',reason:'证据不足',createdAt:'2026-12-13T00:00:00Z'}));
const engine=new FeedEngine({store,account:{credentials:async()=>null},executable:'unused'});
await engine.init();
try {
 const cases=[{type:'feed_snapshot'},{type:'list_feed_runs',collectionId:id,runId},{type:'read_feed_history',collectionId:id,runId},{type:'list_feed_results',collectionId:id,runId,limit:1},{type:'get_feed_entry',entryId:result.entryId},{type:'get_feed_entry',entryId:saved.entryId}];
 const replies=[];
 for(const command of cases)replies.push(await engine.command(command));
 const page=cases.length;cases.push({type:'list_feed_results',collectionId:id,runId,limit:2,cursor:replies[3].results.nextCursor});replies.push(await engine.command(cases[page]));
 const last=cases.length;cases.push({type:'get_feed_entry',entryId:result.entryId,discoveryCursor:replies[4].entry.discoveries.nextCursor});replies.push(await engine.command(cases[last]));
 process.stdout.write(JSON.stringify({cases,replies}));
} finally {await engine.close();}"#;
        let child =
            Command::new(std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
                .args(["--import", "tsx", "--input-type=module", "-e", code])
                .arg(&root)
                .current_dir(&repo)
                .env("TSX_DISABLE_CACHE", "1")
                .env("NODE_DISABLE_COMPILE_CACHE", "1")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let fixture: Value = serde_json::from_slice(&output.stdout).unwrap();
        let db = Connection::open_with_flags(
            root.join(".runtime/client/feed/feed.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        for (request, expected) in fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .zip(fixture["replies"].as_array().unwrap())
        {
            assert_eq!(command(&db, request).unwrap(), *expected, "{request}");
        }
    }

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE feed_meta(id INTEGER PRIMARY KEY,revision INTEGER,generation INTEGER);
INSERT INTO feed_meta VALUES(1,17,3);
CREATE TABLE feed_collections(id TEXT PRIMARY KEY,body TEXT NOT NULL);
CREATE TABLE feed_runs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,collection_id TEXT,body TEXT NOT NULL);
CREATE TABLE feed_entries(id TEXT PRIMARY KEY,dedup_key TEXT UNIQUE,body TEXT NOT NULL);
CREATE TABLE feed_discoveries(id INTEGER PRIMARY KEY AUTOINCREMENT,entry_id TEXT,collection_id TEXT,actor TEXT,collected_at TEXT);
CREATE TABLE feed_receipts(key TEXT PRIMARY KEY,input TEXT,response TEXT);
CREATE TABLE feed_source_failures(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT,body TEXT);
CREATE TABLE feed_history(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,collection_id TEXT,thread_id TEXT,turn_id TEXT,item_id TEXT,body TEXT);").unwrap();
        for (id, deleted) in [("one", false), ("two", false), ("removed", true)] {
            let mut collection = json!({"id":id,"name":format!("采集 {id}")});
            if deleted {
                collection["deletedAt"] = json!("2026-12-01T00:00:00Z");
            }
            db.execute(
                "INSERT INTO feed_collections VALUES(?,?)",
                params![id, collection.to_string()],
            )
            .unwrap();
        }
        db
    }

    fn run(db: &Connection, id: &str, collection: &str, status: &str) -> Value {
        let run = json!({"id":id,"collectionId":collection,"status":status,"threadId":"thread","turnId":id,"outcome":null,"counts":{"new":99}});
        db.execute(
            "INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?)",
            params![id, collection, run.to_string()],
        )
        .unwrap();
        run
    }

    #[test]
    fn malformed_read_commands_and_mismatched_cursors_do_not_write_state() {
        let db = fixture();
        run(&db, "run", "one", "completed");
        let before = db.total_changes();
        for cmd in [
            json!({"type":"feed_snapshot","extra":true}),
            json!({"type":"list_feed_runs","collectionId":"one","extra":true}),
            json!({"type":"list_feed_runs","collectionId":"one","limit":0}),
            json!({"type":"list_feed_runs","collectionId":"one","limit":201}),
            json!({"type":"list_feed_runs","collectionId":"one","limit":1.5}),
            json!({"type":"list_feed_runs","collectionId":"one","limit":null}),
            json!({"type":"list_feed_runs","collectionId":"../one"}),
            json!({"type":"list_feed_runs","collectionId":"removed"}),
            json!({"type":"list_feed_runs","collectionId":"one","runId":null}),
            json!({"type":"list_feed_runs","collectionId":"one","cursor":false}),
            json!({"type":"list_feed_runs","collectionId":"one","cursor":"not-json"}),
            json!({"type":"list_feed_runs","collectionId":"one","cursor":cursor("wrong",1)}),
            json!({"type":"list_feed_runs","collectionId":"one","cursor":URL_SAFE_NO_PAD.encode(json!([json!(["runs","one",null]).to_string(),0]).to_string())}),
            json!({"type":"get_feed_entry","entryId":false}),
        ] {
            assert!(command(&db, &cmd).is_err(), "{cmd}");
        }
        let good = command(
            &db,
            &json!({"type":"list_feed_runs","collectionId":"one","limit":1.0,"cursor":""}),
        )
        .unwrap();
        assert_eq!(good["runs"]["items"][0]["id"], "run");
        assert_eq!(db.total_changes(), before);
    }

    #[test]
    fn entry_details_page_discoveries_and_resolve_live_reference_and_history_links() {
        let db = fixture();
        run(&db, "latest", "one", "completed");
        let origin = json!({"collectionId":"one","runId":"latest","threadId":"thread","turnId":"turn","conversationEntryId":"answer"});
        for (id, deleted) in [
            ("entry", false),
            ("reference", false),
            ("removed-reference", true),
        ] {
            let entry = json!({"id":id,"title":format!("原题 {id}"),"body":"# 原始正文\n\n保留空行。","referenceEntryIds":if id=="entry"{json!(["reference","removed-reference","missing"])}else{json!([])},"readAt":null,"answerOrigin":if id=="entry"{origin.clone()}else{Value::Null},"deletedAt":if deleted{json!("removed")}else{Value::Null}});
            db.execute(
                "INSERT INTO feed_entries VALUES(?,NULL,?)",
                params![id, entry.to_string()],
            )
            .unwrap();
        }
        db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES('answer','one','thread','turn','item','{}')",[]).unwrap();
        for index in 0..53 {
            let (collection, actor) = match index {
                0 => ("one", json!({"kind":"user"})),
                1 => (
                    "two",
                    json!({"kind":"agent","collectionId":"two","runId":"another","threadId":"other","turnId":"other","callId":"call"}),
                ),
                52 => (
                    "removed",
                    json!({"kind":"agent","collectionId":"removed","runId":"gone","threadId":"thread","turnId":"turn","callId":"call"}),
                ),
                _ => (
                    "one",
                    json!({"kind":"agent","collectionId":"one","runId":"latest","threadId":"thread","turnId":"turn","callId":"call"}),
                ),
            };
            db.execute("INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES('entry',?,?,'2026-12-13T00:00:00Z')",params![collection,actor.to_string()]).unwrap();
        }
        let first = command(&db, &json!({"type":"get_feed_entry","entryId":"entry"})).unwrap();
        let entry = &first["entry"];
        assert_eq!(entry["body"], "# 原始正文\n\n保留空行。");
        assert!(entry.get("deletedAt").is_none());
        assert_eq!(
            entry["references"],
            json!([{"id":"reference","title":"原题 reference"}])
        );
        assert_eq!(entry["discoveries"]["items"].as_array().unwrap().len(), 50);
        assert_eq!(entry["discoveries"]["items"][0]["collection"], Value::Null);
        assert_eq!(entry["discoveries"]["items"][0]["historyAvailable"], false);
        assert_eq!(entry["discoveries"]["items"][1]["historyAvailable"], true);
        let cursor = entry["discoveries"]["nextCursor"].as_str().unwrap();
        let last = command(
            &db,
            &json!({"type":"get_feed_entry","entryId":"entry","discoveryCursor":cursor}),
        )
        .unwrap();
        let tail = last["entry"]["discoveries"]["items"].as_array().unwrap();
        assert_eq!(tail.len(), 3);
        assert_eq!(tail[1]["collection"], json!({"id":"two","name":"采集 two"}));
        assert_eq!(tail[1]["historyAvailable"], false);
        assert_eq!(tail[2]["actor"], json!({"kind":"user"}));
        assert_eq!(tail[2]["runId"], "latest");
        assert_eq!(tail[2]["historyAvailable"], true);
        assert_eq!(last["entry"]["discoveries"]["nextCursor"], Value::Null);
        assert!(command(
            &db,
            &json!({"type":"get_feed_entry","entryId":"reference","discoveryCursor":cursor})
        )
        .is_err());
        assert!(command(
            &db,
            &json!({"type":"get_feed_entry","entryId":"removed-reference"})
        )
        .is_err());
    }

    #[test]
    fn histories_and_results_keep_original_json_and_filter_the_selected_run() {
        let db = fixture();
        run(&db, "old", "one", "completed");
        run(&db, "latest", "one", "completed");
        for (id, run_id, content) in [
            ("history-old", "old", json!({"text":"旧正文"})),
            (
                "history-new",
                "latest",
                json!({"text":"原文","raw":[null,false,0,{}]}),
            ),
        ] {
            let value = json!({"id":id,"collectionId":"one","runId":run_id,"text":content["text"],"rawItem":content,"completed":true});
            db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?,'one','thread',?,?,?)",params![id,run_id,id,value.to_string()]).unwrap();
        }
        let history = command(
            &db,
            &json!({"type":"read_feed_history","collectionId":"one","runId":"latest"}),
        )
        .unwrap();
        assert_eq!(history["history"]["items"].as_array().unwrap().len(), 1);
        assert_eq!(history["history"]["items"][0]["seq"], 2);
        assert_eq!(
            history["history"]["items"][0]["rawItem"],
            json!({"text":"原文","raw":[null,false,0,{}]})
        );
        let actor = json!({"kind":"agent","collectionId":"one","runId":"latest","threadId":"thread","turnId":"latest","callId":"save"});
        let origin = json!({"collectionId":"one","runId":"latest","threadId":"thread","turnId":"latest","conversationEntryId":"history-new"});
        for (id, deleted, actor, origin) in [
            ("original", false, actor, Value::Null),
            ("saved-answer", false, json!({"kind":"user"}), origin),
            ("removed-entry", true, json!({"kind":"user"}), Value::Null),
        ] {
            db.execute("INSERT INTO feed_entries VALUES(?,NULL,?)",params![id,json!({"id":id,"title":format!("正文 {id}"),"answerOrigin":origin,"deletedAt":if deleted{json!("deleted")}else{Value::Null}}).to_string()]).unwrap();
            db.execute("INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES(?,'one',?,'2026-12-13T00:00:00Z')",params![id,actor.to_string()]).unwrap();
        }
        let results = command(
            &db,
            &json!({"type":"list_feed_results","collectionId":"one","runId":"latest","limit":1}),
        )
        .unwrap();
        assert_eq!(results["results"]["items"][0]["entryId"], "saved-answer");
        assert_eq!(
            results["results"]["items"][0]["answerOrigin"]["conversationEntryId"],
            "history-new"
        );
        let cursor = results["results"]["nextCursor"].as_str().unwrap();
        let rest=command(&db,&json!({"type":"list_feed_results","collectionId":"one","runId":"latest","cursor":cursor})).unwrap();
        assert_eq!(rest["results"]["items"].as_array().unwrap().len(), 1);
        assert_eq!(rest["results"]["items"][0]["entryId"], "original");
        assert_eq!(rest["results"]["items"][0]["actor"]["callId"], "save");
        assert_eq!(rest["results"]["nextCursor"], Value::Null);
    }

    #[test]
    fn run_pages_recalculate_counts_and_bind_cursors_to_the_query() {
        let db = fixture();
        run(&db, "old", "one", "queued");
        run(&db, "latest", "one", "completed");
        run(&db, "foreign", "two", "running");
        for (key, outcome) in [
            ("a", "new"),
            ("b", "duplicate"),
            ("c", "suppressed_deleted"),
        ] {
            db.execute(
                "INSERT INTO feed_receipts VALUES(?,?,?)",
                params![
                    key,
                    json!({"actor":{"runId":"latest"}}).to_string(),
                    json!({"outcome":outcome}).to_string()
                ],
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO feed_source_failures(run_id,body) VALUES('latest','{}')",
            [],
        )
        .unwrap();
        let first = command(
            &db,
            &json!({"type":"list_feed_runs","collectionId":"one","limit":1}),
        )
        .unwrap();
        let latest = &first["runs"]["items"][0];
        assert_eq!(latest["id"], "latest");
        assert_eq!(
            latest["counts"],
            json!({"new":1,"duplicate":1,"suppressed":1,"failed":1})
        );
        assert_eq!(latest["outcome"], "partial");
        assert_eq!(latest["sourcePreferencesSnapshot"], Value::Null);
        assert_eq!(first["snapshot"]["revision"], 17);
        let cursor = first["runs"]["nextCursor"].as_str().unwrap();
        let second = command(
            &db,
            &json!({"type":"list_feed_runs","collectionId":"one","limit":20,"cursor":cursor}),
        )
        .unwrap();
        assert_eq!(second["runs"]["items"].as_array().unwrap().len(), 1);
        assert_eq!(second["runs"]["items"][0]["id"], "old");
        assert_eq!(second["runs"]["nextCursor"], Value::Null);
        assert!(command(
            &db,
            &json!({"type":"read_feed_history","collectionId":"one","cursor":cursor})
        )
        .is_err());
        assert!(command(
            &db,
            &json!({"type":"list_feed_runs","collectionId":"two","cursor":cursor})
        )
        .is_err());
        assert!(command(
            &db,
            &json!({"type":"list_feed_runs","collectionId":"one","runId":"foreign"})
        )
        .is_err());
        let exact = command(
            &db,
            &json!({"type":"list_feed_runs","collectionId":"one","runId":"latest"}),
        )
        .unwrap();
        assert_eq!(exact["runs"]["items"].as_array().unwrap().len(), 1);
        assert_eq!(
            command(&db, &json!({"type":"feed_snapshot"})).unwrap()["snapshot"],
            snapshot(&db).unwrap()
        );
    }

    #[test]
    fn snapshot_uses_durable_versions_and_only_current_live_attention() {
        let db = fixture();
        run(&db, "old-failure", "one", "failed");
        run(&db, "succeeded", "one", "completed");
        run(&db, "current-failure", "one", "failed");
        run(&db, "unknown", "two", "needs_reconciliation");
        run(&db, "login", "two", "waiting_account");
        let mut steered = run(&db, "steered", "one", "steered");
        steered["dispatchState"] = json!("unknown");
        db.execute(
            "UPDATE feed_runs SET body=? WHERE id='steered'",
            [steered.to_string()],
        )
        .unwrap();
        run(&db, "deleted-run", "removed", "failed");
        for (id, read, deleted) in [
            ("unread", false, false),
            ("read", true, false),
            ("deleted", false, true),
        ] {
            db.execute("INSERT INTO feed_entries VALUES(?,NULL,?)",params![id,json!({"id":id,"readAt":if read{json!("read")}else{Value::Null},"deletedAt":if deleted{json!("removed")}else{Value::Null}}).to_string()]).unwrap();
        }
        let value = snapshot(&db).unwrap();
        assert_eq!(value["generation"], 3);
        assert_eq!(value["revision"], 17);
        assert_eq!(value["unreadCount"], 1);
        assert_eq!(
            value["collections"],
            json!([{"id":"one","name":"采集 one"},{"id":"two","name":"采集 two"}])
        );
        let attention = value["runsNeedingAttention"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            attention,
            ["current-failure", "unknown", "login", "steered"]
        );
        assert_eq!(value["storageError"], Value::Null);
        assert_eq!(
            value["runsNeedingAttention"][0]["counts"],
            json!({"new":0,"duplicate":0,"suppressed":0,"failed":0})
        );
    }
}
