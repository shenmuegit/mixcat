use chrono::{DateTime, SecondsFormat, Utc};
use mixcat_engine::store::javascript_json;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, time::Duration};

const SCENE_LIMIT: usize = 64 * 1024 * 1024;
const LIBRARY_LIMIT: usize = 8 * 1024 * 1024;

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
        .is_some_and(|n| n >= minimum as f64 && n <= 9_007_199_254_740_991.0 && n.fract() == 0.0)
}

use crate::session_model::js_trim as trimmed;

fn elements(value: &Value) -> bool {
    value.as_array().is_some_and(|items| {
        items.iter().all(|item| {
            item.is_object()
                && identifier(&item["id"])
                && item["type"].is_string()
                && ["x", "y", "width", "height"].iter().all(|key| {
                    item.get(key)
                        .is_none_or(|value| value.as_f64().is_some_and(f64::is_finite))
                })
        })
    })
}

fn base64_characters(text: &str) -> bool {
    let data = text.trim_end_matches('=');
    text.len() - data.len() <= 2
        && data
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
}

fn sorted(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        Value::Object(fields) => {
            let mut entries = fields.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            Value::Object(
                entries
                    .into_iter()
                    .map(|(key, value)| (key.clone(), sorted(value)))
                    .collect(),
            )
        }
        _ => value.clone(),
    }
}

fn validate(input: &Value) -> Result<String, String> {
    let fields: &[&str] = match input["operation"].as_str() {
        Some("list" | "get_library") => &[],
        Some("read") => &["id"],
        Some("create") => &["requestId", "name"],
        Some("save") => &["requestId", "id", "expectedRevision", "scene"],
        Some("rename") => &["requestId", "id", "expectedRevision", "name"],
        Some("delete") => &["requestId", "id", "expectedRevision"],
        Some("save_library") => &["requestId", "expectedRevision", "items"],
        _ => return Err("画布操作或字段不正确。".into()),
    };
    let object = input.as_object().ok_or("画布操作或字段不正确。")?;
    if object
        .keys()
        .any(|key| key != "operation" && !fields.contains(&key.as_str()))
    {
        return Err("画布操作或字段不正确。".into());
    }
    if ["id", "requestId"]
        .iter()
        .any(|key| input.get(key).is_some_and(|value| !identifier(value)))
    {
        return Err("画布标识或请求编号不正确。".into());
    }
    if fields
        .iter()
        .any(|field| *field != "name" && input.get(field).is_none())
    {
        return Err("画布操作缺少必要字段。".into());
    }
    if input.get("expectedRevision").is_some_and(|value| {
        !integer(
            value,
            if input["operation"] == "save_library" {
                0
            } else {
                1
            },
        )
    }) {
        return Err("画布预期版本不正确。".into());
    }
    if input.get("name").is_some_and(|value| {
        !value.as_str().is_some_and(|name| {
            !trimmed(name).is_empty()
                && name.encode_utf16().count() <= 200
                && !name.chars().any(|c| c <= '\u{1f}')
        })
    }) || input["operation"] == "rename" && input.get("name").is_none()
    {
        return Err("画布名称不能为空且不能超过 200 字。".into());
    }
    if input["operation"] == "save" {
        let scene = &input["scene"];
        if !scene.is_object()
            || !elements(&scene["elements"])
            || !scene["appState"].is_object()
            || !scene["files"].is_object()
        {
            return Err("画布场景格式不正确。".into());
        }
        for (id, file) in scene["files"].as_object().unwrap() {
            let valid = identifier(&json!(id))
                && file.is_object()
                && file["id"] == *id
                && file["mimeType"].as_str().is_some_and(|mime| {
                    mime.get(..6)
                        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
                        && mime.len() > 6
                        && mime[6..]
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c))
                })
                && file["dataURL"].as_str().is_some_and(|data| {
                    data.strip_prefix(&format!(
                        "data:{};base64,",
                        file["mimeType"].as_str().unwrap()
                    ))
                    .is_some_and(base64_characters)
                });
            if !valid {
                return Err("画布图片格式不正确。".into());
            }
        }
        if javascript_json(scene, false).len() > SCENE_LIMIT {
            return Err("画布场景超过 64 MiB。".into());
        }
    }
    if input["operation"] == "save_library" {
        let valid = input["items"].as_array().is_some_and(|items| {
            items.iter().all(|item| {
                item.is_object()
                    && identifier(&item["id"])
                    && matches!(item["status"].as_str(), Some("published" | "unpublished"))
                    && item["created"].as_f64().is_some_and(f64::is_finite)
                    && elements(&item["elements"])
            })
        });
        if !valid || javascript_json(&input["items"], false).len() > LIBRARY_LIMIT {
            return Err("素材库格式不正确或超过 8 MiB。".into());
        }
    }
    Ok(javascript_json(&sorted(input), false))
}

