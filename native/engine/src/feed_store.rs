use crate::feed_schedule::{local_schedule_date, next_due_at, previous_due_at, timestamp};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

pub struct FeedStore {
    root: PathBuf,
    database: Connection,
    _ownership: Connection,
}

fn writable(root: &Path) -> Result<(), String> {
    crate::paths::check_root(root)?;
    for ancestor in root.ancestors() {
        match fs::symlink_metadata(ancestor.join(".mixcat/state/project-deletion.lock")) {
            Ok(_) => return Err("此目录或其上级目录已有确认的永久删除操作。".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

fn check_files(root: &Path) -> Result<(), String> {
    writable(root)?;
    let directory = root.join(".runtime/client/feed");
    crate::paths::check_path(&directory)?;
    for name in ["writer.sqlite", "feed.sqlite"] {
        crate::files::database_paths(&directory.join(name), false)?;
    }
    Ok(())
}

fn initialize(db: &Connection) -> Result<(), rusqlite::Error> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        if version == 0 {
            db.execute_batch("CREATE TABLE feed_meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, generation INTEGER NOT NULL);
            INSERT INTO feed_meta VALUES(1,0,0);
            CREATE TABLE feed_entries (id TEXT PRIMARY KEY, dedup_key TEXT UNIQUE, body TEXT NOT NULL);
            CREATE TABLE feed_discoveries (id INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL REFERENCES feed_entries(id), collection_id TEXT, actor TEXT NOT NULL, collected_at TEXT NOT NULL);
            CREATE INDEX feed_discoveries_entry ON feed_discoveries(entry_id,id);
            CREATE INDEX feed_discoveries_collection ON feed_discoveries(collection_id,entry_id);
            CREATE TABLE feed_receipts (key TEXT PRIMARY KEY, input TEXT NOT NULL, response TEXT NOT NULL);
            PRAGMA user_version=1;")?;
        }
        if version < 2 {
            db.execute_batch("CREATE TABLE feed_collections (id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE feed_runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, collection_id TEXT NOT NULL REFERENCES feed_collections(id), body TEXT NOT NULL);
            CREATE INDEX feed_runs_collection ON feed_runs(collection_id,seq);
            CREATE TABLE feed_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, collection_id TEXT NOT NULL REFERENCES feed_collections(id), thread_id TEXT, turn_id TEXT, item_id TEXT, body TEXT NOT NULL, UNIQUE(collection_id,thread_id,turn_id,item_id));
            CREATE INDEX feed_history_collection ON feed_history(collection_id,seq);
            CREATE TABLE feed_source_failures (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES feed_runs(id), body TEXT NOT NULL);
            PRAGMA user_version=2;")?;
        }
        if version < 3 {
            db.execute_batch("CREATE TABLE feed_collection_cleanup (collection_id TEXT PRIMARY KEY, directory TEXT, device TEXT NOT NULL, inode TEXT NOT NULL);
            PRAGMA user_version=3;")?;
        }
        db.execute_batch("CREATE INDEX IF NOT EXISTS feed_receipts_run ON feed_receipts(json_extract(input,'$.actor.runId'));
            CREATE INDEX IF NOT EXISTS feed_source_failures_run ON feed_source_failures(run_id);")?;
        Ok(())
    })();
    match result {
        Ok(()) => db.execute_batch("COMMIT"),
        Err(error) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn bump(db: &Connection) -> Result<(), String> {
    db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn bodies(
    db: &Connection,
    sql: &str,
    parameters: impl rusqlite::Params,
) -> Result<Vec<Value>, String> {
    let mut query = db.prepare(sql).map_err(|error| error.to_string())?;
    let rows = query
        .query_map(parameters, |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    rows.map(|row| {
        serde_json::from_str(&row.map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())
    })
    .collect()
}

pub(crate) fn canonical(value: &Value) -> String {
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(fields) => {
                let mut fields = fields.iter().collect::<Vec<_>>();
                fields
                    .sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
                Value::Object(
                    fields
                        .into_iter()
                        .map(|(key, value)| (key.clone(), sorted(value)))
                        .collect(),
                )
            }
            Value::Array(values) => Value::Array(values.iter().map(sorted).collect()),
            _ => value.clone(),
        }
    }
    crate::store::javascript_json(&sorted(value), false)
}

pub(crate) fn uuid() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let raw = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &raw[..8],
        &raw[8..12],
        &raw[12..16],
        &raw[16..20],
        &raw[20..]
    ))
}

fn enqueue(
    db: &Connection,
    collection: &Value,
    input: Value,
    request_id: &str,
) -> Result<Value, String> {
    let id = collection["id"].as_str().ok_or("采集任务编号无效。")?;
    let key = json!(["user", request_id]).to_string();
    let fingerprint =
        canonical(&json!({"input":{"collectionId":id,"input":input},"actor":{"kind":"user"}}));
    let prior: Option<(String, String)> = db
        .query_row(
            "SELECT input,response FROM feed_receipts WHERE key=?",
            [&key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if let Some((previous, response)) = prior {
        if previous != fingerprint {
            return Err("请求标识与已保存参数冲突。".into());
        }
        let receipt: Value = serde_json::from_str(&response).map_err(|error| error.to_string())?;
        let run_id = receipt["runId"]
            .as_str()
            .ok_or("已保存受理回执缺少运行编号。")?;
        return bodies(db, "SELECT body FROM feed_runs WHERE id=?", [run_id])?
            .into_iter()
            .next()
            .ok_or("受理回执对应的运行不存在。".into());
    }
    let run_id = uuid()?;
    let at = DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true);
    let run = json!({"id":run_id,"collectionId":id,"trigger":input["trigger"],"status":"queued","dispatchState":"not_sent",
        "coverageWindow":input["coverageWindow"],"scheduleRevision":input["scheduleRevision"],"inputSnapshot":{"text":input["text"],"materials":[]},
        "instructionSnapshot":null,"sourcePreferencesSnapshot":null,"instructionRevision":null,"capabilitiesSnapshot":null,"threadId":null,"turnId":null,
        "createdAt":at,"startedAt":null,"completedAt":null,"error":null,"counts":{"new":0,"duplicate":0,"suppressed":0,"failed":0},"outcome":null});
    db.execute(
        "INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?)",
        params![run_id, id, run.to_string()],
    )
    .map_err(|error| error.to_string())?;
    bump(db)?;
    let history = json!({"id":format!("input:{run_id}"),"seq":0,"collectionId":id,"runId":run_id,"threadId":null,"turnId":null,"itemId":null,
        "source":"user","text":input["text"],"createdAt":at,"completed":true,"revision":1});
    db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?,?,NULL,NULL,NULL,?)",params![history["id"].as_str(),id,history.to_string()]).map_err(|error|error.to_string())?;
    bump(db)?;
    let response = json!({"accepted":true,"requestId":request_id,"collectionId":id,"runId":run_id});
    db.execute(
        "INSERT INTO feed_receipts(key,input,response) VALUES(?,?,?)",
        params![key, fingerprint, response.to_string()],
    )
    .map_err(|error| error.to_string())?;
    Ok(run)
}

fn reconcile(db: &Connection, now: &str) -> Result<bool, String> {
    let clock = timestamp(now)?;
    let collections=bodies(db,"SELECT body FROM feed_collections WHERE json_extract(body,'$.deletedAt') IS NULL ORDER BY rowid",[])?;
    let mut changed = false;
    for mut collection in collections {
        let schedule = collection
            .get("schedule")
            .cloned()
            .unwrap_or(json!({"frequency":"manual"}));
        let Some(mut due) = collection["nextDueAt"].as_str().map(str::to_owned) else {
            continue;
        };
        if schedule["frequency"] == "manual"
            || schedule["enabled"] != true
            || timestamp(&due)? > clock
        {
            continue;
        }
        let id = collection["id"]
            .as_str()
            .ok_or("采集任务编号无效。")?
            .to_owned();
        let revision = collection["scheduleRevision"]
            .as_u64()
            .ok_or("采集计划版本无效。")?;
        let zone = schedule["timeZone"].as_str().ok_or("采集计划缺少时区。")?;
        let coverage_start = collection["scheduleCoverageStart"]
            .as_str()
            .map(str::to_owned);
        let coverage_time = coverage_start.as_deref().map(timestamp).transpose()?;
        let mut pending = Vec::new();
        let next = loop {
            if timestamp(&due)? > clock {
                break Some(due);
            }
            let key = format!(
                "schedule:{id}:{revision}:{}",
                local_schedule_date(&due, zone)?
            );
            let exists: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM feed_receipts WHERE key=?)",
                    [&key],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            if !exists
                && coverage_time.is_none_or(|start| timestamp(&due).is_ok_and(|at| at > start))
            {
                pending.push((due.clone(), key));
            }
            match next_due_at(&schedule, &due)? {
                Some(next) => due = next,
                None => break None,
            }
        };
        if let (Some(first), Some(last)) = (pending.first(), pending.last()) {
            let previous =
                previous_due_at(&schedule, &first.0)?.ok_or("周期计划缺少上次发生时刻。")?;
            let start = match coverage_start {
                Some(start) if timestamp(&start)? > timestamp(&previous)? => start,
                _ => previous,
            };
            let end = last.0.clone();
            let mut merge = bodies(
                db,
                "SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq",
                [&id],
            )?
            .into_iter()
            .find(|run| {
                matches!(run["trigger"].as_str(), Some("schedule" | "catchup"))
                    && run["scheduleRevision"] == revision
                    && matches!(run["status"].as_str(), Some("queued" | "waiting_account"))
                    && run["turnId"].is_null()
                    && (run["dispatchState"].is_null() || run["dispatchState"] == "not_sent")
            });
            let run = if let Some(mut run) = merge.take() {
                let earliest = run["coverageWindow"]["start"]
                    .as_str()
                    .filter(|old| *old < start.as_str())
                    .unwrap_or(&start)
                    .to_owned();
                let latest = run["coverageWindow"]["end"]
                    .as_str()
                    .filter(|old| *old > end.as_str())
                    .unwrap_or(&end)
                    .to_owned();
                run["trigger"] = json!("catchup");
                run["coverageWindow"] = json!({"start":earliest,"end":latest});
                db.execute(
                    "UPDATE feed_runs SET body=? WHERE id=?",
                    params![run.to_string(), run["id"].as_str()],
                )
                .map_err(|error| error.to_string())?;
                bump(db)?;
                run
            } else {
                let input = json!({"trigger":if pending.len()>1{"catchup"}else{"schedule"},"text":"按保存的长期说明采集本次计划覆盖时段的信息。",
                    "coverageWindow":{"start":start,"end":end},"scheduleRevision":revision});
                let request = format!(
                    "schedule-{id}-{revision}-{}",
                    local_schedule_date(&first.0, zone)?
                );
                enqueue(db, &collection, input, &request)?
            };
            for (at, key) in pending {
                db.execute(
                    "INSERT INTO feed_receipts(key,input,response) VALUES(?,?,?)",
                    params![
                        key,
                        json!({"dueAt":at}).to_string(),
                        json!({"runId":run["id"]}).to_string()
                    ],
                )
                .map_err(|error| error.to_string())?;
            }
            collection["scheduleCoverageStart"] = json!(end);
        }
        collection["nextDueAt"] = json!(next);
        collection["revision"] =
            json!(collection["revision"].as_u64().ok_or("采集版本无效。")? + 1);
        collection["updatedAt"] = json!(now);
        db.execute(
            "UPDATE feed_collections SET body=? WHERE id=?",
            params![collection.to_string(), id],
        )
        .map_err(|error| error.to_string())?;
        bump(db)?;
        changed = true;
    }
    Ok(changed)
}

impl FeedStore {
    pub fn open(workbench: &Path) -> Result<Self, String> {
        writable(workbench)?;
        let directory = workbench.join(".runtime/client/feed");
        crate::paths::check_path(&directory)?;
        fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        check_files(workbench)?;
        let ownership = Connection::open_with_flags(
            directory.join("writer.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|error| error.to_string())?;
        ownership
            .busy_timeout(Duration::ZERO)
            .map_err(|error| error.to_string())?;
        ownership
            .execute_batch("BEGIN EXCLUSIVE")
            .map_err(|error| {
                if matches!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
                ) {
                    "个人信息流已由其他工作台打开。".into()
                } else {
                    error.to_string()
                }
            })?;
        check_files(workbench)?;
        let database = Connection::open_with_flags(
            directory.join("feed.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|error| error.to_string())?;
        database
            .busy_timeout(Duration::from_secs(3))
            .map_err(|error| error.to_string())?;
        let version: i64 = database
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if version > 3 {
            return Err("个人信息流数据版本不受当前应用支持。".into());
        }
        database
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
            )
            .map_err(|error| error.to_string())?;
        initialize(&database).map_err(|error| error.to_string())?;
        check_files(workbench)?;
        Ok(Self {
            root: workbench.to_owned(),
            database,
            _ownership: ownership,
        })
    }
    pub fn db(&self) -> &Connection {
        &self.database
    }
    pub fn transaction<T>(
        &self,
        action: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T, String>,
    ) -> Result<T, String> {
        check_files(&self.root)?;
        let tx =
            rusqlite::Transaction::new_unchecked(&self.database, TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
        let result = action(&tx)?;
        check_files(&self.root)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(result)
    }
    pub fn reconcile(&mut self, now: &str) -> Result<bool, String> {
        timestamp(now)?;
        self.transaction(|tx| reconcile(tx, now))
    }
    pub fn revision(&self) -> Result<i64, String> {
        self.database
            .query_row("SELECT revision FROM feed_meta WHERE id=1", [], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())
    }
    pub fn generation(&self) -> Result<i64, String> {
        self.database
            .query_row("SELECT generation FROM feed_meta WHERE id=1", [], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())
    }
    pub fn next_generation(&self) -> Result<i64, String> {
        self.transaction(|tx| {
            tx.execute(
                "UPDATE feed_meta SET generation=generation+1 WHERE id=1",
                [],
            )
            .map_err(|error| error.to_string())?;
            self.generation()
        })
    }
}
