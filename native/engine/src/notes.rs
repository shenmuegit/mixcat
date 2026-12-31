use chrono::{DateTime, SecondsFormat, Utc};
use mixcat_engine::store::javascript_json;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    time::Duration,
};

const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn identifier(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        !text.is_empty()
            && text.len() <= 128
            && text
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

fn integer(value: &Value, minimum: i64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n >= minimum as f64 && n <= SAFE_INTEGER as f64 && n.fract() == 0.0)
}

use crate::session_model::js_trim as trimmed;

fn text(value: &Value, title: bool) -> Result<String, String> {
    let error = if title {
        "笔记标题不能为空且不能超过 200 个字符。"
    } else {
        "笔记正文必须是有效文本且不能超过 256 KiB。"
    };
    let value = value.as_str().ok_or(error)?;
    if value.contains('\0')
        || if title {
            trimmed(value).is_empty() || value.encode_utf16().count() > 200
        } else {
            value.len() > 262_144
        }
    {
        return Err(error.into());
    }
    Ok(if title { trimmed(value) } else { value }.into())
}

fn validate(input: &Value) -> Result<(), String> {
    let operation = input["operation"].as_str().unwrap_or("");
    let fields: &[&str] = match operation {
        "create" => &["id", "title", "body", "parentId", "beforeId"],
        "edit" => &["id", "title", "body"],
        "move" => &["id", "parentId", "beforeId"],
        "associate" => &["id", "targetId", "linked"],
        "delete" => &["id"],
        _ => return Err("笔记请求编号、操作或预期版本不正确。".into()),
    };
    let object = input
        .as_object()
        .ok_or("笔记请求编号、操作或预期版本不正确。")?;
    if !identifier(&input["request_id"]) || !integer(&input["expected_revision"], 0) {
        return Err("笔记请求编号、操作或预期版本不正确。".into());
    }
    if object.keys().any(|key| {
        !["request_id", "expected_revision", "operation"].contains(&key.as_str())
            && !fields.contains(&key.as_str())
    }) {
        return Err("笔记操作含不支持的字段。".into());
    }
    for key in ["id", "targetId", "parentId", "beforeId"] {
        if let Some(value) = input.get(key) {
            if !(value.is_null() && ["parentId", "beforeId"].contains(&key)) && !identifier(value) {
                return Err("笔记标识格式不正确。".into());
            }
        }
    }
    if operation != "create" && input.get("id").is_none() {
        return Err("笔记操作必须指定笔记。".into());
    }
    if operation == "edit" && input.get("title").is_none() && input.get("body").is_none() {
        return Err("请提供要修改的笔记标题或正文。".into());
    }
    if let Some(value) = input.get("title") {
        text(value, true)?;
    }
    if let Some(value) = input.get("body") {
        text(value, false)?;
    }
    Ok(())
}

fn fingerprint(input: &Value) -> String {
    let mut canonical = input.clone();
    canonical.sort_all_objects();
    format!(
        "sha256:{:x}",
        Sha256::digest(javascript_json(&canonical, false).as_bytes())
    )
}

fn stored_fingerprint(input: &str) -> Result<String, String> {
    if input.starts_with("sha256:") {
        Ok(input.into())
    } else {
        Ok(fingerprint(
            &serde_json::from_str(input).map_err(|error| error.to_string())?,
        ))
    }
}

fn timestamp(value: &Value) -> Option<i64> {
    let text = value.as_str()?;
    DateTime::parse_from_rfc3339(text)
        .or_else(|_| DateTime::parse_from_rfc2822(text))
        .ok()
        .map(|date| date.timestamp_millis())
}

