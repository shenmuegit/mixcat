use crate::{feed_entries, feed_reads, feed_store::uuid};
use rusqlite::{params, Connection, ToSql};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn fields(value: &Value, allowed: &[&str]) -> Result<(), String> {
    let object = value.as_object().ok_or("参数必须是对象。")?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("参数包含不支持的字段。".into());
    }
    Ok(())
}
fn string(value: &Value, min: usize, max: usize) -> Result<&str, String> {
    value
        .as_str()
        .filter(|s| (min..=max).contains(&s.chars().count()))
        .ok_or_else(|| "文字参数格式无效。".into())
}
fn identifier(value: &Value) -> Result<&str, String> {
    let id = string(value, 1, 128)?;
    if !id
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err("标识格式不正确。".into());
    }
    Ok(id)
}
fn positive(value: &Value) -> Result<u64, String> {
    value
        .as_f64()
        .filter(|v| v.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(v))
        .map(|v| v as u64)
        .ok_or_else(|| "采集任务版本无效。".into())
}
fn text(value: &Value, max: usize) -> Result<(), String> {
    let value = value.as_str().ok_or("文字参数格式无效。")?;
    if value.len() > max {
        return Err(if max == 65536 {
            "来源偏好超过 64 KiB。"
        } else {
            "文字超过 256 KiB。"
        }
        .into());
    }
    Ok(())
}
fn trim_name(value: &mut Value) -> Result<(), String> {
    let name = value
        .as_str()
        .ok_or("名称格式无效。")?
        .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .to_owned();
    string(&json!(name), 1, 512)?;
    *value = json!(name);
    Ok(())
}
fn capabilities(value: &Value) -> Result<(), String> {
    fields(value, &["model", "reasoningEffort", "skills", "plugins"])?;
    if !value["model"].is_null() {
        string(&value["model"], 1, 200)?;
    }
    if value.get("model").is_none() {
        return Err("能力配置缺少模型字段。".into());
    }
    if let Some(effort) = value.get("reasoningEffort") {
        if !effort.is_null() {
            string(effort, 1, 200)?;
        }
    }
    for (key, names) in [("skills", ["name", "path"]), ("plugins", ["id", "name"])] {
        let items = value[key]
            .as_array()
            .filter(|v| v.len() <= 100)
            .ok_or("能力列表格式无效。")?;
        for item in items {
            fields(item, &names)?;
            for name in names {
                string(&item[name], 1, usize::MAX)?;
            }
        }
    }
    Ok(())
}
fn input(value: &Value) -> Result<(), String> {
    fields(value, &["text", "materialEntryIds", "capabilities"])?;
    text(&value["text"], 256 * 1024)?;
    if let Some(config) = value.get("capabilities") {
        capabilities(config)?;
    }
    if let Some(ids) = value.get("materialEntryIds") {
        let ids = ids
            .as_array()
            .filter(|v| v.len() <= 50)
            .ok_or("输入素材列表格式无效。")?;
        let mut seen = std::collections::HashSet::new();
        for id in ids {
            if !seen.insert(identifier(id)?) {
                return Err("输入素材编号不能重复。".into());
            }
        }
    }
    Ok(())
}
fn validate(cmd: &Value) -> Result<Value, String> {
    let mut cmd = cmd.clone();
    let kind = cmd["type"]
        .as_str()
        .ok_or("缺少信息流命令类型。")?
        .to_owned();
    match kind.as_str() {
        "create_feed_collection" => {
            fields(
                &cmd,
                &[
                    "type",
                    "requestId",
                    "name",
                    "directory",
                    "instruction",
                    "sourcePreferences",
                    "input",
                    "trigger",
                    "capabilities",
                ],
            )?;
            identifier(&cmd["requestId"])?;
            trim_name(&mut cmd["name"])?;
            text(&cmd["instruction"], 256 * 1024)?;
            input(&cmd["input"])?;
            if let Some(value) = cmd.get("sourcePreferences") {
                text(value, 64 * 1024)?;
            }
            if let Some(value) = cmd.get("directory") {
                string(value, 1, 32768)?;
            }
            if let Some(value) = cmd.get("capabilities") {
                capabilities(value)?;
            }
            if cmd
                .get("trigger")
                .is_some_and(|v| !matches!(v.as_str(), Some("collect" | "research" | "message")))
            {
                return Err("采集触发方式无效。".into());
            }
        }
        "edit_feed_collection" => {
            fields(
                &cmd,
                &[
                    "type",
                    "collectionId",
                    "expectedRevision",
                    "requestId",
                    "changes",
                ],
            )?;
            identifier(&cmd["requestId"])?;
            identifier(&cmd["collectionId"])?;
            cmd["expectedRevision"] = json!(positive(&cmd["expectedRevision"])?);
            let changes = &mut cmd["changes"];
            fields(
                changes,
                &["name", "instruction", "sourcePreferences", "capabilities"],
            )?;
            if let Some(value) = changes.get_mut("name") {
                trim_name(value)?;
            }
            if let Some(value) = changes.get("instruction") {
                text(value, 256 * 1024)?;
            }
            if let Some(value) = changes.get("sourcePreferences") {
                text(value, 64 * 1024)?;
            }
            if let Some(value) = changes.get("capabilities") {
                capabilities(value)?;
            }
        }
        "run_feed_collection" | "send_feed_message" => {
            fields(&cmd, &["type", "collectionId", "requestId", "input"])?;
            identifier(&cmd["collectionId"])?;
            identifier(&cmd["requestId"])?;
            input(&cmd["input"])?;
        }
        "cancel_feed_run" => {
            fields(&cmd, &["type", "runId", "requestId"])?;
            identifier(&cmd["runId"])?;
            identifier(&cmd["requestId"])?;
        }
        "continue_feed_queue" => {
            fields(&cmd, &["type", "collectionId", "requestId"])?;
            identifier(&cmd["collectionId"])?;
            identifier(&cmd["requestId"])?;
        }
        "set_feed_schedule" | "pause_feed_schedule" | "resume_feed_schedule" => {
            let allowed = if kind == "set_feed_schedule" {
                vec![
                    "type",
                    "collectionId",
                    "requestId",
                    "expectedRevision",
                    "schedule",
                ]
            } else {
                vec!["type", "collectionId", "requestId", "expectedRevision"]
            };
            fields(&cmd, &allowed)?;
            identifier(&cmd["collectionId"])?;
            identifier(&cmd["requestId"])?;
            cmd["expectedRevision"] = json!(positive(&cmd["expectedRevision"])?);
            if kind == "set_feed_schedule" {
                crate::feed_schedule::validate(&cmd["schedule"])?;
            }
        }
        "delete_feed_collection" => {
            fields(
                &cmd,
                &["type", "collectionId", "requestId", "expectedRevision"],
            )?;
            identifier(&cmd["collectionId"])?;
            identifier(&cmd["requestId"])?;
            cmd["expectedRevision"] = json!(positive(&cmd["expectedRevision"])?);
        }
        _ => return Err("信息流集合命令尚未实现。".into()),
    }
    Ok(cmd)
}
fn bodies(db: &Connection, sql: &str, args: &[&dyn ToSql]) -> Result<Vec<Value>, String> {
    let mut statement = db.prepare(sql).map_err(|e| e.to_string())?;
    let rows = statement
        .query_map(args, |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.map(|r| serde_json::from_str(&r.map_err(|e| e.to_string())?).map_err(|e| e.to_string()))
        .collect()
}
use crate::feed_reads::collection;
fn bump(db: &Connection) -> Result<(), String> {
    db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
        .map(|_| ())
        .map_err(|e| e.to_string())
}
fn save_collection(db: &Connection, value: &Value) -> Result<(), String> {
    db.execute("INSERT INTO feed_collections(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", params![value["id"].as_str(),value.to_string()]).map_err(|e| e.to_string())?;
    bump(db)
}
fn save_run(db: &Connection, value: &Value) -> Result<(), String> {
    db.execute("INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", params![value["id"].as_str(),value["collectionId"].as_str(),value.to_string()]).map_err(|e| e.to_string())?;
    bump(db)
}
fn run(db: &Connection, id: &str) -> Result<Value, String> {
    let value = bodies(db,"SELECT r.body FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE r.id=? AND json_extract(c.body,'$.deletedAt') IS NULL",&[&id])?.into_iter().next().ok_or("采集运行不存在。")?;
    feed_reads::with_counts(db, value)
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::String(v) => !v.is_empty(),
        Value::Number(v) => v.as_f64().is_some_and(|v| v != 0.0),
        _ => true,
    }
}
fn writable(path: &Path) -> Result<(), String> {
    crate::paths::check_root(path)?;
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor.join(".mixcat/state/project-deletion.lock")) {
            Ok(_) => return Err("此目录或其上级目录已有确认的永久删除操作。".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}
fn directory(path: &Path) -> Result<PathBuf, String> {
    crate::paths::check_root(path)?;
    let actual = fs::canonicalize(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let actual = PathBuf::from(actual.to_string_lossy().trim_start_matches(r"\\?\"));
    crate::paths::check_root(&actual)?;
    if !actual.is_dir() {
        return Err("项目目录不可用。".into());
    }
    Ok(actual)
}
fn admit(
    db: &Connection,
    id: &str,
    input: &Value,
    trigger: &str,
    request_id: &str,
    now: &str,
) -> Result<Value, String> {
    let mut current = collection(db, id)?;
    let mut materials = Vec::new();
    if let Some(ids) = input["materialEntryIds"].as_array() {
        for id in ids {
            let entry = feed_reads::entry(db, id.as_str().unwrap(), None)?;
            materials.push(json!({"entryId":id,"revision":entry["revision"],"title":entry["title"],"body":entry["body"]}));
        }
    }
    let mut snapshot = json!({"text":input["text"],"materials":materials});
    if let Some(config) = input.get("capabilities") {
        snapshot["capabilities"] = config.clone();
    }
    if snapshot.to_string().len() > 1024 * 1024 {
        return Err("输入素材总量超过 1 MiB。".into());
    }
    if let Some(config) = input.get("capabilities") {
        if current["capabilities"] != *config {
            current["capabilities"] = config.clone();
            current["revision"] =
                json!(current["revision"].as_u64().ok_or("采集任务版本无效。")? + 1);
            current["updatedAt"] = json!(now);
            save_collection(db, &current)?;
        }
    }
    if trigger == "collect" {
        if let Some(equivalent) = bodies(
            db,
            "SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq",
            &[&id],
        )?
        .into_iter()
        .find(|run| {
            matches!(run["status"].as_str(), Some("queued" | "waiting_account"))
                && run["trigger"] == "collect"
                && run["inputSnapshot"] == snapshot
                && run.get("coverageWindow").is_none()
                && run.get("scheduleRevision").is_none()
        }) {
            return Ok(
                json!({"accepted":true,"requestId":request_id,"collectionId":id,"runId":equivalent["id"]}),
            );
        }
    }
    let run_id = uuid()?;
    let run = json!({"id":run_id,"collectionId":id,"trigger":trigger,"status":"queued","dispatchState":"not_sent","inputSnapshot":snapshot,
        "instructionSnapshot":null,"sourcePreferencesSnapshot":null,"instructionRevision":null,"capabilitiesSnapshot":null,"threadId":null,"turnId":null,"createdAt":now,"startedAt":null,"completedAt":null,"error":null,"counts":{"new":0,"duplicate":0,"suppressed":0,"failed":0},"outcome":null});
    save_run(db, &run)?;
    let history = json!({"id":format!("input:{run_id}"),"seq":0,"collectionId":id,"runId":run_id,"threadId":null,"turnId":null,"itemId":null,"source":"user","text":input["text"],"createdAt":now,"completed":true,"revision":1});
    db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?,?,NULL,NULL,NULL,?)", params![history["id"].as_str(),id,history.to_string()]).map_err(|e| e.to_string())?;
    bump(db)?;
    Ok(json!({"accepted":true,"requestId":request_id,"collectionId":id,"runId":run_id}))
}

/// The owning FeedStore transaction also covers the durable request receipt.
pub fn command(db: &Connection, workbench: &Path, cmd: &Value, now: &str) -> Result<Value, String> {
    let cmd = validate(cmd)?;
    let request_id = cmd["requestId"].as_str().unwrap();
    let actor = json!({"kind":"user"});
    match cmd["type"].as_str().unwrap() {
        "create_feed_collection" => {
            let admission = feed_entries::request(db, request_id, &cmd, &actor, || {
                let id = uuid()?;
                let mut value = json!({"id":id,"name":cmd["name"],"instruction":cmd["instruction"],"sourcePreferences":cmd.get("sourcePreferences").cloned().unwrap_or(json!("")),"instructionRevision":1,"revision":1,
                    "schedule":{"frequency":"manual"},"scheduleRevision":0,"scheduleCoverageStart":null,"nextDueAt":null,"capabilities":cmd.get("capabilities").cloned().unwrap_or(json!({"model":null,"skills":[],"plugins":[]})),"threadId":null,"queueHeld":false,"createdAt":now,"updatedAt":now});
                if let Some(path) = cmd["directory"].as_str() {
                    let actual = directory(Path::new(path))
                        .and_then(|actual| {
                            writable(&actual.join(".mixcat/feed").join(&id))?;
                            Ok(actual)
                        })
                        .map_err(|e| format!("采集工作目录无效：{e}"))?;
                    value["directory"] = json!(actual);
                }
                save_collection(db, &value)?;
                admit(
                    db,
                    &id,
                    &cmd["input"],
                    cmd["trigger"].as_str().unwrap_or("message"),
                    request_id,
                    now,
                )
            })?;
            Ok(
                json!({"collection":feed_reads::detail(db,admission["collectionId"].as_str().ok_or("受理回执缺少采集编号。")?)?,"admission":admission}),
            )
        }
        "edit_feed_collection" => {
            let id = cmd["collectionId"].as_str().unwrap();
            let changes = &cmd["changes"];
            feed_entries::request(
                db,
                request_id,
                &json!({"id":id,"expectedRevision":cmd["expectedRevision"],"changes":changes}),
                &actor,
                || {
                    let mut value = collection(db, id)?;
                    if value["revision"] != cmd["expectedRevision"] {
                        return Err("采集任务版本冲突。".into());
                    }
                    if ["instruction", "sourcePreferences"]
                        .iter()
                        .any(|key| changes.get(key).is_some_and(|v| v != &value[key]))
                    {
                        value["instructionRevision"] =
                            json!(value["instructionRevision"].as_u64().unwrap_or(0) + 1);
                    }
                    value
                        .as_object_mut()
                        .unwrap()
                        .extend(changes.as_object().unwrap().clone());
                    value["revision"] = json!(value["revision"].as_u64().unwrap() + 1);
                    value["updatedAt"] = json!(now);
                    save_collection(db, &value)?;
                    Ok(value)
                },
            )?;
            Ok(json!({"collection":feed_reads::detail(db,id)?}))
        }
        "run_feed_collection" | "send_feed_message" => {
            let id = cmd["collectionId"].as_str().unwrap();
            let trigger = if cmd["type"] == "send_feed_message" {
                "message"
            } else {
                "collect"
            };
            let admission = feed_entries::request(
                db,
                request_id,
                &json!({"collectionId":id,"input":cmd["input"],"trigger":trigger}),
                &actor,
                || admit(db, id, &cmd["input"], trigger, request_id, now),
            )?;
            Ok(json!({"admission":admission}))
        }
        "cancel_feed_run" => {
            let id = cmd["runId"].as_str().unwrap();
            let value = feed_entries::request(
                db,
                request_id,
                &json!({"operation":"cancelFeedRun","runId":id}),
                &actor,
                || {
                    let mut value = run(db, id)?;
                    if !matches!(value["status"].as_str(), Some("queued" | "waiting_account"))
                        || truthy(&value["turnId"])
                        || truthy(&value["dispatchState"]) && value["dispatchState"] != "not_sent"
                    {
                        return Err("只能撤回尚未开始的排队输入。".into());
                    }
                    value["status"] = json!("cancelled");
                    value["completedAt"] = json!(now);
                    save_run(db, &value)?;
                    Ok(value)
                },
            )?;
            Ok(json!({"run":value}))
        }
        "continue_feed_queue" => {
            let id = cmd["collectionId"].as_str().unwrap();
            feed_entries::request(
                db,
                request_id,
                &json!({"operation":"continueFeedQueue","collectionId":id}),
                &actor,
                || {
                    let mut value = collection(db, id)?;
                    if bodies(
                        db,
                        "SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq",
                        &[&id],
                    )?
                    .iter()
                    .any(|run| {
                        matches!(
                            run["status"].as_str(),
                            Some("stopping" | "needs_reconciliation")
                        )
                    }) {
                        return Err("必须先核对尚未确认结束的运行。".into());
                    }
                    value["queueHeld"] = json!(false);
                    value["revision"] =
                        json!(value["revision"].as_u64().ok_or("采集任务版本无效。")? + 1);
                    value["updatedAt"] = json!(now);
                    save_collection(db, &value)?;
                    Ok(json!({"accepted":true,"collectionId":id}))
                },
            )?;
            Ok(json!({"collection":feed_reads::detail(db,id)?}))
        }
        "set_feed_schedule" | "pause_feed_schedule" | "resume_feed_schedule" => {
            let id = cmd["collectionId"].as_str().unwrap();
            let now =
                chrono::DateTime::from_timestamp_millis(crate::feed_schedule::timestamp(now)?)
                    .ok_or("计划时刻无效。")?
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let change = match cmd["type"].as_str().unwrap() {
                "set_feed_schedule" => json!({"operation":"set","schedule":cmd["schedule"]}),
                "pause_feed_schedule" => json!({"operation":"pause"}),
                _ => json!({"operation":"resume"}),
            };
            feed_entries::request(
                db,
                request_id,
                &json!({"id":id,"expectedRevision":cmd["expectedRevision"],"change":change}),
                &actor,
                || {
                    let mut value = collection(db, id)?;
                    if value["revision"] != cmd["expectedRevision"] {
                        return Err("采集任务版本冲突。".into());
                    }
                    if change["operation"] == "set" {
                        value["schedule"] = cmd["schedule"].clone();
                        value["scheduleRevision"] = json!(
                            value["scheduleRevision"]
                                .as_u64()
                                .ok_or("采集计划版本无效。")?
                                + 1
                        );
                    } else {
                        if value["schedule"]["frequency"] == "manual" {
                            return Err("手动任务没有定时计划。".into());
                        }
                        value["schedule"]["enabled"] = json!(change["operation"] == "resume");
                    }
                    let next = crate::feed_schedule::next_due_at(&value["schedule"], &now)?;
                    value["nextDueAt"] = json!(next);
                    value["scheduleCoverageStart"] = if next.is_some() {
                        json!(now)
                    } else {
                        Value::Null
                    };
                    value["revision"] =
                        json!(value["revision"].as_u64().ok_or("采集任务版本无效。")? + 1);
                    value["updatedAt"] = json!(now);
                    for mut queued in bodies(
                        db,
                        "SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq",
                        &[&id],
                    )? {
                        if matches!(queued["trigger"].as_str(), Some("schedule" | "catchup"))
                            && matches!(
                                queued["status"].as_str(),
                                Some("queued" | "waiting_account")
                            )
                            && !truthy(&queued["turnId"])
                            && (!truthy(&queued["dispatchState"])
                                || queued["dispatchState"] == "not_sent")
                        {
                            queued = feed_reads::with_counts(db, queued)?;
                            queued["status"] = json!("cancelled");
                            queued["completedAt"] = json!(now);
                            save_run(db, &queued)?;
                        }
                    }
                    save_collection(db, &value)?;
                    Ok(json!({"accepted":true}))
                },
            )?;
            Ok(json!({"collection":feed_reads::detail(db,id)?}))
        }
        "delete_feed_collection" => {
            let id = cmd["collectionId"].as_str().unwrap();
            let input = deletion_input(&cmd);
            feed_entries::request(db, request_id, &input, &actor, || {
                let current = verify_delete(db, &cmd)?;
                if let Some((_, (device, inode))) =
                    cleanup_directory(db, workbench, id, current["directory"].as_str())?
                {
                    db.execute("INSERT INTO feed_collection_cleanup(collection_id,directory,device,inode) VALUES(?,?,?,?)",params![id,current["directory"].as_str(),device,inode]).map_err(|e| e.to_string())?;
                }
                let mut query = db.prepare("SELECT DISTINCT d.entry_id FROM feed_discoveries d WHERE d.collection_id=? AND NOT EXISTS (SELECT 1 FROM feed_discoveries other WHERE other.entry_id=d.entry_id AND other.collection_id IS NOT d.collection_id)").map_err(|e| e.to_string())?;
                let owned = query
                    .query_map([id], |row| row.get::<_, String>(0))
                    .map_err(|e| e.to_string())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?;
                drop(query);
                feed_entries::delete_entries(db, &owned)?;
                db.execute("DELETE FROM feed_discoveries WHERE collection_id=?", [id])
                    .map_err(|e| e.to_string())?;
                db.execute("UPDATE feed_entries SET body=json_remove(body,'$.answerOrigin') WHERE json_extract(body,'$.answerOrigin.collectionId')=?",[id]).map_err(|e| e.to_string())?;
                feed_entries::retire_receipts(db,"json_extract(input,'$.actor.collectionId')=? OR json_extract(input,'$.input.collectionId')=? OR json_extract(input,'$.input.id')=? OR json_extract(response,'$.collectionId')=? OR json_extract(response,'$.run.collectionId')=? OR json_extract(input,'$.input.runId') IN (SELECT id FROM feed_runs WHERE collection_id=?) OR json_extract(response,'$.runId') IN (SELECT id FROM feed_runs WHERE collection_id=?)",&[&id,&id,&id,&id,&id,&id,&id])?;
                for sql in ["DELETE FROM feed_source_failures WHERE run_id IN (SELECT id FROM feed_runs WHERE collection_id=?)","DELETE FROM feed_history WHERE collection_id=?","DELETE FROM feed_runs WHERE collection_id=?","DELETE FROM feed_collections WHERE id=?"] { db.execute(sql,[id]).map_err(|e| e.to_string())?; }
                bump(db)?;
                Ok(json!({"accepted":true}))
            })?;
            Ok(json!({}))
        }
        _ => Err("信息流集合命令尚未实现。".into()),
    }
}

fn collection_data_path(workbench: &Path, id: &str, directory: Option<&str>) -> PathBuf {
    match directory {
        Some(root) => Path::new(root).join(".mixcat/feed").join(id),
        None => workbench.join(".runtime/client/feed/collections").join(id),
    }
}

fn within(parent: &Path, child: &Path) -> bool {
    #[cfg(windows)]
    {
        Path::new(&child.to_string_lossy().replace('/', "\\").to_lowercase()).starts_with(
            Path::new(&parent.to_string_lossy().replace('/', "\\").to_lowercase()),
        )
    }
    #[cfg(not(windows))]
    {
        child.starts_with(parent)
    }
}

fn directory_identity(path: &Path) -> Result<(String, String), String> {
    crate::paths::check_root(path)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x02000000 | 0x00200000).share_mode(7);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() {
        return Err("采集数据路径不是应用创建的目录。".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok((meta.dev().to_string(), meta.ino().to_string()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        if meta.file_attributes() & 0x400 != 0 {
            return Err("采集数据路径不是应用创建的目录。".into());
        }
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        // Keep ownership of the directory handle throughout the identity query.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let info = unsafe { info.assume_init() };
        Ok((
            info.dwVolumeSerialNumber.to_string(),
            ((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)).to_string(),
        ))
    }
}

fn cleanup_directory(
    db: &Connection,
    workbench: &Path,
    id: &str,
    custom: Option<&str>,
) -> Result<Option<(PathBuf, (String, String))>, String> {
    let valid = id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        });
    if !valid {
        return Err("采集目录标识无效。".into());
    }
    crate::paths::check_root(workbench)?;
    let root = custom.map(Path::new).unwrap_or(workbench);
    crate::paths::check_root(root)?;
    let path = collection_data_path(workbench, id, custom);
    crate::paths::check_root(&path)?;
    let meta = match fs::symlink_metadata(&path) {
        Ok(value) => value,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    if !meta.is_dir() {
        return Err("采集数据路径不是应用创建的目录。".into());
    }
    let actual_root = directory(root)?;
    let actual_path = directory(&path)?;
    if actual_path == actual_root || !within(&actual_root, &actual_path) {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    for other in bodies(db,"SELECT body FROM feed_collections WHERE id<>? AND json_extract(body,'$.directory') IS NOT NULL",&[&id])? {
        if let Some(other) = other["directory"].as_str() {
            let other = Path::new(other);
            crate::paths::check_root(other)?;
            let other = if other.exists() { directory(other)? } else { other.to_path_buf() };
            if within(&actual_path,&other) { return Err("另一个采集任务正使用该目录，不能永久删除。".into()); }
        }
    }
    let identity = directory_identity(&actual_path)?;
    Ok(Some((actual_path, identity)))
}

/// Continue only previously confirmed cleanups, including records written by Node.
pub fn finish_cleanup(db: &Connection, workbench: &Path) -> Result<(), String> {
    let mut statement = db.prepare("SELECT collection_id,directory,device,inode FROM feed_collection_cleanup ORDER BY rowid").map_err(|e| e.to_string())?;
    let pending = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(statement);
    let mut failure = None;
    for (id, custom, device, inode) in pending {
        let result = (|| {
            if let Some((path, identity)) =
                cleanup_directory(db, workbench, &id, custom.as_deref())?
            {
                if identity != (device, inode) {
                    return Err("采集数据目录已被替换，无法确认归属。".into());
                }
                // remove_dir_all removes links inside the owned tree without following them.
                fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
            }
            db.execute(
                "DELETE FROM feed_collection_cleanup WHERE collection_id=?",
                [&id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(error) = result {
            failure.get_or_insert(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

fn deletion_input(cmd: &Value) -> Value {
    json!({"operation":"permanentlyDeleteFeedCollection","collectionId":cmd["collectionId"],"expectedRevision":cmd["expectedRevision"]})
}

fn verify_delete(db: &Connection, cmd: &Value) -> Result<Value, String> {
    let id = cmd["collectionId"].as_str().ok_or("采集编号无效。")?;
    let current = collection(db, id)?;
    if current["revision"] != cmd["expectedRevision"] {
        return Err("采集任务版本冲突。".into());
    }
    if bodies(
        db,
        "SELECT body FROM feed_runs WHERE collection_id=? ORDER BY seq",
        &[&id],
    )?
    .iter()
    .any(|run| {
        matches!(
            run["status"].as_str(),
            Some("starting" | "running" | "stopping" | "needs_reconciliation")
        ) || run["status"] == "steered" && run["dispatchState"] == "unknown"
    }) {
        return Err("删除前必须先安全停止并核对当前运行。".into());
    }
    Ok(current)
}

/// Read-only check before closing owned native handles; command rechecks in its transaction.
pub fn can_delete(db: &Connection, cmd: &Value) -> Result<(), String> {
    let cmd = validate(cmd)?;
    if cmd["type"] != "delete_feed_collection" {
        return Err("删除校验命令类型无效。".into());
    }
    if feed_entries::check_user_request(
        db,
        cmd["requestId"].as_str().unwrap(),
        &deletion_input(&cmd),
    )?
    .is_some()
    {
        return Ok(());
    }
    verify_delete(db, &cmd).map(|_| ())
}

#[cfg(test)]
mod tests;
