use crate::feed_store::canonical;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};

pub fn baseline(goal_dir: &Path) -> Result<Option<String>, String> {
    Ok(read_goal(goal_dir)?.map(|value| value["requestId"].as_str().unwrap().to_owned()))
}

pub fn accept(db: &Connection, run: &mut Value, goal_dir: &Path, now: &str) -> Result<(), String> {
    if run["status"] != "completed" || run["goalChecked"] == true {
        return Ok(());
    }
    db.execute_batch("SAVEPOINT mixcat_feed_goal")
        .map_err(|e| e.to_string())?;
    let adopted = adopt(db, run, goal_dir, now);
    if matches!(&adopted, Err(GoalError::Invalid(_))) {
        db.execute_batch("ROLLBACK TO mixcat_feed_goal")
            .map_err(|e| e.to_string())?;
    }
    if let Err(GoalError::Database(error)) = adopted {
        return Err(error.to_string());
    }
    db.execute_batch("RELEASE mixcat_feed_goal")
        .map_err(|e| e.to_string())?;
    let message = match adopted {
        Ok(message) => message,
        Err(GoalError::Database(_)) => unreachable!(),
        Err(GoalError::Invalid(error)) => Some(format!(
            "目标与计划未接受：{}。请在下一轮修正 goal.json。",
            error.chars().take(600).collect::<String>()
        )),
    };
    if let Some(message) = message {
        let entry = json!({"id":format!("goal:{}",run["id"].as_str().unwrap_or("")),"seq":0,"collectionId":run["collectionId"],"runId":run["id"],
            "threadId":run["threadId"],"turnId":run["turnId"],"itemId":null,"source":"system","text":message,"createdAt":now,"completed":true,"revision":1});
        db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,turn_id=excluded.turn_id,item_id=excluded.item_id,body=excluded.body",
            params![entry["id"].as_str(),entry["collectionId"].as_str(),entry["threadId"].as_str(),entry["turnId"].as_str(),Option::<String>::None,entry.to_string()]).map_err(|error|error.to_string())?;
        bump(db).map_err(|error| error.to_string())?;
    }
    run["goalChecked"] = json!(true);
    save_run(db, run).map_err(|error| error.to_string())?;
    Ok(())
}

pub fn instructions(collection: &Value, goal_dir: &Path) -> String {
    let snapshot = json!({"name":collection["name"],"objective":collection["instruction"],"schedule":collection["schedule"],"expectedRevision":collection["revision"]});
    let text = json!({"type":"string","minLength":1});
    let recurring = json!({"enabled":{"type":"boolean"},"time":{"type":"string","pattern":"^(?:[01]\\d|2[0-3]):[0-5]\\d$"},"timeZone":text});
    let mut daily = recurring.clone();
    daily["frequency"] = json!({"const":"daily"});
    let mut weekly = recurring;
    weekly["frequency"] = json!({"const":"weekly"});
    weekly["weekday"] = json!({"type":"integer","minimum":0,"maximum":6});
    let schema = json!({"type":"object","additionalProperties":false,"required":["requestId","name","objective","schedule","expectedRevision"],
        "properties":{"requestId":{"type":"string","pattern":"^[A-Za-z0-9_-]{1,128}$"},"name":{"type":"string","minLength":1,"maxLength":512},
            "objective":{"type":"string","minLength":1,"maxLength":262144},"expectedRevision":{"type":"integer","minimum":1},
            "schedule":{"anyOf":[{"type":"object","properties":{"frequency":{"const":"manual"}},"required":["frequency"],"additionalProperties":false},
                {"type":"object","properties":daily,"required":["frequency","enabled","time","timeZone"],"additionalProperties":false},
                {"type":"object","properties":weekly,"required":["frequency","enabled","time","timeZone","weekday"],"additionalProperties":false}]}}});
    format!("本轮已保存目标快照（数据库为准，优先于旧会话历史和 workspace 中的提案）：\n<mixcat_current_goal>{snapshot}</mixcat_current_goal>\n通过原生文件工具在本会话的固定目标文件 {} 写入完整 JSON，每轮提交都必须使用新的 requestId（本轮开始前遗留的请求不会作为新目标接受）。完整 schema 为 {schema}。仅成功结束的本轮会校验并原子接受目标与计划，文件写入不代表接受。修改或暂停也用此文件，暂停将 enabled 设为 false。支持 manual、daily、weekly，weekday 0 为周日。独立引擎运行时执行到期计划，引擎停止或系统休眠后恢复补跑。",goal_dir.join("goal.json").display())
}

