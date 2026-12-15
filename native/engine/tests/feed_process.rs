#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    process::Command,
    time::{Duration, Instant},
};
use support::Engine;

fn fixture(root: &Path, mode: &str) -> Value {
    let output = Command::new("node")
        .args(["--import", "tsx", "native/engine/tests/feed-process.ts"])
        .arg(root)
        .arg(mode)
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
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

fn test_root() -> std::path::PathBuf {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime/feed-process")
        .join(format!("{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir_all(&root).unwrap();
    root
}

fn check_failure(mode: &str, expected: &str) {
    let root = test_root();
    let seeded = fixture(&root, mode);
    let id = seeded["collectionId"].as_str().unwrap();
    let engine = Engine::start(&root);
    let deadline = Instant::now() + Duration::from_secs(60);
    for index in 0.. {
        let reply=engine.request(json!({"id":"runs","envelope":{"id":format!("read-{index}"),"command":{"type":"list_feed_runs","collectionId":id}}}));
        let feed = &reply["result"]["feed"];
        let run = &feed["runs"]["items"][0];
        if run["trigger"] == "schedule" && run["error"].is_string() && run["status"] != "running" {
            assert!(run["error"].as_str().unwrap().contains(expected), "{run}");
            if mode == "cleared-effort" {
                assert_eq!(run["status"], "failed");
                assert!(!root
                    .join(".runtime/client/feed/collections")
                    .join(id)
                    .join("workspace/starts")
                    .exists());
            } else {
                assert_eq!(run["status"], "needs_reconciliation");
                assert_eq!(run["turnId"], "feed-turn");
                assert_eq!(
                    fs::read_to_string(
                        root.join(".runtime/client/feed/collections")
                            .join(id)
                            .join("workspace/starts")
                    )
                    .unwrap(),
                    "1"
                );
            }
            return;
        }
        assert!(
            Instant::now() < deadline,
            "native failure missing from {run}"
        );
        let s = &feed["snapshot"];
        engine.request(json!({"id":"subscribe","subscribeFeed":true,"generation":s["generation"],"revision":s["revision"]}));
    }
}
#[test]
fn feed_reports_unsupported_native_requests_even_without_a_completion() {
    check_failure("native-error", "原生请求尚未接入");
}
#[test]
fn feed_cannot_resume_a_cleared_effort_without_a_model_default() {
    check_failure("cleared-effort", "默认思考强度");
}

#[test]
fn a_scheduled_run_completes_and_persists_without_a_workbench_connection() {
    let root = test_root();
    let seeded = fixture(&root, "seed");
    let id = seeded["collectionId"].as_str().unwrap();
    let workspace = root
        .join(".runtime/client/feed/collections")
        .join(id)
        .join("workspace");
    let engine = Engine::start(&root);
    let deadline = Instant::now() + Duration::from_secs(60);
    while !workspace.join("finished").exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    let read = |key: &str, command: Value| {
        let response = engine.request(json!({"id":key,"envelope":{"id":key,"command":command}}));
        assert!(response["error"].is_null(), "{response}");
        response["result"]["feed"].clone()
    };
    let query = json!({"type":"list_feed_runs","collectionId":id});
    let mut feed = read("runs", query.clone());
    assert!(
        workspace.join("finished").exists(),
        "no durable result from feed: {feed}"
    );
    // The fixture has sent the last event, but the engine may still publish
    // the draft and the final reply as separate revisions before completion.
    let run_id = feed["runs"]["items"][0]["id"].clone();
    for index in 0.. {
        let run = &feed["runs"]["items"][0];
        assert_eq!(run["id"], run_id);
        if run["status"] != "running" || Instant::now() >= deadline {
            break;
        }
        let snapshot = &feed["snapshot"];
        let update=engine.request(json!({"id":"subscribe","subscribeFeed":true,"generation":snapshot["generation"],"revision":snapshot["revision"]}));
        assert!(update["result"]["revision"].as_i64() > snapshot["revision"].as_i64());
        feed = read(&format!("latest-{index}"), query.clone());
    }
    let run = &feed["runs"]["items"][0];
    assert_eq!(run["status"], "completed", "{run}");
    assert_eq!(run["nativeStartedAt"], "2025-01-01T00:00:00.000Z");
    let history = read(
        "history",
        json!({"type":"read_feed_history","collectionId":id,"runId":run["id"]}),
    );
    let items = history["history"]["items"].as_array().unwrap();
    assert!(items
        .iter()
        .any(|e| e["text"] == "保存中" && e["itemId"] == "draft"));
    assert!(items
        .iter()
        .any(|e| e["text"] == "已保存" && e["completed"] == true));
    let changed=engine.request(json!({"id":"backlog","subscribeFeed":true,"generation":feed["snapshot"]["generation"],"revision":0}));
    assert_eq!(changed["result"], feed["snapshot"]);
    assert_eq!(run["counts"]["new"], 1);
    assert_eq!(run["threadId"], "existing-feed");
    assert_eq!(run["turnId"], "feed-turn");
    assert_eq!(run["coverageWindow"]["end"], seeded["at"]);
    assert_eq!(feed["snapshot"]["unreadCount"], 1);
    let results = read(
        "results",
        json!({"type":"list_feed_results","collectionId":id,"runId":run["id"]}),
    );
    assert_eq!(results["results"]["items"].as_array().unwrap().len(), 1);
    let entry = read(
        "entry",
        json!({"type":"get_feed_entry","entryId":results["results"]["items"][0]["entryId"]}),
    );
    assert_eq!(entry["entry"]["body"], "MIXCAT_FEED_OK");
    drop(engine);
    let reopened = Engine::start(&root);
    let response =
        reopened.request(json!({"id":"reopen","envelope":{"id":"reopen","command":query}}));
    let saved = response["result"]["feed"]["runs"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == run["id"])
        .unwrap();
    assert_eq!(saved["id"], run["id"]);
    assert_eq!(saved["outcome"], "success");
    assert_eq!(fs::read_to_string(workspace.join("starts")).unwrap(), "1");
}
