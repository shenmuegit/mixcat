use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Component, Path},
};
pub fn receipts(
    root: &Path,
    project: &str,
    task: &Value,
    previous: &[String],
) -> Result<Value, String> {
    let path = root.join(".mixcat/comfy/state.sqlite");
    check(&path)?;
    let db =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_secs(3))
        .map_err(|e| e.to_string())?;
    let owner: String = db
        .query_row("SELECT project_id FROM metadata WHERE id=1", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    if owner != project {
        return Err("原生验收回执属于其他项目。".into());
    }
    let mut statement = db
        .prepare("SELECT request_id,kind,body,intent FROM operations")
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut edits = Vec::new();
    let mut runs = Vec::new();
    let mut ids = Vec::new();
    for row in rows {
        let (id, kind, body, intent) = row.map_err(|e| e.to_string())?;
        ids.push(id.clone());
        if previous.contains(&id) {
            continue;
        }
        let receipt: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        if receipt["status"] != "committed" {
            continue;
        }
        if kind == "edit" {
            let result = &receipt["result"];
            if result["requestId"] != id || result["observation"]["projectId"] != project {
                return Err("原生编辑回执身份不正确。".into());
            }
            for key in ["beforeVersionId", "afterVersionId"] {
                let version = result[key]
                    .as_str()
                    .filter(|s| {
                        s.len() == 64
                            && s.bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    })
                    .ok_or("原生编辑版本回执不正确。")?;
                let file = root
                    .join(".mixcat/comfy/workflows")
                    .join(format!("{version}.json"));
                check(&file)?;
                if format!(
                    "{:x}",
                    Sha256::digest(fs::read(file).map_err(|e| e.to_string())?)
                ) != version
                {
                    return Err("原生编辑版本文件与回执不一致。".into());
                }
            }
            let mut edit = receipt;
            edit["intent"] = intent
                .as_deref()
                .map(serde_json::from_str::<Value>)
                .transpose()
                .map_err(|e| e.to_string())?
                .unwrap_or(Value::Null);
            edits.push(edit);
        } else if kind == "run" {
            let intent: Value = serde_json::from_str(&intent.ok_or("原生提交缺少持久受理意图。")?)
                .map_err(|e| e.to_string())?;
            let actor = &intent["actor"];
            if actor["kind"] == "codex"
                && actor["sessionId"] == "comfy-assistant"
                && actor["nativeThreadId"] == task["nativeThreadId"]
                && actor["turnId"] == task["turnId"]
                && actor["callId"].as_str().is_some_and(|s| !s.is_empty())
            {
                if receipt["result"]["id"] != intent["runId"]
                    || receipt["result"]["requestId"] != id
                    || receipt["result"]["promptId"] != intent["payload"]["prompt_id"]
                {
                    return Err("原生提交回执与持久受理意图不一致。".into());
                }
                runs.push(json!({"receipt":receipt,"submission":intent}));
            }
        }
    }
    if edits.is_empty() || runs.len() != 1 {
        return Err("模型回合必须有已提交图编辑及同 thread/turn 的唯一原生运行回执。".into());
    }
    Ok(json!({"edits":edits,"run":runs[0],"operationIds":ids}))
}
pub fn image(
    root: &Path,
    run: &Value,
    width: u32,
    height: u32,
    secret: &str,
) -> Result<Value, String> {
    if run["status"] != "succeeded"
        || run["assets"].as_array().map(Vec::len) != Some(1)
        || run["recoveredAssets"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    {
        return Err("原生图像运行未返回唯一成功结果。".into());
    }
    let artifact = &run["assets"][0];
    let relative = Path::new(
        artifact["relativePath"]
            .as_str()
            .ok_or("原生结果路径不正确。")?,
    );
    if relative.is_absolute()
        || relative
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::Prefix(_)))
    {
        return Err("原生结果不在项目内。".into());
    }
    let path = root.join(relative);
    check(&path)?;
    let size = fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if size > 8 * 1024 * 1024 {
        return Err("原生图像结果超过验收限制。".into());
    }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() < 24
        || &bytes[..8] != b"\x89PNG\r\n\x1a\n"
        || u32::from_be_bytes(bytes[16..20].try_into().unwrap()) != width
        || u32::from_be_bytes(bytes[20..24].try_into().unwrap()) != height
        || artifact["bytes"] != bytes.len()
        || artifact["sha256"] != format!("{:x}", Sha256::digest(&bytes))
        || !secret.is_empty()
            && bytes
                .windows(secret.len())
                .any(|window| window == secret.as_bytes())
    {
        return Err("原生图像尺寸、哈希、大小或凭据隔离验收失败。".into());
    }
    Ok(json!({"run":run,"width":width,"height":height}))
}
pub fn operation_ids(root: &Path) -> Result<Vec<String>, String> {
    let path = root.join(".mixcat/comfy/state.sqlite");
    check(&path)?;
    let db =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
    let mut statement = db
        .prepare("SELECT request_id FROM operations")
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}
pub fn raw_image(root: &Path, run_id: &str) -> Result<Value, String> {
    let path = root.join(".mixcat/comfy/state.sqlite");
    check(&path)?;
    let db =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
    let mut statement = db
        .prepare("SELECT body FROM provider_jobs WHERE run_id=?")
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([run_id], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut found = None;
    for row in rows {
        let value: Value =
            serde_json::from_str(&row.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        if value["input"]["kind"] == "image" {
            if found.is_some() {
                return Err("模型回合有多个供应商图像作业。".into());
            }
            found = value["assets"]
                .as_array()
                .filter(|assets| assets.len() == 1)
                .map(|assets| assets[0].clone());
        }
    }
    found.ok_or_else(|| "模型回合没有唯一供应商原图。".into())
}
pub fn dimensions(graph: &Value) -> Option<(u32, u32)> {
    let node = graph["workflow"]["nodes"]
        .as_array()?
        .iter()
        .find(|node| node["type"] == "ImageScale")?;
    Some((
        u32::try_from(node["widgets_values"][1].as_u64()?).ok()?,
        u32::try_from(node["widgets_values"][2].as_u64()?).ok()?,
    ))
}
pub fn task(state: &Value, id: &str) -> Result<Option<Value>, String> {
    if state["requests"]
        .as_array()
        .is_some_and(|requests| !requests.is_empty())
    {
        return Err(
            "Native approval requires a controller; proof cannot approve it automatically.".into(),
        );
    }
    let task = state["tasks"]
        .as_array()
        .and_then(|tasks| tasks.iter().find(|task| task["id"] == id))
        .ok_or("模型任务已从快照中消失。")?;
    match task["status"].as_str() {
        Some("completed") => {
            if ["nativeThreadId", "turnId"]
                .iter()
                .any(|key| !task[key].as_str().is_some_and(|v| !v.is_empty()))
            {
                return Err("已完成模型任务缺少原生 thread/turn 标识。".into());
            }
            Ok(Some(task.clone()))
        }
        Some("failed" | "cancelled" | "needs_reconciliation") => {
            Err(format!("Actual model task failed: {}", task["error"]))
        }
        _ => Ok(None),
    }
}
fn check(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let linked = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let linked = metadata.is_symlink();
        if linked {
            return Err("验收数据不能经过目录链接。".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn proof_validates_comfy_assistant_session_id_and_native_thread_id() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/desktop-model-proof")
            .join(format!(
                "{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
        fs::create_dir_all(root.join(".mixcat/comfy/workflows")).unwrap();
        let graph = b"{\"nodes\":[]}";
        let hash = format!("{:x}", Sha256::digest(graph));
        fs::write(
            root.join(format!(".mixcat/comfy/workflows/{hash}.json")),
            graph,
        )
        .unwrap();
        let db = rusqlite::Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE metadata(id INTEGER,project_id TEXT);
             INSERT INTO metadata VALUES(1,'p');
             CREATE TABLE operations(request_id TEXT,kind TEXT,body TEXT,intent TEXT);",
        )
        .unwrap();
        let edit = json!({
            "status":"committed",
            "result":{"requestId":"edit","observation":{"projectId":"p"},"beforeVersionId":hash,"afterVersionId":hash}
        });
        db.execute(
            "INSERT INTO operations VALUES('edit','edit',?,NULL)",
            [edit.to_string()],
        )
        .unwrap();
        let run = json!({
            "status":"committed",
            "result":{"id":"run","requestId":"queue","promptId":"prompt"}
        });
        let intent = json!({
            "runId":"run",
            "payload":{"prompt_id":"prompt"},
            "actor":{
                "kind":"codex",
                "sessionId":"comfy-assistant",
                "nativeThreadId":"thread-1",
                "turnId":"turn-1",
                "callId":"call-1"
            }
        });
        db.execute(
            "INSERT INTO operations VALUES('queue','run',?,?)",
            [run.to_string(), intent.to_string()],
        )
        .unwrap();

        let completed_state = json!({
            "requests": [],
            "tasks": [{
                "id": "t-1",
                "sessionId": "comfy-assistant",
                "status": "completed",
                "nativeThreadId": "thread-1",
                "turnId": "turn-1"
            }]
        });
        let verified_task = task(&completed_state, "t-1").unwrap().unwrap();
        let captured = receipts(&root, "p", &verified_task, &[]).unwrap();
        assert_eq!(
            captured["run"]["submission"]["actor"]["sessionId"],
            "comfy-assistant"
        );

        let legacy_thread_state = json!({
            "requests": [],
            "tasks": [{
                "id": "t-legacy",
                "status": "completed",
                "threadId": "thread-1",
                "turnId": "turn-1"
            }]
        });
        assert!(task(&legacy_thread_state, "t-legacy").is_err());
    }
}