enum GoalError {
    Database(rusqlite::Error),
    Invalid(String),
}
impl From<rusqlite::Error> for GoalError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}
impl From<String> for GoalError {
    fn from(error: String) -> Self {
        Self::Invalid(error)
    }
}
impl From<&str> for GoalError {
    fn from(error: &str) -> Self {
        Self::Invalid(error.to_owned())
    }
}

fn bump(db: &Connection) -> Result<(), rusqlite::Error> {
    db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])?;
    Ok(())
}
fn save_run(db: &Connection, run: &Value) -> Result<(), rusqlite::Error> {
    db.execute("INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        params![run["id"].as_str(),run["collectionId"].as_str(),run.to_string()])?;
    bump(db)
}
fn adopt(
    db: &Connection,
    run: &Value,
    goal_dir: &Path,
    now: &str,
) -> Result<Option<String>, GoalError> {
    let Some(goal) = read_goal(goal_dir)? else {
        return Ok(None);
    };
    let collection_id = run["collectionId"].as_str().ok_or("采集编号无效。")?;
    let request_id = format!(
        "goal:{collection_id}:{}",
        goal["requestId"].as_str().unwrap()
    );
    let key = json!(["user", request_id]).to_string();
    let fingerprint = canonical(
        &json!({"input":{"operation":"acceptGoal","collectionId":collection_id,"goal":goal},"actor":{"kind":"user"}}),
    );
    let previous: Option<(String, String)> = db
        .query_row(
            "SELECT input,response FROM feed_receipts WHERE key=?",
            [&key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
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
        let response: Value =
            serde_json::from_str(&response).map_err(|_| GoalError::from("目标回执无效。"))?;
        if response["removed"] == true {
            return Err("请求对应的内容已经永久删除。".into());
        }
        return Ok(None);
    }
    if run.get("goalBaselineRequestId").is_none()
        || run["goalBaselineRequestId"] == goal["requestId"]
    {
        return Err("目标提案不属于本轮新请求，请使用新的 requestId 重新提交。".into());
    }
    let body: Option<String> = db
        .query_row(
            "SELECT body FROM feed_collections WHERE id=?",
            [collection_id],
            |r| r.get(0),
        )
        .optional()?;
    let mut collection: Value = serde_json::from_str(&body.ok_or("采集任务不存在。")?)
        .map_err(|_| GoalError::from("采集配置无效。"))?;
    if !collection["deletedAt"].is_null() {
        return Err("采集任务不存在。".into());
    }
    if collection["revision"] != goal["expectedRevision"] {
        return Err("目标版本冲突，请使用当前已保存版本修正 goal.json。".into());
    }
    if collection["schedule"] != goal["schedule"] {
        let due = crate::feed_schedule::next_due_at(&goal["schedule"], now)?;
        collection["schedule"] = goal["schedule"].clone();
        collection["scheduleRevision"] =
            json!(collection["scheduleRevision"].as_u64().unwrap_or(0) + 1);
        collection["nextDueAt"] = json!(due);
        collection["scheduleCoverageStart"] = if due.is_some() {
            json!(now)
        } else {
            Value::Null
        };
        let mut statement =
            db.prepare("SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq")?;
        let rows = statement
            .query_map([collection_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for body in rows {
            let mut queued: Value =
                serde_json::from_str(&body).map_err(|_| GoalError::from("采集运行无效。"))?;
            if ["schedule", "catchup"].contains(&queued["trigger"].as_str().unwrap_or(""))
                && ["queued", "waiting_account"].contains(&queued["status"].as_str().unwrap_or(""))
                && queued["turnId"].is_null()
                && (queued["dispatchState"].is_null() || queued["dispatchState"] == "not_sent")
            {
                queued["status"] = json!("cancelled");
                queued["completedAt"] = json!(now);
                save_run(db, &queued)?;
            }
        }
    }
    if collection["instruction"] != goal["objective"] {
        collection["instructionRevision"] =
            json!(collection["instructionRevision"].as_u64().unwrap_or(0) + 1);
    }
    collection["name"] = goal["name"].clone();
    collection["instruction"] = goal["objective"].clone();
    collection["revision"] = json!(collection["revision"].as_u64().unwrap_or(0) + 1);
    collection["updatedAt"] = json!(now);
    db.execute(
        "UPDATE feed_collections SET body=? WHERE id=?",
        params![collection.to_string(), collection_id],
    )?;
    bump(db)?;
    db.execute(
        "INSERT INTO feed_receipts VALUES(?,?,?)",
        params![key, fingerprint, json!({"accepted":true}).to_string()],
    )?;
    Ok(Some("目标与计划已接受。".into()))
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
fn validate(mut value: Value) -> Result<Value, String> {
    let fields = value.as_object().ok_or("目标提案必须是对象。")?;
    if fields.len() != 5
        || fields.keys().any(|name| {
            ![
                "requestId",
                "name",
                "objective",
                "schedule",
                "expectedRevision",
            ]
            .contains(&name.as_str())
        })
    {
        return Err("目标提案字段不正确。".into());
    }
    if !value["requestId"].as_str().is_some_and(|id| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|v| v.is_ascii_alphanumeric() || v == b'_' || v == b'-')
    }) {
        return Err("目标请求编号无效。".into());
    }
    for (field, limit) in [("name", 512), ("objective", 256 * 1024)] {
        let text = value[field]
            .as_str()
            .ok_or("目标名称和说明必须是文本。")?
            .trim_matches(whitespace);
        if text.is_empty() || text.encode_utf16().count() > limit {
            return Err("目标名称或说明为空或超出长度限制。".into());
        }
        value[field] = json!(text);
    }
    let revision = value["expectedRevision"]
        .as_f64()
        .filter(|v| v.fract() == 0.0 && *v > 0.0 && *v <= 9_007_199_254_740_991.0)
        .ok_or("目标版本无效。")?;
    value["expectedRevision"] = json!(revision as u64);
    crate::feed_schedule::validate(&value["schedule"])?;
    Ok(value)
}
fn file_identity(file: &File) -> Result<(u64, u64), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        Ok((metadata.dev(), metadata.ino()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let info = unsafe { info.assume_init() };
        Ok((
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ))
    }
}
fn read_goal(goal_dir: &Path) -> Result<Option<Value>, String> {
    crate::paths::check_root(goal_dir)?;
    let path = goal_dir.join("goal.json");
    let Some(mut file) = crate::files::checked_file(&path, false)? else {
        return Ok(None);
    };
    let before = file.metadata().map_err(|e| e.to_string())?;
    let limit = 512 * 1024;
    if before.len() > limit {
        return Err("goal.json 必须是至多 512 KiB 的普通文件，不能使用链接。".into());
    }
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let after = file.metadata().map_err(|e| e.to_string())?;
    let current = crate::files::checked_file(&path, true)?.ok_or("目标文件身份已变化。")?;
    if bytes.len() as u64 > limit
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || file_identity(&file)? != file_identity(&current)?
    {
        return Err("goal.json 过大或读取期间发生变化。".into());
    }
    let value = serde_json::from_slice(&bytes).map_err(|_| "goal.json 必须是有效 UTF-8 JSON。")?;
    validate(value).map(Some)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, path::PathBuf};

    const NOW: &str = "2026-12-13T04:00:00.000Z";

    fn fixture() -> (Connection, PathBuf, Value) {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        crate::paths::check_root(repo).unwrap();
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).unwrap();
        let root = repo.join(".runtime/feed-goal-tests").join(
            random
                .iter()
                .map(|v| format!("{v:02x}"))
                .collect::<String>(),
        );
        crate::paths::check_path(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE feed_meta(id INTEGER PRIMARY KEY,revision INTEGER,generation INTEGER);INSERT INTO feed_meta VALUES(1,0,1);
            CREATE TABLE feed_collections(id TEXT PRIMARY KEY,body TEXT);
            CREATE TABLE feed_runs(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,collection_id TEXT,body TEXT);
            CREATE TABLE feed_history(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,collection_id TEXT,thread_id TEXT,turn_id TEXT,item_id TEXT,body TEXT);
            CREATE TABLE feed_receipts(key TEXT PRIMARY KEY,input TEXT,response TEXT);").unwrap();
        let collection = json!({"id":"collection","name":"原采集","instruction":"原目标","revision":1,"instructionRevision":1,"scheduleRevision":1,"schedule":{"frequency":"manual"},"nextDueAt":null,"scheduleCoverageStart":null});
        db.execute(
            "INSERT INTO feed_collections VALUES('collection',?)",
            [collection.to_string()],
        )
        .unwrap();
        let run = json!({"id":"source","collectionId":"collection","trigger":"message","status":"completed","threadId":"thread","turnId":"turn","goalBaselineRequestId":null,"instructionSnapshot":"原目标"});
        db.execute(
            "INSERT INTO feed_runs(id,collection_id,body) VALUES('source','collection',?)",
            [run.to_string()],
        )
        .unwrap();
        for (id, trigger, status, turn) in [
            ("automatic", "schedule", "queued", Value::Null),
            ("manual", "collect", "queued", Value::Null),
            ("active", "catchup", "running", json!("another-turn")),
        ] {
            db.execute("INSERT INTO feed_runs(id,collection_id,body) VALUES(?,'collection',?)",rusqlite::params![id,json!({"id":id,"collectionId":"collection","trigger":trigger,"status":status,"dispatchState":"not_sent","turnId":turn,"completedAt":null}).to_string()]).unwrap();
        }
        (db, root, run)
    }

    fn proposal() -> Value {
        json!({"requestId":"new-goal","name":"  新采集  ","objective":" 新的长期说明 ","expectedRevision":1,"schedule":{"frequency":"daily","enabled":true,"time":"09:00","timeZone":"UTC"}})
    }

    fn body(db: &Connection, table: &str, id: &str) -> Value {
        let raw: String = db
            .query_row(
                &format!("SELECT body FROM {table} WHERE id=?"),
                [id],
                |row| row.get(0),
            )
            .unwrap();
        serde_json::from_str(&raw).unwrap()
    }

    #[test]
    fn successful_turn_accepts_new_goal_and_schedule_with_durable_receipt_and_history() {
        let (db, root, mut run) = fixture();
        assert_eq!(baseline(&root).unwrap(), None);
        let context = instructions(&body(&db, "feed_collections", "collection"), &root);
        let snapshot = context
            .split("<mixcat_current_goal>")
            .nth(1)
            .unwrap()
            .split("</mixcat_current_goal>")
            .next()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(snapshot).unwrap(),
            json!({"name":"原采集","objective":"原目标","schedule":{"frequency":"manual"},"expectedRevision":1})
        );
        assert!(context.contains(root.join("goal.json").to_str().unwrap()));
        fs::write(root.join("goal.json"), proposal().to_string()).unwrap();
        assert_eq!(baseline(&root).unwrap(), Some("new-goal".into()));
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        accept(&db, &mut run, &root, NOW).unwrap();
        db.execute_batch("COMMIT").unwrap();
        let collection = body(&db, "feed_collections", "collection");
        assert_eq!(collection["name"], "新采集");
        assert_eq!(collection["instruction"], "新的长期说明");
        assert_eq!(collection["revision"], 2);
        assert_eq!(collection["instructionRevision"], 2);
        assert_eq!(collection["scheduleRevision"], 2);
        assert_eq!(collection["nextDueAt"], "2026-12-13T09:00:00.000Z");
        assert_eq!(collection["scheduleCoverageStart"], NOW);
        assert_eq!(body(&db, "feed_runs", "automatic")["status"], "cancelled");
        assert_eq!(body(&db, "feed_runs", "manual")["status"], "queued");
        assert_eq!(body(&db, "feed_runs", "active")["status"], "running");
        assert_eq!(run["goalChecked"], true);
        assert_eq!(body(&db, "feed_runs", "source")["goalChecked"], true);
        assert_eq!(run["instructionSnapshot"], "原目标");
        assert_eq!(
            body(&db, "feed_history", "goal:source")["text"],
            "目标与计划已接受。"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn invalid_goal_records_a_rejection_and_discards_partial_schedule_mutations() {
        let (db, root, mut run) = fixture();
        db.execute("INSERT INTO feed_runs(id,collection_id,body) VALUES('damaged','collection','invalid JSON')",[]).unwrap();
        fs::write(root.join("goal.json"), proposal().to_string()).unwrap();
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        accept(&db, &mut run, &root, NOW).unwrap();
        db.execute_batch("COMMIT").unwrap();
        assert_eq!(
            body(&db, "feed_collections", "collection")["name"],
            "原采集"
        );
        assert_eq!(body(&db, "feed_runs", "automatic")["status"], "queued");
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(body(&db, "feed_history", "goal:source")["text"]
            .as_str()
            .unwrap()
            .contains("未接受"));
        assert_eq!(run["goalChecked"], true);
    }

    #[test]
    fn inherited_or_stale_proposals_are_rejected_but_a_committed_request_replays_once() {
        for kind in ["missing-baseline", "inherited", "stale"] {
            let (db, root, mut run) = fixture();
            if kind == "missing-baseline" {
                run.as_object_mut().unwrap().remove("goalBaselineRequestId");
            }
            if kind == "inherited" {
                run["goalBaselineRequestId"] = json!("new-goal");
            }
            let mut goal = proposal();
            if kind == "stale" {
                goal["expectedRevision"] = json!(2);
            }
            fs::write(root.join("goal.json"), goal.to_string()).unwrap();
            db.execute_batch("BEGIN IMMEDIATE").unwrap();
            accept(&db, &mut run, &root, NOW).unwrap();
            db.execute_batch("COMMIT").unwrap();
            assert_eq!(
                body(&db, "feed_collections", "collection")["revision"],
                1,
                "{kind}"
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM feed_receipts", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            assert!(body(&db, "feed_history", "goal:source")["text"]
                .as_str()
                .unwrap()
                .contains("未接受"));
        }
        let (db, root, mut run) = fixture();
        fs::write(root.join("goal.json"), proposal().to_string()).unwrap();
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        accept(&db, &mut run, &root, NOW).unwrap();
        db.execute_batch("COMMIT").unwrap();
        let saved = body(&db, "feed_collections", "collection");
        let mut next = run.clone();
        next["id"] = json!("later");
        next["goalChecked"] = json!(false);
        next["goalBaselineRequestId"] = json!("new-goal");
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        accept(&db, &mut next, &root, NOW).unwrap();
        db.execute_batch("COMMIT").unwrap();
        assert_eq!(body(&db, "feed_collections", "collection"), saved);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM feed_history WHERE id='goal:later'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        let mut changed = proposal();
        changed["name"] = json!("forged");
        changed["expectedRevision"] = saved["revision"].clone();
        fs::write(root.join("goal.json"), changed.to_string()).unwrap();
        next["goalChecked"] = json!(false);
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        accept(&db, &mut next, &root, NOW).unwrap();
        db.execute_batch("COMMIT").unwrap();
        assert_eq!(body(&db, "feed_collections", "collection"), saved);
        assert!(body(&db, "feed_history", "goal:later")["text"]
            .as_str()
            .unwrap()
            .contains("冲突"));
    }

    #[test]
    fn database_failure_is_returned_for_outer_rollback_and_failed_turns_do_not_accept_goals() {
        let (db, root, mut run) = fixture();
        fs::write(root.join("goal.json"), proposal().to_string()).unwrap();
        run["status"] = json!("failed");
        accept(&db, &mut run, &root, NOW).unwrap();
        assert!(run.get("goalChecked").is_none());
        assert_eq!(body(&db, "feed_collections", "collection")["revision"], 1);
        run["status"] = json!("completed");
        db.execute_batch("CREATE TRIGGER reject_goal BEFORE INSERT ON feed_receipts BEGIN SELECT RAISE(ABORT,'goal receipt failed'); END; BEGIN IMMEDIATE;").unwrap();
        assert!(accept(&db, &mut run, &root, NOW)
            .unwrap_err()
            .contains("goal receipt failed"));
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(body(&db, "feed_collections", "collection")["revision"], 1);
        assert_eq!(body(&db, "feed_runs", "automatic")["status"], "queued");
        assert_eq!(
            db.query_row("SELECT count(*) FROM feed_history", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(run.get("goalChecked").is_none());
        assert_eq!(
            db.query_row("SELECT revision FROM feed_meta", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn goal_files_reject_links_invalid_utf8_oversize_and_unknown_schema_fields() {
        let (_, root, _) = fixture();
        let path = root.join("goal.json");
        fs::write(&path, proposal().to_string()).unwrap();
        let alias = root.join("second-name");
        fs::hard_link(&path, &alias).unwrap();
        assert!(baseline(&root).is_err());
        fs::remove_file(&alias).unwrap();
        assert_eq!(baseline(&root).unwrap(), Some("new-goal".into()));
        fs::write(&path, [0xffu8, 0xfe]).unwrap();
        assert!(baseline(&root).is_err());
        fs::write(&path, vec![b' '; 512 * 1024 + 1]).unwrap();
        assert!(baseline(&root).is_err());
        let mut unknown = proposal();
        unknown["unrelated"] = json!(true);
        fs::write(&path, unknown.to_string()).unwrap();
        assert!(baseline(&root).is_err());
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(baseline(&root).is_err());
    }

    #[test]
    fn an_unchanged_schedule_preserves_its_cursor_and_goal_receipts_match_the_typescript_contract()
    {
        let (db, root, mut run) = fixture();
        let mut collection = body(&db, "feed_collections", "collection");
        collection["schedule"] = proposal()["schedule"].clone();
        collection["scheduleRevision"] = json!(3);
        collection["nextDueAt"] = json!("2026-12-14T09:00:00.000Z");
        collection["scheduleCoverageStart"] = json!("2026-12-13T09:00:00.000Z");
        db.execute(
            "UPDATE feed_collections SET body=? WHERE id='collection'",
            [collection.to_string()],
        )
        .unwrap();
        fs::write(root.join("goal.json"), proposal().to_string()).unwrap();
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        accept(&db, &mut run, &root, NOW).unwrap();
        db.execute_batch("COMMIT").unwrap();
        let saved = body(&db, "feed_collections", "collection");
        assert_eq!(saved["scheduleRevision"], 3);
        assert_eq!(saved["nextDueAt"], collection["nextDueAt"]);
        assert_eq!(
            saved["scheduleCoverageStart"],
            collection["scheduleCoverageStart"]
        );
        assert_eq!(body(&db, "feed_runs", "automatic")["status"], "queued");
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        let script = r#"
import {readFeedGoal} from './src/core/feed-goal.ts';
const goal=readFeedGoal(process.argv[1]);
const key=JSON.stringify(['user','goal:collection:'+goal.requestId]);
const input=JSON.stringify({input:{operation:'acceptGoal',collectionId:'collection',goal},actor:{kind:'user'}},(_key,child)=>child&&typeof child==='object'&&!Array.isArray(child)?Object.fromEntries(Object.keys(child).sort().map(key=>[key,child[key]])):child);
process.stdout.write(JSON.stringify({key,input}));
"#;
        let output = std::process::Command::new("node")
            .args(["--import", "tsx", "--input-type=module", "-e", script])
            .arg(&root)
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
        let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
        let stored: (String, String) = db
            .query_row("SELECT key,input FROM feed_receipts", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(stored.0, expected["key"].as_str().unwrap());
        assert_eq!(stored.1, expected["input"].as_str().unwrap());
    }
}