fn read(db: &Connection) -> Result<Value, String> {
    let row: Option<(i64, i64, String)> = db
        .query_row(
            "SELECT schema_version,revision,body FROM notes_state WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((schema, revision, body)) = row else {
        return Ok(json!({"revision":0,"notes":[]}));
    };
    if schema != 1 || !(0..=SAFE_INTEGER).contains(&revision) {
        return Err("笔记数据版本不受支持。".into());
    }
    let notes: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
    let notes = notes.as_array().ok_or("笔记数据格式损坏。")?;
    let mut ids = HashMap::new();
    for note in notes {
        let related = note["relatedIds"].as_array().ok_or("笔记数据格式损坏。")?;
        let mut seen = HashSet::new();
        if !note.is_object()
            || !identifier(&note["id"])
            || ids.contains_key(note["id"].as_str().unwrap())
            || !integer(&note["order"], 0)
            || !integer(&note["revision"], 1)
            || related
                .iter()
                .any(|id| !id.is_string() || !seen.insert(id.as_str().unwrap()))
            || timestamp(&note["createdAt"]).is_none()
            || timestamp(&note["updatedAt"]).is_none()
            || note
                .get("deletedAt")
                .is_some_and(|date| timestamp(date).is_none())
        {
            return Err("笔记数据格式损坏。".into());
        }
        text(&note["title"], true)?;
        text(&note["body"], false)?;
        ids.insert(note["id"].as_str().unwrap(), note);
    }
    for note in notes {
        let parent = note.get("parentId").ok_or("笔记层级或关联数据损坏。")?;
        if !parent.is_null()
            && !parent
                .as_str()
                .and_then(|id| ids.get(id))
                .is_some_and(|parent| {
                    note.get("deletedAt").is_some() || parent.get("deletedAt").is_none()
                })
        {
            return Err("笔记层级或关联数据损坏。".into());
        }
        for id in note["relatedIds"].as_array().unwrap() {
            if id == &note["id"]
                || !ids.get(id.as_str().unwrap()).is_some_and(|other| {
                    other["relatedIds"]
                        .as_array()
                        .unwrap()
                        .contains(&note["id"])
                })
            {
                return Err("笔记层级或关联数据损坏。".into());
            }
        }
        let mut branch = HashSet::new();
        let mut current = Some(note);
        while let Some(note) = current {
            if !branch.insert(note["id"].as_str().unwrap()) {
                return Err("笔记层级包含循环。".into());
            }
            current = note["parentId"]
                .as_str()
                .and_then(|id| ids.get(id).copied());
        }
    }
    Ok(json!({"revision":revision,"notes":notes}))
}

fn live(note: &Value) -> bool {
    note.get("deletedAt").is_none()
}

fn id_order(left: &str, right: &str) -> std::cmp::Ordering {
    // Note identifiers are restricted to ASCII; match localeCompare's punctuation
    // and lowercase-first ordering rather than Rust's uppercase-first byte order.
    fn primary(byte: u8) -> u8 {
        match byte {
            b'_' => 0,
            b'-' => 1,
            b'0'..=b'9' => 2 + byte - b'0',
            _ => 12 + byte.to_ascii_lowercase() - b'a',
        }
    }
    left.bytes()
        .map(primary)
        .cmp(right.bytes().map(primary))
        .then_with(|| {
            left.bytes()
                .map(|byte| byte.is_ascii_uppercase())
                .cmp(right.bytes().map(|byte| byte.is_ascii_uppercase()))
        })
}

fn ordered(
    notes: &[Value],
    parent: &Value,
    exclude: Option<usize>,
    by_identity: bool,
) -> Vec<usize> {
    let mut indices = (0..notes.len())
        .filter(|index| {
            Some(*index) != exclude && notes[*index]["parentId"] == *parent && live(&notes[*index])
        })
        .collect::<Vec<_>>();
    indices.sort_by(|left, right| {
        notes[*left]["order"]
            .as_f64()
            .partial_cmp(&notes[*right]["order"].as_f64())
            .unwrap()
            .then_with(|| {
                if by_identity {
                    id_order(
                        notes[*left]["id"].as_str().unwrap(),
                        notes[*right]["id"].as_str().unwrap(),
                    )
                } else {
                    std::cmp::Ordering::Equal
                }
            })
    });
    indices
}

