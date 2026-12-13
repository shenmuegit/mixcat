mod support;
use serde_json::{json, Value};
use std::{
    fs,
    time::{Duration, Instant},
};
use support::{fixture, Engine};

#[test]
fn native_edge_delivery_and_reply_continue_with_the_desktop_closed() {
    let root = fixture("edges");
    let project = root.join("项目 空间");
    let host = root.join("host-codex");
    fs::create_dir(&host).unwrap();
    fs::write(
        host.join("auth.json"),
        json!({"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        project.join("app-server"),
        include_str!("workflow-server.cjs"),
    )
    .unwrap();
    fs::write(
        project.join("edge-session.mjs"),
        include_str!("edge-session.mjs"),
    )
    .unwrap();
    fs::write(project.join("enable-edge-test"), "").unwrap();
    let engine = Engine::start(&root);
    let accepted = engine.request(json!({"id":"send","envelope":{"id":"submit","command":{
        "type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex",
        "input":[{"type":"text","text":"撰写初稿"}]}}}));
    assert!(accepted["error"].is_null(), "{accepted}");
    let source_id = accepted["result"]["snapshot"]["selected"]["tasks"][1]["id"].clone();
    // No desktop request drives the handoff, delivery, or reply.
    fs::write(project.join("allow-delivery"), "").unwrap();
    let deadline = Instant::now() + Duration::from_secs(35);
    while !project.join("delivery-receipt.json").exists() {
        if let Ok(reason) = fs::read_to_string(project.join("edge-failure")) {
            panic!("{reason}");
        }
        assert!(
            Instant::now() < deadline,
            "no delivery receipt from the running source"
        );
        std::thread::sleep(Duration::from_millis(35));
    }
    let read = |engine: &Engine, id: &str| {
        engine.request(json!({"id":id,"envelope":{"id":id,"command":{"type":"snapshot","projectId":"project-fixture"}}}))["result"]["snapshot"].clone()
    };
    let mut snapshot = read(&engine, "reconnect");
    while snapshot["selected"]["tasks"][3]["status"] != "completed" {
        assert!(
            Instant::now() < deadline,
            "last tasks: {}",
            snapshot["selected"]["tasks"]
        );
        let update=engine.request(json!({"id":"next","subscribe":true,"projectId":"project-fixture","generation":snapshot["generation"],"revision":snapshot["revision"]}));
        if update["result"].is_object() {
            snapshot = update["result"]["snapshot"].clone();
        }
    }
    let selected = &snapshot["selected"];
    let messages = selected["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["sourceTaskId"], source_id);
    assert_eq!(messages[0]["edgeSnapshot"]["id"], "out");
    assert_eq!(messages[1]["replyTo"], messages[0]["message_id"]);
    assert_eq!(selected["tasks"][2]["id"], messages[0]["target_task_id"]);
    assert_eq!(selected["tasks"][3]["threadId"], "thread-existing");
    assert_eq!(selected["tasks"][3]["turnId"], "turn-3");
    let last = &selected["tasks"][3];
    let output = json!({"reviewed":true,"title":"交付"});
    assert_eq!(last["result"], output);
    let path = project
        .join(".mixcat/artifacts")
        .join(format!("{}.json", last["id"].as_str().unwrap()));
    let saved: Value = serde_json::from_slice(
        &fs::read(path).expect("complete_task must persist the result artifact"),
    )
    .unwrap();
    assert_eq!(saved, output);
    let receipt: Value =
        serde_json::from_slice(&fs::read(project.join("delivery-receipt.json")).unwrap()).unwrap();
    assert_eq!(receipt["receipt"]["message_id"], messages[0]["message_id"]);
    assert_eq!(receipt["replies"].as_array().unwrap().len(), 1);
    drop(engine);
    let old = std::process::Command::new("node")
        .args([
            "--import",
            "tsx",
            "native/engine/tests/store-interop.ts",
            "claim-read",
        ])
        .arg(&project)
        .current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .output()
        .unwrap();
    assert!(
        old.status.success(),
        "{}",
        String::from_utf8_lossy(&old.stderr)
    );
    let previous: Value = serde_json::from_slice(&old.stdout).unwrap();
    assert_eq!(previous["tasks"][3]["result"], output);
    assert_eq!(
        previous["messages"][0]["request"]["content"],
        json!({"title":"初稿","notes":[null,false,0]})
    );
    assert_eq!(
        previous["messages"][1]["request"]["reply_to"],
        messages[0]["message_id"]
    );
    let reopened = Engine::start(&root);
    assert_eq!(
        read(&reopened, "recover")["selected"]["messages"],
        selected["messages"]
    );
    assert_eq!(
        fs::read_to_string(project.join("turns.jsonl"))
            .unwrap()
            .lines()
            .count(),
        3
    );
}