fn read(db: &Connection, id: &str) -> Result<Value, String> {
    let canvas: Option<Value> = db.query_row("SELECT id,name,revision,createdAt,updatedAt,scene FROM canvases WHERE id=?", [id], |row| {
        Ok(json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"revision":row.get::<_,i64>(2)?,"createdAt":row.get::<_,String>(3)?,"updatedAt":row.get::<_,String>(4)?,"scene":row.get::<_,String>(5)?}))
    }).optional().map_err(|error| error.to_string())?;
    let mut canvas = canvas.ok_or("画布不存在或已删除。")?;
    canvas["scene"] = serde_json::from_str(canvas["scene"].as_str().unwrap())
        .map_err(|error| error.to_string())?;
    validate(
        &json!({"operation":"save","requestId":"read","id":canvas["id"],"expectedRevision":canvas["revision"],"scene":canvas["scene"]}),
    )?;
    validate(
        &json!({"operation":"rename","requestId":"read","id":canvas["id"],"expectedRevision":canvas["revision"],"name":canvas["name"]}),
    )?;
    if ["createdAt", "updatedAt"].iter().any(|key| {
        !canvas[key].as_str().is_some_and(|date| {
            DateTime::parse_from_rfc3339(date)
                .or_else(|_| DateTime::parse_from_rfc2822(date))
                .is_ok()
        })
    }) {
        return Err("画布时间数据损坏。".into());
    }
    Ok(canvas)
}

fn live_scene(scene: &Value) -> Value {
    let mut result = scene.clone();
    result["elements"]
        .as_array_mut()
        .unwrap()
        .retain(|element| element["isDeleted"] != true);
    let mut files = scene["files"].as_object().unwrap().clone();
    files.retain(|id, _| {
        let id = json!(id);
        !scene["elements"]
            .as_array()
            .unwrap()
            .iter()
            .any(|element| element["isDeleted"] == true && element["fileId"] == id)
            || result["elements"]
                .as_array()
                .unwrap()
                .iter()
                .any(|element| element["fileId"] == id)
    });
    result["files"] = Value::Object(files);
    result
}

