use crate::feed_store::{canonical, uuid};
use chrono::{DateTime, Local};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;

pub fn save(
    tx: &Transaction<'_>,
    collection_id: &str,
    run_id: &str,
    thread: &str,
    turn: &str,
    call: &str,
    args: &Value,
    now: &str,
) -> Result<Value, String> {
    if ![collection_id, run_id, thread, turn, call]
        .iter()
        .all(|value| identifier(value))
    {
        return Err("缺少有效原生调用归属。".into());
    }
    validate_input(args)?;
    let request_id = args["requestId"].as_str().ok_or("缺少成果请求标识。")?;
    let mut input = args.clone();
    input
        .as_object_mut()
        .ok_or("成果参数必须是对象。")?
        .remove("requestId");
    let actor = json!({"kind":"agent","collectionId":collection_id,"runId":run_id,"threadId":thread,"turnId":turn,"callId":call});
    let key = json!([collection_id, run_id, request_id]).to_string();
    let fingerprint = canonical(
        &json!({"input":{"operation":"createText","input":input,"requestId":request_id},"actor":{
        "kind":"agent","collectionId":collection_id,"runId":run_id,"threadId":thread,"turnId":turn}}),
    );
    let collection: Value = read(
        tx,
        "SELECT body FROM feed_collections WHERE id=?",
        collection_id,
    )?
    .ok_or("采集任务不存在。")?;
    let run_body: Option<String> = tx
        .query_row(
            "SELECT body FROM feed_runs WHERE id=? AND collection_id=?",
            params![run_id, collection_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let run: Value =
        serde_json::from_str(&run_body.ok_or("采集运行不存在。")?).map_err(|e| e.to_string())?;
    if run["collectionId"] != collection_id
        || run["threadId"] != thread
        || run["turnId"] != turn
        || !collection["deletedAt"].is_null()
    {
        return Err("原生调用不属于本采集任务的已确认轮次。".into());
    }
    let previous: Option<(String, String)> = tx
        .query_row(
            "SELECT input,response FROM feed_receipts WHERE key=?",
            [&key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((stored, response)) = previous {
        let retired = serde_json::from_str::<Value>(&stored)
            .ok()
            .is_some_and(|saved| {
                saved["fingerprint"].as_str()
                    == Some(format!("{:x}", Sha256::digest(fingerprint.as_bytes())).as_str())
            });
        if stored != fingerprint && !retired {
            return Err("请求标识与已保存参数冲突。".into());
        }
        let mut receipt: Value = serde_json::from_str(&response).map_err(|e| e.to_string())?;
        if receipt["removed"] == true {
            return Err("请求对应的内容已经永久删除。".into());
        }
        let entry = read(
            tx,
            "SELECT body FROM feed_entries WHERE id=?",
            receipt["entryId"].as_str().ok_or("成果回执无效。")?,
        )?
        .ok_or("信息条目不存在。")?;
        receipt["title"] = entry["title"].clone();
        return Ok(receipt);
    }
    if run["status"] != "running" {
        return Err("本轮未获采集写入授权或已结束。".into());
    }
    if let Some(references) = input["referenceEntryIds"].as_array() {
        for reference in references {
            let entry = read(
                tx,
                "SELECT body FROM feed_entries WHERE id=?",
                reference.as_str().unwrap(),
            )?
            .ok_or("信息条目不存在。")?;
            if !entry["deletedAt"].is_null() {
                return Err("信息条目不存在。".into());
            }
        }
    }
    let at = DateTime::parse_from_rfc3339(now).map_err(|_| "保存时刻无效。")?;
    let title = format!(
        "{}_{}",
        collection["name"].as_str().ok_or("采集名称无效。")?,
        at.with_timezone(&Local).format("%Y-%m-%d %H:%M")
    );
    let source = if let Some(value) = input["sourceUrl"].as_str() {
        Value::String(normalize_url(value)?)
    } else {
        Value::Null
    };
    let id = uuid()?;
    let entry = json!({"id":id,"title":title,"body":input["body"],"aiSummary":input.get("aiSummary").cloned().unwrap_or(Value::Null),
        "sourceUrl":source,"publishedAt":input.get("publishedAt").cloned().unwrap_or(Value::Null),"coverage":input["coverage"],
        "referenceEntryIds":input.get("referenceEntryIds").cloned().unwrap_or(json!([])),"firstCollectedAt":now,"updatedAt":now,
        "readAt":null,"starred":false,"note":"","revision":1});
    tx.execute(
        "INSERT INTO feed_entries VALUES(?,?,?)",
        params![id, Option::<String>::None, entry.to_string()],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES(?,?,?,?)",
        params![id, collection_id, actor.to_string(), now],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
        .map_err(|e| e.to_string())?;
    let mut receipt =
        json!({"accepted":true,"requestId":request_id,"entryId":id,"outcome":"new","revision":1});
    tx.execute(
        "INSERT INTO feed_receipts VALUES(?,?,?)",
        params![key, fingerprint, receipt.to_string()],
    )
    .map_err(|e| e.to_string())?;
    receipt["title"] = json!(title);
    Ok(receipt)
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn whitespace(value: char) -> bool {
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

fn datetime(value: &str) -> bool {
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
    DateTime::parse_from_rfc3339(value).is_ok()
}

fn validate_input(args: &Value) -> Result<(), String> {
    let fields = args.as_object().ok_or("成果参数必须是对象。")?;
    if fields.keys().any(|field| {
        ![
            "requestId",
            "body",
            "aiSummary",
            "sourceUrl",
            "publishedAt",
            "coverage",
            "referenceEntryIds",
        ]
        .contains(&field.as_str())
    }) {
        return Err("成果包含不支持的参数。".into());
    }
    if !args["requestId"].as_str().is_some_and(identifier) {
        return Err("标识格式不正确。".into());
    }
    if !args["body"]
        .as_str()
        .is_some_and(|body| body.len() <= 256 * 1024 && !body.trim_matches(whitespace).is_empty())
    {
        return Err("正文不能为空，且不能超过 256 KiB。".into());
    }
    if !args["coverage"]
        .as_str()
        .is_some_and(|coverage| ["full", "partial", "excerpt"].contains(&coverage))
    {
        return Err("成果覆盖范围无效。".into());
    }
    if let Some(summary) = fields.get("aiSummary") {
        if !summary
            .as_str()
            .is_some_and(|text| text.encode_utf16().count() <= 131072)
        {
            return Err("摘要必须是最多 131072 个字符的文本。".into());
        }
    }
    if let Some(source) = fields.get("sourceUrl") {
        normalize_url(source.as_str().ok_or("来源链接必须是文本。")?)?;
    }
    if let Some(published) = fields.get("publishedAt") {
        if !published.as_str().is_some_and(datetime) {
            return Err("发布时间必须是有效的带时区 ISO 日期。".into());
        }
    }
    if let Some(references) = fields.get("referenceEntryIds") {
        let ids = references.as_array().ok_or("成果引用必须是编号数组。")?;
        if ids.len() > 50 || ids.iter().any(|id| !id.as_str().is_some_and(identifier)) {
            return Err("成果最多引用 50 个有效条目编号。".into());
        }
        let mut unique = std::collections::HashSet::new();
        if ids.iter().any(|id| !unique.insert(id.as_str().unwrap())) {
            return Err("引用不能重复。".into());
        }
    }
    Ok(())
}

fn read(db: &Connection, sql: &str, id: &str) -> Result<Option<Value>, String> {
    let body: Option<String> = db
        .query_row(sql, [id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    body.map(|body| serde_json::from_str(&body).map_err(|e| e.to_string()))
        .transpose()
}

fn normalize_url(value: &str) -> Result<String, String> {
    let invalid = || "来源链接只允许不含账号的 HTTP/HTTPS URL。".to_string();
    let url = Url::parse(value).map_err(|_| invalid())?;
    let separator = value.find("://").ok_or_else(invalid)?;
    let protocol = &value[..separator];
    if !protocol.eq_ignore_ascii_case("http") && !protocol.eq_ignore_ascii_case("https") {
        return Err(invalid());
    }
    let rest = &value[separator + 3..];
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if value
        .chars()
        .any(|ch| whitespace(ch) || ch == '\\' || ch <= '\u{001f}' || ch == '\u{007f}')
        || rest[..end].contains('@')
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid());
    }
    let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let path = rest[end..].split('#').next().unwrap_or("");
    Ok(format!("{}://{host}{path}", url.scheme()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::TransactionBehavior;
    use serde_json::json;

    const NOW: &str = "2026-12-13T04:00:00.000Z";

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;
            CREATE TABLE feed_meta(id INTEGER PRIMARY KEY,revision INTEGER,generation INTEGER);
            INSERT INTO feed_meta VALUES(1,0,1);
            CREATE TABLE feed_entries(id TEXT PRIMARY KEY,dedup_key TEXT UNIQUE,body TEXT NOT NULL);
            CREATE TABLE feed_collections(id TEXT PRIMARY KEY,body TEXT NOT NULL);
            CREATE TABLE feed_runs(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,collection_id TEXT,body TEXT NOT NULL);
            CREATE TABLE feed_discoveries(id INTEGER PRIMARY KEY,entry_id TEXT REFERENCES feed_entries(id),collection_id TEXT,actor TEXT,collected_at TEXT);
            CREATE TABLE feed_receipts(key TEXT PRIMARY KEY,input TEXT,response TEXT);").unwrap();
        db.execute("INSERT INTO feed_collections VALUES('collection',?)",[json!({"id":"collection","name":"每日科研","revision":1,"threadId":"native-thread"}).to_string()]).unwrap();
        db.execute("INSERT INTO feed_runs(id,collection_id,body) VALUES('run','collection',?)",[json!({"id":"run","collectionId":"collection","status":"running","threadId":"native-thread","turnId":"native-turn"}).to_string()]).unwrap();
        db
    }

    fn input() -> Value {
        json!({"requestId":"report","body":"原始正文\n\n来源与限制。","aiSummary":"简要说明","coverage":"partial","sourceUrl":"HTTPS://Example.COM:443/a?q=原文#fragment","publishedAt":"2026-12-12T20:00:00+08:00"})
    }

    fn submit(db: &Connection, args: &Value, call: &str) -> Result<Value, String> {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let receipt = save(
            &tx,
            "collection",
            "run",
            "native-thread",
            "native-turn",
            call,
            args,
            NOW,
        )?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(receipt)
    }

    #[test]
    fn result_joins_the_callers_transaction_and_never_commits_it() {
        let db = fixture();
        let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate).unwrap();
        tx.execute("UPDATE feed_meta SET generation=generation+1", [])
            .unwrap();
        let receipt = save(
            &tx,
            "collection",
            "run",
            "native-thread",
            "native-turn",
            "call",
            &input(),
            NOW,
        )
        .unwrap();
        assert_eq!(receipt["accepted"], true);
        assert!(!tx.is_autocommit());
        assert_eq!(
            tx.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        tx.rollback().unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT generation FROM feed_meta", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn accepted_result_persists_original_body_source_discovery_and_receipt_atomically() {
        let db = fixture();
        let receipt = submit(&db, &input(), "native-call").unwrap();
        assert_eq!(receipt["accepted"], true);
        assert_eq!(receipt["outcome"], "new");
        assert_eq!(receipt["requestId"], "report");
        let id = receipt["entryId"].as_str().unwrap();
        let body: String = db
            .query_row("SELECT body FROM feed_entries WHERE id=?", [id], |row| {
                row.get(0)
            })
            .unwrap();
        let entry: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(entry["body"], input()["body"]);
        assert_eq!(entry["sourceUrl"], "https://example.com/a?q=原文");
        assert_eq!(entry["publishedAt"], "2026-12-12T20:00:00+08:00");
        assert_eq!(entry["title"], receipt["title"]);
        assert!(entry["title"]
            .as_str()
            .unwrap()
            .starts_with("每日科研_2026-12-13 "));
        let discovery: (String, String) = db
            .query_row(
                "SELECT actor,collected_at FROM feed_discoveries WHERE entry_id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&discovery.0).unwrap(),
            json!({"kind":"agent","collectionId":"collection","runId":"run","threadId":"native-thread","turnId":"native-turn","callId":"native-call"})
        );
        assert_eq!(discovery.1, NOW);
        assert_eq!(
            db.query_row("SELECT revision FROM feed_meta", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn invalid_result_or_native_identity_is_rejected_without_any_committed_writes() {
        let cases = [
            ("title", json!("代理自定标题")),
            ("body", json!(" \n\t")),
            ("body", json!("x".repeat(256 * 1024 + 1))),
            ("body", Value::Null),
            ("requestId", json!("bad.id")),
            ("coverage", json!("all")),
            ("aiSummary", Value::Null),
            ("aiSummary", json!("x".repeat(131073))),
            ("unknown", json!(true)),
            ("publishedAt", json!("2026-02-30T00:00:00Z")),
            ("publishedAt", json!("2026-12-13")),
            ("sourceUrl", json!("https://user@example.com/file")),
            ("sourceUrl", json!("https://example.com/has space")),
            ("referenceEntryIds", json!(["not-present"])),
            ("referenceEntryIds", json!(["same", "same"])),
            ("referenceEntryIds", json!([2])),
        ];
        for (field, bad) in cases {
            let db = fixture();
            let mut args = input();
            args[field] = bad;
            assert!(
                submit(&db, &args, "native-call").is_err(),
                "{field} was accepted"
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0,
                "{field}"
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0,
                "{field}"
            );
            assert_eq!(
                db.query_row("SELECT revision FROM feed_meta", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                0,
                "{field}"
            );
        }
        let db = fixture();
        for (collection, run, thread, turn, call) in [
            (
                "collection",
                "run",
                "native-thread",
                "native-turn",
                "bad.call",
            ),
            ("other", "run", "native-thread", "native-turn", "call"),
            ("collection", "run", "other-thread", "native-turn", "call"),
            ("collection", "run", "native-thread", "other-turn", "call"),
        ] {
            let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate).unwrap();
            assert!(save(&tx, collection, run, thread, turn, call, &input(), NOW).is_err());
        }
        db.execute(
            "UPDATE feed_runs SET body=json_set(body,'$.status','completed')",
            [],
        )
        .unwrap();
        assert!(submit(&db, &input(), "new").is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn retired_receipts_keep_the_request_identity_and_report_permanent_deletion() {
        use sha2::{Digest, Sha256};
        let db = fixture();
        let original = submit(&db, &input(), "call").unwrap();
        let (key, stored): (String, String) = db
            .query_row("SELECT key,input FROM feed_receipts", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        let fingerprint = format!("{:x}", Sha256::digest(stored.as_bytes()));
        db.execute(
            "UPDATE feed_receipts SET input=?,response=? WHERE key=?",
            params![
                json!({"fingerprint":fingerprint,"actor":{"runId":"run"}}).to_string(),
                json!({"removed":true,"outcome":"new"}).to_string(),
                key
            ],
        )
        .unwrap();
        db.execute("DELETE FROM feed_discoveries", []).unwrap();
        db.execute(
            "DELETE FROM feed_entries WHERE id=?",
            [original["entryId"].as_str().unwrap()],
        )
        .unwrap();
        assert!(submit(&db, &input(), "retry")
            .unwrap_err()
            .contains("永久删除"));
        let mut different = input();
        different["body"] = json!("不同正文");
        assert!(submit(&db, &different, "conflict")
            .unwrap_err()
            .contains("冲突"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn replay_after_completion_keeps_one_discovery_and_storage_failure_rolls_back_every_write() {
        let db = fixture();
        let original = submit(&db, &input(), "first").unwrap();
        db.execute(
            "UPDATE feed_runs SET body=json_set(body,'$.status','completed')",
            [],
        )
        .unwrap();
        let reordered: Value = serde_json::from_str(&canonical(&input())).unwrap();
        assert_eq!(submit(&db, &reordered, "retry").unwrap(), original);
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_discoveries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT revision FROM feed_meta", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        let mut conflict = input();
        conflict["body"] = json!("different");
        assert!(submit(&db, &conflict, "conflict")
            .unwrap_err()
            .contains("冲突"));
        db.execute(
            "UPDATE feed_runs SET body=json_set(body,'$.status','running')",
            [],
        )
        .unwrap();
        db.execute_batch("CREATE TRIGGER reject_receipt BEFORE INSERT ON feed_receipts BEGIN SELECT RAISE(ABORT,'durable receipt denied'); END;").unwrap();
        let mut next = input();
        next["requestId"] = json!("another");
        assert!(submit(&db, &next, "new-call")
            .unwrap_err()
            .contains("durable receipt denied"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_entries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_discoveries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT revision FROM feed_meta", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    fn node(repo: &std::path::Path, script: &str, args: &[String]) -> Value {
        let output = std::process::Command::new("node")
            .args(["--import", "tsx", "--input-type=module", "-e", script])
            .args(args)
            .current_dir(repo)
            .env("TSX_DISABLE_CACHE", "1")
            .env("NODE_DISABLE_COMPILE_CACHE", "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }

    #[test]
    fn existing_typescript_receipts_replay_and_native_results_are_readable_by_typescript() {
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        crate::paths::check_root(repo).unwrap();
        let root = repo
            .join(".runtime/feed-result-tests")
            .join(uuid().unwrap());
        crate::paths::check_path(&root).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let location = root.to_str().unwrap().to_owned();
        let create = r#"
import {FeedStore} from './src/core/feed-store.ts';
import {FeedService} from './src/core/feed.ts';
const store=new FeedStore(process.argv[1]);
try {
 const collection={id:'collection',name:'旧版采集',revision:1,threadId:'native-thread'};
 const run={id:'run',collectionId:'collection',status:'completed',threadId:'native-thread',turnId:'native-turn'};
 store.db.prepare('INSERT INTO feed_collections VALUES(?,?)').run('collection',JSON.stringify(collection));
 store.db.prepare('INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?)').run('run','collection',JSON.stringify(run));
 const service=new FeedService(store);
 const {requestId,...input}=JSON.parse(process.argv[2]);
 const receipt=service.saveResult(requestId,input,{kind:'agent',collectionId:'collection',runId:'run',threadId:'native-thread',turnId:'native-turn',callId:'old-call'});
 process.stdout.write(JSON.stringify({...receipt,title:service.getEntry(receipt.entryId).title}));
} finally {store.close();}
"#;
        let original = node(repo, create, &[location.clone(), input().to_string()]);
        let db = Connection::open(root.join(".runtime/client/feed/feed.sqlite")).unwrap();
        assert_eq!(submit(&db, &input(), "native-retry").unwrap(), original);
        db.execute(
            "UPDATE feed_runs SET body=json_set(body,'$.status','running')",
            [],
        )
        .unwrap();
        let mut next = input();
        next["requestId"] = json!("native-report");
        next["body"] = json!("Rust 原始正文\n\n原文不能丢失");
        let receipt = submit(&db, &next, "native-call").unwrap();
        drop(db);
        let inspect = r#"
import {FeedStore} from './src/core/feed-store.ts';
import {FeedService} from './src/core/feed.ts';
const store=new FeedStore(process.argv[1]);
try {
 const service=new FeedService(store),{requestId,...input}=JSON.parse(process.argv[2]);
 const receipt=service.saveResult(requestId,input,{kind:'agent',collectionId:'collection',runId:'run',threadId:'native-thread',turnId:'native-turn',callId:'legacy-retry'});
 process.stdout.write(JSON.stringify({receipt:{...receipt,title:service.getEntry(receipt.entryId).title},entry:service.getEntry(receipt.entryId)}));
} finally {store.close();}
"#;
        let observed = node(repo, inspect, &[location, next.to_string()]);
        assert_eq!(observed["receipt"], receipt);
        assert_eq!(observed["entry"]["body"], next["body"]);
        assert_eq!(
            observed["entry"]["discoveries"]["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            observed["entry"]["discoveries"]["items"][0]["actor"]["callId"],
            "native-call"
        );
    }
}
