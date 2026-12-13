#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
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
fn legacy(root: &Path, mode: &str, seed: &Value) -> Value {
    let output = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .args([
            "--import",
            "tsx",
            "native/engine/tests/content-fixture.ts",
            mode,
        ])
        .arg(root)
        .args([
            seed["projectId"].as_str().unwrap_or_default(),
            seed["receipt"]["itemId"].as_str().unwrap_or_default(),
            seed["canvas"]["id"].as_str().unwrap_or_default(),
        ])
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
fn legacy_content_is_editable_and_both_engines_can_reopen_the_same_records() {
    let root = dir();
    let seed = legacy(&root, "seed", &Value::Null);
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
    drop(reopened);
    let legacy = legacy(&root, "read", &seed);
    assert_eq!(legacy["doc"]["item"]["body"], "# Rust 正文");
    assert_eq!(legacy["notes"], edited["notes"]);
    assert_eq!(legacy["canvas"]["scene"], scene);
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