fn mutate(db: &Connection, input: &Value) -> Result<Value, String> {
    match input["operation"].as_str().unwrap() {
        "create" => {
            let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
            let id = crate::registration::id()?;
            let name = input["name"].as_str().map(trimmed).unwrap_or("未命名画布");
            let scene = json!({"elements":[],"appState":{},"files":{}});
            db.execute(
                "INSERT INTO canvases VALUES(?,?,?,?,?,?)",
                params![id, name, 1, at, at, javascript_json(&scene, false)],
            )
            .map_err(|error| error.to_string())?;
            Ok(
                json!({"canvas":{"id":id,"name":name,"revision":1,"createdAt":at,"updatedAt":at,"scene":scene}}),
            )
        }
        "save_library" => {
            let current = db
                .query_row(
                    "SELECT revision FROM canvas_library WHERE id=1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(|error| error.to_string())?
                .unwrap_or(0);
            if input["expectedRevision"].as_f64() != Some(current as f64) {
                return Err("素材库版本已变化，请先处理冲突。".into());
            }
            let revision = current + 1;
            db.execute("INSERT INTO canvas_library VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body=excluded.body", params![revision,javascript_json(&input["items"],false)]).map_err(|error| error.to_string())?;
            Ok(json!({"libraryRevision":revision}))
        }
        operation => {
            let mut canvas = read(db, input["id"].as_str().unwrap())?;
            if canvas["revision"].as_f64() != input["expectedRevision"].as_f64() {
                return Err("画布版本已变化，请先处理冲突。".into());
            }
            if operation == "delete" {
                db.execute(
                    "DELETE FROM canvases WHERE id=?",
                    [input["id"].as_str().unwrap()],
                )
                .map_err(|error| error.to_string())?;
                return Ok(json!({"deletedId":input["id"]}));
            }
            if operation == "rename" {
                canvas["name"] = json!(trimmed(input["name"].as_str().unwrap()));
            }
            canvas["revision"] = json!(canvas["revision"].as_i64().unwrap() + 1);
            canvas["updatedAt"] = json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
            let scene = live_scene(if operation == "save" {
                &input["scene"]
            } else {
                &canvas["scene"]
            });
            canvas.as_object_mut().unwrap().remove("scene");
            db.execute(
                "UPDATE canvases SET name=?,revision=?,updatedAt=?,scene=? WHERE id=?",
                params![
                    canvas["name"].as_str().unwrap(),
                    canvas["revision"].as_i64().unwrap(),
                    canvas["updatedAt"].as_str().unwrap(),
                    javascript_json(&scene, false),
                    input["id"].as_str().unwrap()
                ],
            )
            .map_err(|error| error.to_string())?;
            Ok(json!({"saved":canvas}))
        }
    }
}

pub fn command(workbench: &Path, input: &Value) -> Result<Value, String> {
    crate::paths::check_root(workbench)?;
    if !workbench.is_dir() {
        return Err("项目目录不可用。".into());
    }
    let directory = workbench.join(".mixcat/canvases");
    crate::paths::check_path(&directory)?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    crate::paths::check_path(&directory)?;
    let path = directory.join("canvases.sqlite");
    crate::files::database_paths(&path, false)?;
    let mut db = Connection::open(&path).map_err(|error| error.to_string())?;
    db.busy_timeout(Duration::from_millis(3000))
        .map_err(|error| error.to_string())?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS canvases (id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL,createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,scene TEXT NOT NULL); CREATE TABLE IF NOT EXISTS canvas_receipts (id TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL); CREATE TABLE IF NOT EXISTS canvas_library (id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,body TEXT NOT NULL);").map_err(|error| error.to_string())?;
    let serialized = match validate(input) {
        Ok(serialized) => serialized,
        Err(error) if matches!(input["operation"].as_str(), Some("save" | "save_library")) => {
            return Ok(json!({"rejected":error}))
        }
        Err(error) => return Err(error),
    };
    match input["operation"].as_str().unwrap() {
        "list" => {
            let mut statement = db.prepare("SELECT id,name,revision,createdAt,updatedAt FROM canvases ORDER BY updatedAt DESC,id").map_err(|error| error.to_string())?;
            let canvases = statement.query_map([], |row| Ok(json!({"id":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,"revision":row.get::<_,i64>(2)?,"createdAt":row.get::<_,String>(3)?,"updatedAt":row.get::<_,String>(4)?}))).map_err(|error| error.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|error| error.to_string())?;
            Ok(json!({"canvases":canvases}))
        }
        "read" => Ok(json!({"canvas":read(&db,input["id"].as_str().unwrap())?})),
        "get_library" => {
            let row = db
                .query_row(
                    "SELECT revision,body FROM canvas_library WHERE id=1",
                    [],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let library = match row {
                Some((revision, body)) => {
                    json!({"revision":revision,"items":serde_json::from_str::<Value>(&body).map_err(|error| error.to_string())?})
                }
                None => json!({"revision":0,"items":[]}),
            };
            validate(
                &json!({"operation":"save_library","requestId":"read","expectedRevision":library["revision"],"items":library["items"]}),
            )?;
            Ok(json!({"library":library}))
        }
        _ => {
            let hash = format!("{:x}", Sha256::digest(serialized.as_bytes()));
            let transaction = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| error.to_string())?;
            let receipt = transaction
                .query_row(
                    "SELECT hash,result FROM canvas_receipts WHERE id=?",
                    [input["requestId"].as_str().unwrap()],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let result = if let Some((previous, result)) = receipt {
                if previous != hash {
                    return Err("同一请求编号不能用于不同内容。".into());
                }
                serde_json::from_str(&result).map_err(|error| error.to_string())?
            } else {
                let result = mutate(&transaction, input)?;
                transaction
                    .execute(
                        "INSERT INTO canvas_receipts VALUES(?,?,?)",
                        params![
                            input["requestId"].as_str().unwrap(),
                            hash,
                            javascript_json(&result, false)
                        ],
                    )
                    .map_err(|error| error.to_string())?;
                result
            };
            transaction.commit().map_err(|error| error.to_string())?;
            Ok(result)
        }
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
                "canvases-{}-{}",
                std::process::id(),
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        crate::paths::check_root(&path).unwrap();
        path
    }

    fn oracle(mode: &str, root: &Path) -> Value {
        crate::test_records::run("canvases", mode, root)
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
    fn canvas_commands_match_typescript_receipts_conflicts_scenes_library_and_desktop_rejections() {
        let fixture = fixture();
        let expected = oracle("seed", &fixture);
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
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
            let mut state = command(root, &json!({"operation":"list"})).unwrap();
            state.as_object_mut().unwrap().extend(
                command(root, &json!({"operation":"get_library"}))
                    .unwrap()
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            assert_eq!(without_times(&state), without_times(&step["state"]));
        }
        let mut state = command(root, &json!({"operation":"list"})).unwrap();
        state.as_object_mut().unwrap().extend(
            command(root, &json!({"operation":"get_library"}))
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
        );
        assert_eq!(
            without_times(&state),
            without_times(&expected["steps"].as_array().unwrap().last().unwrap()["state"])
        );
    }

    #[test]
    fn a_new_canvas_has_an_independent_identity_and_replays_after_reopen() {
        let root = fixture();
        let input = json!({"operation":"create","requestId":"new","name":" 新画布 "});
        let created = command(&root, &input).unwrap();
        assert_eq!(created["canvas"]["name"], "新画布");
        assert_eq!(created["canvas"]["revision"], 1);
        assert_eq!(
            created["canvas"]["scene"],
            json!({"elements":[],"appState":{},"files":{}})
        );
        assert_eq!(command(&root, &input).unwrap(), created);
        assert_eq!(
            command(
                &root,
                &json!({"operation":"read","id":created["canvas"]["id"]})
            )
            .unwrap(),
            created
        );
    }

    #[test]
    fn canvas_receipt_failure_rolls_back_scene_changes_and_exact_retries_commit_once() {
        let root = fixture();
        let canvas = command(&root, &json!({"operation":"create","requestId":"new"})).unwrap()
            ["canvas"]
            .clone();
        let input = json!({"operation":"save","requestId":"save","id":canvas["id"],"expectedRevision":1,"scene":{"elements":[{"id":"live","type":"rectangle","x":1,"width":20},{"id":"deleted","type":"image","isDeleted":true,"fileId":"gone"}],"appState":{"theme":"dark"},"files":{"gone":{"id":"gone","mimeType":"image/png","dataURL":"data:image/png;base64,iVBORw0KGgo="}}}});
        let db = Connection::open(root.join(".mixcat/canvases/canvases.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER reject_receipt BEFORE INSERT ON canvas_receipts BEGIN SELECT RAISE(FAIL,'injected canvas receipt failure'); END;").unwrap();
        assert!(command(&root, &input)
            .unwrap_err()
            .contains("injected canvas receipt failure"));
        assert_eq!(
            command(&root, &json!({"operation":"read","id":canvas["id"]})).unwrap()["canvas"],
            canvas
        );
        db.execute_batch("DROP TRIGGER reject_receipt;").unwrap();
        drop(db);
        let saved = command(&root, &input).unwrap();
        assert_eq!(saved["saved"]["revision"], 2);
        assert_eq!(command(&root, &input).unwrap(), saved);
        let current = command(&root, &json!({"operation":"read","id":canvas["id"]})).unwrap();
        assert_eq!(
            current["canvas"]["scene"],
            json!({"elements":[{"id":"live","type":"rectangle","x":1,"width":20}],"appState":{"theme":"dark"},"files":{}})
        );
    }

    #[test]
    fn desktop_payload_limits_reject_unsaved_scenes_and_libraries_without_a_revision_change() {
        let root = fixture();
        let canvas = command(&root, &json!({"operation":"create","requestId":"new"})).unwrap()
            ["canvas"]
            .clone();
        let reply = command(&root, &json!({"operation":"save","requestId":"large-scene","id":canvas["id"],"expectedRevision":1,"scene":{"elements":[],"appState":{"content":"x".repeat(SCENE_LIMIT)},"files":{}}})).unwrap();
        assert_eq!(reply, json!({"rejected":"画布场景超过 64 MiB。"}));
        let reply = command(&root, &json!({"operation":"save_library","requestId":"large-library","expectedRevision":0,"items":[{"id":"item","status":"unpublished","created":1,"elements":[],"name":"x".repeat(LIBRARY_LIMIT)}]})).unwrap();
        assert_eq!(reply, json!({"rejected":"素材库格式不正确或超过 8 MiB。"}));
        assert_eq!(
            command(&root, &json!({"operation":"read","id":canvas["id"]})).unwrap()["canvas"],
            canvas
        );
        assert_eq!(
            command(&root, &json!({"operation":"get_library"})).unwrap(),
            json!({"library":{"revision":0,"items":[]}})
        );
    }

    #[test]
    fn canvas_database_and_sidecars_refuse_hard_links() {
        for file in [
            "canvases.sqlite",
            "canvases.sqlite-wal",
            "canvases.sqlite-shm",
            "canvases.sqlite-journal",
        ] {
            let root = fixture();
            fs::create_dir_all(root.join(".mixcat/canvases")).unwrap();
            fs::write(root.join("protected"), b"protected bytes").unwrap();
            fs::hard_link(
                root.join("protected"),
                root.join(".mixcat/canvases").join(file),
            )
            .unwrap();
            assert!(command(&root, &json!({"operation":"list"})).is_err());
            assert_eq!(
                fs::read(root.join("protected")).unwrap(),
                b"protected bytes"
            );
        }
    }
}
