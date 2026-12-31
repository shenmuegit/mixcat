#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
use support::Engine;

fn dir() -> PathBuf {
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let parent = project
        .join(".runtime")
        .join("verification")
        .join("content-tests");
    assert!(parent.is_absolute() && !parent.to_string_lossy().to_lowercase().starts_with("c:"));
    for path in parent.ancestors() {
        if let Ok(info) = fs::symlink_metadata(path) {
            assert!(!info.is_symlink());
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                assert_eq!(info.file_attributes() & 0x400, 0);
            }
        }
    }
    fs::create_dir_all(&parent).unwrap();
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let root = parent.join(format!("content-{:032x}", u128::from_be_bytes(bytes)));
    fs::create_dir(&root).unwrap();
    assert_eq!(
        root.canonicalize()
            .unwrap()
            .to_string_lossy()
            .trim_start_matches(r"\\?\"),
        root.to_string_lossy()
    );
    root
}
fn send(engine: &Engine, key: &str, command: Value) -> Value {
    engine.request(json!({"id":key,"envelope":{"id":key,"command":command}}))
}
fn ok(engine: &Engine, key: &str, command: Value) -> Value {
    let mut reply = send(engine, key, command);
    assert!(reply["error"].is_null(), "{key}: {}", reply["error"]);
    reply["result"].take()
}
fn desktop(engine: &Engine, key: &str, command: Value) -> Value {
    let mut request = json!({"id":"desktop"});
    request[key] = command;
    let mut reply = engine.request(request);
    assert!(reply["error"].is_null(), "{key}: {}", reply["error"]);
    reply["result"].take()
}

#[test]
fn personal_todos_reopen_without_a_project() {
    let root = dir();
    let engine = Engine::start(&root);
    let item = json!({"id":"one","title":"整理例会提纲","status":"todo",
                      "dueDate":null,"priority":null,"category":null});
    let save = json!({"type":"save_personal_todo","item":item});
    ok(&engine, "save", save.clone());
    ok(&engine, "retry", save);
    let list = json!({"type":"get_personal_todos"});
    assert_eq!(
        ok(&engine, "list", list.clone())["personalTodos"],
        json!([item])
    );
    let mut edited = item.clone();
    edited["dueDate"] = json!("2026-12-15");
    edited["status"] = json!("doing");
    edited["priority"] = json!("P1");
    edited["category"] = json!("工作");
    ok(
        &engine,
        "edit",
        json!({"type":"save_personal_todo","item":edited}),
    );
    drop(engine);
    let reopened = Engine::start(&root);
    let reply = ok(&reopened, "after-reopen", list.clone());
    assert_eq!(reply["snapshot"]["projects"], json!([]));
    assert_eq!(reply["personalTodos"], json!([edited]));
    let removed = ok(
        &reopened,
        "remove",
        json!({"type":"delete_personal_todo","id":"one"}),
    );
    assert_eq!(removed["personalTodos"], json!([]));
    assert_eq!(ok(&reopened, "empty", list)["personalTodos"], json!([]));
}

#[test]
fn legacy_content_is_editable_and_reopens_in_the_native_engine() {
    let root = dir();
    let seed = support::load_record("content", "seed", &root);
    {
        let project_dir = root.join("资料项目");
        let legacy_db = rusqlite::Connection::open(project_dir.join(".mixcat/state/workflow.sqlite")).unwrap();
        let legacy_body: String = legacy_db
            .query_row("SELECT body FROM project_state WHERE id=1", [], |row| row.get(0))
            .unwrap();
        drop(legacy_db);
        let legacy_state: Value = serde_json::from_str(&legacy_body).unwrap();
        let mut migrated = mixcat_engine::state::initial_project_state(
            &project_dir,
            legacy_state["project"]["id"].as_str().unwrap().into(),
            legacy_state["project"]["name"].as_str().unwrap().into(),
            "codex",
            false,
            legacy_state["project"]["updatedAt"].as_str().unwrap(),
        );
        migrated["management"] = legacy_state["management"].clone();
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(project_dir.join(format!(".mixcat/state/workflow.sqlite{suffix}")));
        }
        support::write_project_sqlite(
            &project_dir,
            mixcat_engine::PROJECT_SCHEMA_VERSION,
            Some(&migrated.to_string()),
        );
    }
    let id = &seed["projectId"];
    let item = &seed["receipt"]["itemId"];
    let get = json!({"type":"get_project_item","projectId":id,"itemId":item});
    let board = json!({"operation":"read","id":seed["canvas"]["id"]});
    let engine = Engine::start(&root);
    let doc = ok(&engine, "doc", get.clone());
    assert_eq!(doc["projectItem"]["item"]["body"], "# 旧版正文");
    assert_eq!(
        ok(&engine, "replay", seed["document"].clone())["itemReceipt"],
        seed["receipt"]
    );
    let mut conflict = seed["document"].clone();
    conflict["input"]["body"] = json!("冲突");
    assert_eq!(
        send(&engine, "conflict", conflict)["error"],
        seed["conflict"]["error"]
    );
    let search = ok(
        &engine,
        "list",
        json!({"type":"search_project_items","projectId":id,"query":{"kind":"issue"}}),
    );
    assert_eq!(
        search["projectItems"]["items"][0]["id"],
        seed["issue"]["itemId"]
    );
    let change = ok(
        &engine,
        "change",
        json!({"type":"update_project_item","projectId":id,"input":{"request_id":"new-doc","id":item,"operation":"edit","expected_revision":1,"expected_hash":doc["projectItem"]["hash"],"body":"# Rust 正文"}}),
    );
    assert_eq!(change["itemReceipt"]["revision"], 2);
    assert_eq!(
        fs::read_to_string(root.join("资料项目/docs/指南.md")).unwrap(),
        "# Rust 正文"
    );

    assert_eq!(
        ok(&engine, "replay-note", seed["note"].clone())["notes"],
        seed["notes"]
    );
    let mut wrong = seed["note"].clone();
    wrong["input"]["body"] = json!("新正文");
    assert_eq!(
        send(&engine, "wrong-note", wrong)["error"],
        seed["noteConflict"]["error"]
    );
    let edited = ok(
        &engine,
        "note",
        json!({"type":"update_note","input":{"request_id":"updated-note","operation":"edit","id":"n1","expected_revision":1,"body":"新正文"}}),
    );
    assert_eq!(edited["notes"]["notes"][0]["body"], "新正文");
    assert_eq!(
        desktop(&engine, "canvases", board.clone())["canvas"],
        seed["canvas"]
    );
    let scene = json!({"elements":[{"id":"new","type":"rectangle"}],"appState":{},"files":{}});
    let saved = desktop(
        &engine,
        "canvases",
        json!({"operation":"save","id":board["id"],"expectedRevision":1,"requestId":"canvas-write","scene":scene}),
    );
    assert_eq!(saved["saved"]["revision"], 2);
    assert_eq!(
        desktop(&engine, "documentMedia", seed["read"].clone()),
        seed["asset"]
    );
    drop(engine);
    let reopened = Engine::start(&root);
    assert_eq!(
        ok(&reopened, "doc", get)["projectItem"]["item"]["body"],
        "# Rust 正文"
    );
    assert_eq!(
        ok(&reopened, "notes", json!({"type":"get_notes"}))["notes"],
        edited["notes"]
    );
    assert_eq!(
        desktop(&reopened, "canvases", board)["canvas"]["scene"],
        scene
    );
}