fn place(notes: &mut [Value], index: usize, parent: Value, before: &Value) -> Result<(), String> {
    let mut current = parent.clone();
    let mut seen = HashSet::new();
    while !current.is_null() {
        if current == notes[index]["id"] || !seen.insert(current.as_str().unwrap_or("").to_string())
        {
            return Err("笔记不能移入自身或后代，层级不能形成循环。".into());
        }
        current = notes
            .iter()
            .find(|note| note["id"] == current && live(note))
            .ok_or("父笔记不存在或已删除。")?["parentId"]
            .clone();
    }
    let mut siblings = ordered(notes, &parent, Some(index), true);
    let position = if before.is_null() {
        siblings.len()
    } else {
        siblings
            .iter()
            .position(|other| notes[*other]["id"] == *before)
            .ok_or("排序目标必须是其他有效的同级笔记。")?
    };
    let old_parent = notes[index]["parentId"].clone();
    notes[index]["parentId"] = parent.clone();
    siblings.insert(position, index);
    for (order, index) in siblings.into_iter().enumerate() {
        notes[index]["order"] = json!(order);
    }
    if old_parent != parent {
        for (order, index) in ordered(notes, &old_parent, None, true)
            .into_iter()
            .enumerate()
        {
            notes[index]["order"] = json!(order);
        }
    }
    Ok(())
}

