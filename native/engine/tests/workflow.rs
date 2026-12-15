mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use support::{fixture, Engine};

fn workbench() -> PathBuf {
    let root = fixture("current");
    let host = root.join("host-codex");
    fs::create_dir(&host).unwrap();
    fs::write(
        host.join("auth.json"),
        json!({"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}})
            .to_string(),
    )
    .unwrap();
    for cwd in [&root, &root.join("项目 空间")] {
        fs::write(cwd.join("app-server"), include_str!("workflow-server.cjs")).unwrap();
    }
    root
}

fn send(engine: &Engine, id: &str, command: Value) -> Value {
    let response = engine.request(json!({"id":id,"envelope":{"id":id,"command":command}}));
    assert!(response["error"].is_null(), "{response}");
    response["result"]["snapshot"].clone()
}

fn message() -> Value {
    json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex","input":[{"type":"text","text":"请继续审阅"}]})
}

fn control(kind: &str) -> Value {
    json!({"type":kind,"projectId":"project-fixture"})
}

#[test]
fn a_stop_during_native_preparation_prevents_the_pending_turn() {
    let root = workbench();
    let project = root.join("项目 空间");
    fs::write(project.join("hold-thread"), b"").unwrap();
    let engine = Engine::start(&root);
    send(&engine, "send", message());
    let deadline = Instant::now() + Duration::from_secs(15);
    while !project.join("thread-pending").exists() {
        assert!(
            Instant::now() < deadline,
            "thread/resume never reached the controlled service"
        );
        std::thread::sleep(Duration::from_millis(30));
    }
    let stopped = send(&engine, "stop", control("stop"));
    fs::write(project.join("release-thread"), b"").unwrap();
    wait_for(&engine, stopped, |s| s["tasks"][1]["status"] == "cancelled");
    assert!(!project.join("turns.jsonl").exists());
}

#[test]
fn a_cold_engine_marks_interrupted_execution_for_reconciliation() {
    let root = workbench();
    let engine = Engine::start(&root);
    let admitted = send(&engine, "send", message());
    let active = wait_for(&engine, admitted, |s| s["tasks"][1]["turnId"] == "turn-1");
    drop(engine);
    let next = Engine::start(&root);
    let snapshot = send(&next, "read", control("snapshot"));
    let task = &snapshot["selected"]["tasks"][1];
    assert_eq!(task["status"], "needs_reconciliation");
    assert_eq!(task["id"], active["selected"]["tasks"][1]["id"]);
    assert_eq!(task["turnId"], "turn-1");
    assert_eq!(read_turns(&root).len(), 1);
}

fn read_turns(root: &std::path::Path) -> Vec<Value> {
    fs::read_to_string(root.join("项目 空间/turns.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn pausing_and_resuming_preserves_identity_and_stop_cancels_queued_work() {
    let root = workbench();
    let engine = Engine::start(&root);
    let command = json!({"type":"start","projectId":"project-fixture","mode":"codex","nodeId":"node-review","instruction":"第一轮"});
    let admitted = send(&engine, "initial", command);
    let running = wait_for(&engine, admitted, |s| s["tasks"][1]["turnId"] == "turn-1");
    let original = &running["selected"]["tasks"][1];
    let paused = send(&engine, "pause", control("pause"));
    let paused = wait_for(&engine, paused, |s| s["tasks"][1]["status"] == "paused");
    assert_eq!(paused["selected"]["tasks"][1]["id"], original["id"]);
    let resumed = send(&engine, "resume", control("resume"));
    let resumed = wait_for(&engine, resumed, |s| s["tasks"][1]["turnId"] == "turn-2");
    assert_eq!(resumed["selected"]["tasks"][1]["id"], original["id"]);
    assert_eq!(
        resumed["selected"]["tasks"][1]["threadId"],
        original["threadId"]
    );
    let turns = read_turns(&root);
    assert!(!turns[1]["input"].to_string().contains("第一轮"));
    let queued = send(&engine, "queued", message());
    assert_eq!(queued["selected"]["tasks"][2]["status"], "queued");
    let stopped = send(&engine, "stop", control("stop"));
    let stopped = wait_for(&engine, stopped, |s| s["tasks"][1]["status"] == "cancelled");
    assert_eq!(stopped["selected"]["tasks"][2]["status"], "cancelled");
    assert_eq!(read_turns(&root).len(), 2);
}

#[test]
fn native_disconnect_or_unknown_start_never_replays_a_turn() {
    for marker in ["disconnect-native", "exit-before-reply"] {
        let root = workbench();
        fs::write(root.join("项目 空间").join(marker), b"").unwrap();
        let engine = Engine::start(&root);
        let admitted = send(&engine, "send", message());
        let blocked = wait_for(&engine, admitted, |s| {
            s["tasks"][1]["status"] == "needs_reconciliation"
        });
        assert_eq!(blocked["selected"]["project"]["status"], "blocked");
        drop(engine);
        let reopened = Engine::start(&root);
        let snapshot = send(&reopened, "read", control("snapshot"));
        assert_eq!(
            snapshot["selected"]["tasks"][1]["status"],
            "needs_reconciliation"
        );
        assert_eq!(read_turns(&root).len(), 1);
    }
}

#[test]
fn invalid_input_does_not_claim_the_project_or_launch_a_session() {
    let root = workbench();
    let project = root.join("项目 空间");
    let engine = Engine::start(&root);
    let mut invalid = message();
    invalid["input"] = json!([]);
    let reply =
        engine.request(json!({"id":"invalid","envelope":{"id":"invalid","command":invalid}}));
    assert!(reply["error"].is_string());
    assert!(!project.join("turns.jsonl").exists());
    let _writer = mixcat_engine::store::ProjectStore::open(&project)
        .expect("a rejected command must release ownership");
}

#[test]
fn admission_requires_login_ownership_and_unambiguous_command_ids() {
    let root = workbench();
    let engine = Engine::start(&root);
    let rejected =
        |id: &str| engine.request(json!({"id":"send","envelope":{"id":id,"command":message()}}));
    let guard = mixcat_engine::store::ProjectStore::open(&root.join("项目 空间")).unwrap();
    assert!(rejected("busy")["error"]
        .as_str()
        .unwrap()
        .contains("其他 Mixcat"));
    drop(guard);
    fs::remove_file(root.join("host-codex/auth.json")).unwrap();
    assert!(rejected("login")["error"]
        .as_str()
        .unwrap()
        .contains("登录"));
    let unchanged = send(&engine, "read", control("snapshot"));
    assert_eq!(unchanged["selected"]["tasks"].as_array().unwrap().len(), 1);
    assert!(!root.join("项目 空间/turns.jsonl").exists());
    let conflict = rejected("read");
    assert_eq!(conflict["error"], "同一命令编号不能用于不同内容。");
}

fn wait_for(engine: &Engine, mut snapshot: Value, test: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !test(&snapshot["selected"]) {
        assert!(
            Instant::now() < deadline,
            "last tasks: {}",
            snapshot["selected"]["tasks"]
        );
        let event=engine.request(json!({"id":"next","subscribe":true,"projectId":"project-fixture","generation":snapshot["generation"],"revision":snapshot["revision"]}));
        assert!(event["error"].is_null(), "{event}");
        if event["result"].is_null() {
            continue;
        }
        assert_eq!(event["result"]["kind"], "full");
        snapshot = event["result"]["snapshot"].clone();
    }
    snapshot
}

#[test]
fn workbench_disconnect_keeps_the_original_turn_running_and_the_result_survives_restart() {
    let root = workbench();
    let project = root.join("项目 空间");
    let engine = Engine::start(&root);
    fs::write(project.join("report-plan"), b"").unwrap();
    let admitted = send(&engine, "submit", message());
    let task_id = admitted["selected"]["tasks"][1]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let running = wait_for(&engine, admitted.clone(), |s| {
        s["tasks"][1]["turnId"] == "turn-1"
    });
    assert_eq!(running["selected"]["tasks"][1]["status"], "running");
    assert_eq!(
        running["selected"]["tasks"][1]["threadId"],
        "thread-existing"
    );
    let provenance = &running["selected"]["tasks"][1]["provenance"];
    assert_eq!(provenance["actualModel"], "fixture");
    assert_eq!(
        provenance["native"]["initialize"]["userAgent"],
        "controlled/1"
    );
    for kind in ["executionProvenance", "sessionConfiguration"] {
        assert!(
            running["selected"]["conversation"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["taskId"] == task_id && item["rawItem"]["type"] == kind),
            "missing {kind}"
        );
    }
    // Each request drops its client socket. Release after the last client has gone.
    fs::write(project.join("release-turn"), b"").unwrap();
    let completed = wait_for(&engine, running, |s| s["tasks"][1]["status"] == "completed");
    assert_eq!(completed["selected"]["tasks"][1]["id"], task_id);
    let plan = completed["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["itemId"] == "plan:turn-1")
        .unwrap();
    assert_eq!(plan["planStepReceipts"][0]["step"], "Review");
    assert!(plan["planStepReceipts"][0]["observedAt"].is_string());
    assert!(completed["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["taskId"] == task_id && item["text"] == "独立引擎执行完成"));
    assert_eq!(send(&engine, "submit", message()), admitted);
    let receipt = engine.request(json!({"id":"receipt","inspectId":"submit"}));
    assert_eq!(receipt["result"]["status"], "succeeded");
    assert_eq!(receipt["result"]["result"]["snapshot"], admitted);
    assert_eq!(
        fs::read_to_string(project.join("turns.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    drop(engine);
    let old_reader = std::process::Command::new("node")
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
        old_reader.status.success(),
        "{}",
        String::from_utf8_lossy(&old_reader.stderr)
    );
    let legacy: Value = serde_json::from_slice(&old_reader.stdout).unwrap();
    assert_eq!(legacy["tasks"][1]["id"], task_id);
    assert_eq!(legacy["tasks"][1]["status"], "completed");
    assert!(legacy["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["taskId"] == task_id && entry["text"] == "独立引擎执行完成"));
    let restarted = Engine::start(&root);
    let latest = send(
        &restarted,
        "read",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(latest["selected"]["tasks"], completed["selected"]["tasks"]);
    assert_eq!(
        latest["selected"]["conversation"],
        completed["selected"]["conversation"]
    );
}