#[test]
fn writes_and_discovery_observe_external_edits_without_losing_new_bytes() {
    let root = dir();
    let project = root.join("files");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let first = ok(
        &engine,
        "new",
        json!({"type":"create_project","name":"文档","root":project}),
    );
    let id = &first["snapshot"]["selected"]["project"]["id"];
    fs::write(project.join("outside.md"), "Not part of the library").unwrap();
    fs::create_dir_all(project.join("docs")).unwrap();
    let path = project.join("docs").join("external.md");
    fs::write(&path, "Original").unwrap();
    let query = json!({"type":"search_project_items","projectId":id,"query":{"kind":"document"}});
    let list = ok(&engine, "discover", query.clone());
    let doc = &list["projectItems"]["items"][0];
    assert_eq!(doc["path"], "docs/external.md");
    assert_eq!(list["projectItems"]["total"], 1);
    fs::write(&path, "External").unwrap();
    let edit = send(
        &engine,
        "stale",
        json!({"type":"update_project_item","projectId":id,"input":{"operation":"edit","request_id":"edit","id":doc["id"],"expected_revision":doc["revision"],"expected_hash":doc["fileHash"],"body":"Mine"}}),
    );
    assert!(edit["error"].is_string());
    assert_eq!(fs::read_to_string(&path).unwrap(), "External");
    let seen = ok(&engine, "repeat", query);
    assert_ne!(
        seen["projectItems"]["items"][0]["fileHash"],
        doc["fileHash"]
    );
}

#[test]
fn linked_work_items_and_request_replays_survive_reopening_in_the_engine() {
    let root = dir();
    let project = root.join("linked");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","name":"协作项目","root":project}),
    );
    let id = &created["snapshot"]["selected"]["project"]["id"];
    let parent = ok(
        &engine,
        "parent",
        json!({"type":"update_project_item","projectId":id,
        "input":{"operation":"create","kind":"issue","title":"父任务","request_id":"create-parent"}}),
    );
    let parent_id = &parent["itemReceipt"]["itemId"];
    assert!(parent_id.is_string());
    let command = json!({"type":"update_project_item","projectId":id,"input":{
        "operation":"create","kind":"issue","title":"子任务","parentId":parent_id,"request_id":"child"}});
    let child = ok(&engine, "child", command.clone());
    let child_id = &child["itemReceipt"]["itemId"];
    assert!(child_id.is_string());
    drop(engine);
    let reopened = Engine::start(&root);
    let replay = ok(&reopened, "replay", command);
    assert_eq!(replay["itemReceipt"], child["itemReceipt"]);
    let detail = ok(
        &reopened,
        "read",
        json!({"type":"get_project_item","projectId":id,"itemId":child_id}),
    );
    assert_eq!(detail["projectItem"]["item"]["parentId"], *parent_id);
    let search = ok(
        &reopened,
        "query",
        json!({"type":"search_project_items","projectId":id,"query":{"kind":"issue","text":"子任务"}}),
    );
    assert_eq!(search["projectItems"]["total"], 1);
}