fn mutate(db: &Connection, input: &Value) -> Result<Value, String> {
    let request = fingerprint(input);
    let previous: Option<(String, String)> = db
        .query_row(
            "SELECT request,note_id FROM note_receipts WHERE id=?",
            [input["request_id"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if let Some((previous, id)) = previous {
        if stored_fingerprint(&previous)? != request {
            return Err("同一笔记请求编号不能用于不同内容。".into());
        }
        return Ok(json!({"notes":read(db)?,"noteId":id}));
    }
    let snapshot = read(db)?;
    if snapshot["revision"].as_f64() != input["expected_revision"].as_f64() {
        return Err("笔记版本已变化，请刷新并核对编辑内容后重试。".into());
    }
    let mut notes = snapshot["notes"].as_array().unwrap().clone();
    let before = notes.clone();
    let millis = notes
        .iter()
        .filter_map(|note| timestamp(&note["updatedAt"]))
        .map(|time| time + 1)
        .fold(Utc::now().timestamp_millis(), i64::max);
    let at = DateTime::<Utc>::from_timestamp_millis(millis)
        .ok_or("笔记时间超出支持范围。")?
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let operation = input["operation"].as_str().unwrap();
    let id: String;
    if operation == "create" {
        id = input["id"]
            .as_str()
            .map(str::to_owned)
            .map(Ok)
            .unwrap_or_else(crate::registration::id)?;
        let receipt_exists = if input.get("id").is_some() {
            db.query_row(
                "SELECT 1 FROM note_receipts WHERE note_id=? LIMIT 1",
                [&id],
                |_| Ok(()),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .is_some()
        } else {
            false
        };
        if notes.iter().any(|note| note["id"] == id) || receipt_exists {
            return Err("笔记标识已存在，请刷新并核对编辑内容。".into());
        }
        let parent = input.get("parentId").cloned().unwrap_or(Value::Null);
        if !parent.is_null() && !notes.iter().any(|note| note["id"] == parent && live(note)) {
            return Err("父笔记不存在或已删除。".into());
        }
        let note = json!({"id":id,"title":text(input.get("title").unwrap_or(&json!("未命名笔记")),true)?,"body":text(input.get("body").unwrap_or(&json!("")),false)?,"parentId":parent,"order":notes.iter().filter(|note| note["parentId"] == parent && live(note)).count(),"relatedIds":[],"revision":1,"createdAt":at,"updatedAt":at});
        notes.push(note);
        let index = notes.len() - 1;
        place(&mut notes, index, parent, &input["beforeId"])?;
    } else {
        let index = notes
            .iter()
            .position(|note| note["id"] == input["id"] && live(note))
            .ok_or("笔记不存在或已删除。")?;
        id = notes[index]["id"].as_str().unwrap().to_string();
        match operation {
            "edit" => {
                if let Some(value) = input.get("title") {
                    notes[index]["title"] = json!(text(value, true)?);
                }
                if let Some(value) = input.get("body") {
                    notes[index]["body"] = json!(text(value, false)?);
                }
            }
            "move" => {
                let parent = input
                    .get("parentId")
                    .cloned()
                    .unwrap_or_else(|| notes[index]["parentId"].clone());
                place(&mut notes, index, parent, &input["beforeId"])?;
            }
            "associate" => {
                if input["targetId"] == notes[index]["id"] {
                    return Err("笔记不能关联自身。".into());
                }
                let target = notes
                    .iter()
                    .position(|note| {
                        note["id"] == input["targetId"] && (live(note) || input["linked"] == false)
                    })
                    .ok_or("关联目标不存在或已删除。")?;
                let linked = input["linked"]
                    .as_bool()
                    .ok_or("必须明确添加或移除笔记关联。")?;
                for (from, to) in [(index, target), (target, index)] {
                    let target_id = notes[to]["id"].clone();
                    let related = notes[from]["relatedIds"].as_array_mut().unwrap();
                    if linked {
                        if !related.contains(&target_id) {
                            related.push(target_id);
                        }
                        related.sort_by(|left, right| left.as_str().cmp(&right.as_str()));
                    } else {
                        related.retain(|id| id != &target_id);
                    }
                }
            }
            "delete" => {
                let parent = notes[index]["parentId"].clone();
                let mut removed = HashSet::from([id.clone()]);
                loop {
                    let previous = removed.len();
                    for note in &notes {
                        if note["parentId"]
                            .as_str()
                            .is_some_and(|id| removed.contains(id))
                        {
                            removed.insert(note["id"].as_str().unwrap().to_string());
                        }
                    }
                    if removed.len() == previous {
                        break;
                    }
                }
                notes.retain(|note| !removed.contains(note["id"].as_str().unwrap()));
                for note in &mut notes {
                    note["relatedIds"]
                        .as_array_mut()
                        .unwrap()
                        .retain(|id| !removed.contains(id.as_str().unwrap()));
                }
                for (order, index) in ordered(&notes, &parent, None, false)
                    .into_iter()
                    .enumerate()
                {
                    notes[index]["order"] = json!(order);
                }
                for id in removed {
                    let mut statement = db.prepare("SELECT id,request FROM note_receipts WHERE note_id=? AND request NOT LIKE 'sha256:%'").map_err(|error| error.to_string())?;
                    let receipts = statement
                        .query_map([id], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                        })
                        .map_err(|error| error.to_string())?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|error| error.to_string())?;
                    for (key, request) in receipts {
                        db.execute(
                            "UPDATE note_receipts SET request=? WHERE id=?",
                            params![stored_fingerprint(&request)?, key],
                        )
                        .map_err(|error| error.to_string())?;
                    }
                }
            }
            _ => return Err("不支持的笔记操作。".into()),
        }
    }
    for note in &mut notes {
        if let Some(original) = before.iter().find(|original| original["id"] == note["id"]) {
            if original != note {
                note["revision"] = json!(note["revision"].as_f64().unwrap() as i64 + 1);
                note["updatedAt"] = json!(at);
            }
        }
    }
    let revision = snapshot["revision"].as_i64().unwrap() + 1;
    db.execute("INSERT INTO notes_state VALUES(1,1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body=excluded.body", params![revision,javascript_json(&json!(notes),false)]).map_err(|error| error.to_string())?;
    db.execute(
        "INSERT INTO note_receipts VALUES(?,?,?)",
        params![input["request_id"].as_str().unwrap(), request, id],
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({"notes":{"revision":revision,"notes":notes},"noteId":id}))
}

pub fn command(workbench: &Path, command: &Value) -> Result<Value, String> {
    crate::paths::check_root(workbench)?;
    if !workbench.is_dir() {
        return Err("项目目录不可用。".into());
    }
    let directory = workbench.join(".mixcat/notes");
    crate::paths::check_path(&directory)?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    crate::paths::check_path(&directory)?;
    let path = directory.join("notes.sqlite");
    crate::files::database_paths(&path, false)?;
    let mut db = Connection::open(&path).map_err(|error| error.to_string())?;
    db.busy_timeout(Duration::from_millis(3000))
        .map_err(|error| error.to_string())?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS notes_state (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS note_receipts (id TEXT PRIMARY KEY, request TEXT NOT NULL, note_id TEXT NOT NULL); CREATE INDEX IF NOT EXISTS note_receipts_note_id ON note_receipts(note_id);").map_err(|error| error.to_string())?;
    match command["type"].as_str() {
        Some("get_notes") => Ok(json!({"notes":read(&db)?})),
        Some("update_note") => {
            validate(&command["input"])?;
            let transaction = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| error.to_string())?;
            let reply = mutate(&transaction, &command["input"])?;
            transaction.commit().map_err(|error| error.to_string())?;
            Ok(reply)
        }
        _ => Err("不支持的笔记命令。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, path::PathBuf};

    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/libraries-fixtures")
            .join(format!(
                "notes-{}-{}",
                std::process::id(),
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        crate::paths::check_root(&path).unwrap();
        path
    }

    fn oracle(mode: &str, root: &Path) -> Value {
        crate::test_records::run("notes", mode, root)
    }

    fn without_times(value: &Value) -> Value {
        match value {
            Value::Array(items) => Value::Array(items.iter().map(without_times).collect()),
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| {
                        (
                            key.clone(),
                            if ["createdAt", "updatedAt"].contains(&key.as_str()) {
                                json!("timestamp")
                            } else {
                                without_times(value)
                            },
                        )
                    })
                    .collect(),
            ),
            _ => value.clone(),
        }
    }

    #[test]
    fn notes_commands_match_typescript_success_rejection_replay_and_legacy_reopen() {
        let fixture = fixture();
        let expected = oracle("seed", &fixture);
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        assert_eq!(
            command(root, &json!({"type":"get_notes"})).unwrap(),
            expected["initial"]
        );
        for step in expected["steps"].as_array().unwrap() {
            let result = command(root, &step["command"]);
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{}", step["command"]);
            } else {
                assert_eq!(
                    without_times(&result.unwrap()),
                    without_times(&step["reply"]),
                    "{}",
                    step["command"]
                );
            }
            assert_eq!(
                without_times(&command(root, &json!({"type":"get_notes"})).unwrap()),
                without_times(&step["state"])
            );
        }
        let final_state = command(root, &json!({"type":"get_notes"})).unwrap();
        assert_eq!(
            without_times(&final_state),
            without_times(&expected["steps"].as_array().unwrap().last().unwrap()["state"])
        );
    }

    #[test]
    fn legacy_siblings_with_equal_orders_keep_typescript_locale_order_when_a_note_is_added() {
        let fixture = fixture();
        let expected = oracle("ordering", &fixture);
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let result = command(
            root,
            &json!({"type":"update_note","input":expected["input"]}),
        )
        .unwrap();
        assert_eq!(without_times(&result), without_times(&expected["reply"]));
    }

    #[test]
    fn note_receipt_failure_rolls_back_deletion_and_legacy_replays_cannot_resurrect_content() {
        let root = fixture();
        let create = json!({"type":"update_note","input":{"request_id":"create","operation":"create","expected_revision":0,"id":"parent","body":"private original"}});
        command(&root, &create).unwrap();
        command(&root, &json!({"type":"update_note","input":{"request_id":"child","operation":"create","expected_revision":1,"id":"child","parentId":"parent"}})).unwrap();
        let before = command(&root, &json!({"type":"get_notes"})).unwrap();
        let db = Connection::open(root.join(".mixcat/notes/notes.sqlite")).unwrap();
        db.execute(
            "UPDATE note_receipts SET request=? WHERE id='create'",
            [javascript_json(&create["input"], false)],
        )
        .unwrap();
        db.execute_batch("CREATE TRIGGER reject_receipt BEFORE INSERT ON note_receipts BEGIN SELECT RAISE(FAIL,'injected receipt failure'); END;").unwrap();
        let remove = json!({"type":"update_note","input":{"request_id":"delete","operation":"delete","expected_revision":2,"id":"parent"}});
        assert!(command(&root, &remove)
            .unwrap_err()
            .contains("injected receipt failure"));
        assert_eq!(
            command(&root, &json!({"type":"get_notes"})).unwrap(),
            before
        );
        db.execute_batch("DROP TRIGGER reject_receipt;").unwrap();
        drop(db);
        let removed = command(&root, &remove).unwrap();
        assert_eq!(removed["notes"]["notes"], json!([]));
        assert_eq!(command(&root, &create).unwrap()["notes"], removed["notes"]);
        let db = Connection::open(root.join(".mixcat/notes/notes.sqlite")).unwrap();
        let request: String = db
            .query_row(
                "SELECT request FROM note_receipts WHERE id='create'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(request.starts_with("sha256:"));
        assert!(!request.contains("private original"));
    }

    #[test]
    fn legacy_soft_deleted_notes_remain_readable_and_associations_can_be_removed() {
        let root = fixture();
        for (index, id) in ["active", "legacy"].iter().enumerate() {
            command(&root, &json!({"type":"update_note","input":{"request_id":id,"operation":"create","expected_revision":index,"id":id,"body":"historic"}})).unwrap();
        }
        command(&root, &json!({"type":"update_note","input":{"request_id":"link","operation":"associate","expected_revision":2,"id":"active","targetId":"legacy","linked":true}})).unwrap();
        let mut state = command(&root, &json!({"type":"get_notes"})).unwrap();
        state["notes"]["notes"][1]["deletedAt"] = json!("2026-01-01T00:00:00.000Z");
        let db = Connection::open(root.join(".mixcat/notes/notes.sqlite")).unwrap();
        db.execute(
            "UPDATE notes_state SET body=?",
            [javascript_json(&state["notes"]["notes"], false)],
        )
        .unwrap();
        drop(db);
        assert_eq!(command(&root, &json!({"type":"get_notes"})).unwrap(), state);
        let unlinked = command(&root, &json!({"type":"update_note","input":{"request_id":"unlink","operation":"associate","expected_revision":3,"id":"active","targetId":"legacy","linked":false}})).unwrap();
        assert_eq!(unlinked["notes"]["notes"][1]["relatedIds"], json!([]));
        assert_eq!(unlinked["notes"]["notes"][1]["body"], "historic");
        assert!(command(&root, &json!({"type":"update_note","input":{"request_id":"restore","operation":"restore","expected_revision":4,"id":"legacy"}})).is_err());
        assert_eq!(
            command(&root, &json!({"type":"get_notes"})).unwrap()["notes"],
            unlinked["notes"]
        );
    }

    #[test]
    fn notes_validate_identity_text_fields_and_database_links_before_mutating() {
        let root = fixture();
        let created = command(&root, &json!({"type":"update_note","input":{"request_id":"new","operation":"create","expected_revision":0,"title":"New"}})).unwrap();
        assert!(identifier(&created["noteId"]));
        let before = command(&root, &json!({"type":"get_notes"})).unwrap();
        let invalid = [
            json!({"operation":"create","title":" "}),
            json!({"operation":"create","id":"../escape"}),
            json!({"operation":"create","body":null}),
            json!({"operation":"create","body":"x".repeat(262145)}),
            json!({"operation":"create","title":"🐱".repeat(101)}),
            json!({"operation":"create","body":"a\0b"}),
            json!({"operation":"edit","id":created["noteId"]}),
            json!({"operation":"delete","id":created["noteId"],"body":"unsupported"}),
        ];
        for (index, mut input) in invalid.into_iter().enumerate() {
            input["request_id"] = json!(format!("invalid-{index}"));
            input["expected_revision"] = json!(1);
            assert!(command(&root, &json!({"type":"update_note","input":input})).is_err());
            assert_eq!(
                command(&root, &json!({"type":"get_notes"})).unwrap(),
                before
            );
        }
        let linked = fixture();
        fs::create_dir_all(linked.join(".mixcat/notes")).unwrap();
        fs::write(linked.join("protected"), b"protected bytes").unwrap();
        fs::hard_link(
            linked.join("protected"),
            linked.join(".mixcat/notes/notes.sqlite"),
        )
        .unwrap();
        assert!(command(&linked, &json!({"type":"get_notes"})).is_err());
        assert_eq!(
            fs::read(linked.join("protected")).unwrap(),
            b"protected bytes"
        );
    }
}
