mod support;
use mixcat_engine::{
    state::{PROJECT_SCHEMA_VERSION, PROJECT_STATE_FILE},
    storage::read_project,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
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
    json!({"type":"send_message","projectId":"project-fixture","sessionId":"default-session","mode":"codex","input":[{"type":"text","text":"请继续审阅"}]})
}

fn session_control(kind: &str) -> Value {
    json!({"type":kind,"projectId":"project-fixture","sessionId":"default-session"})
}

#[test]
fn send_message_with_issue_id_lazily_creates_unique_issue_session() {
    let root = workbench();
    let project = root.join("项目 空间");
    let engine = Engine::start(&root);

    let created_issue = engine.request(json!({
        "id": "create-issue",
        "envelope": {
            "id": "create-issue",
            "command": {
                "type": "update_project_item",
                "projectId": "project-fixture",
                "input": {
                    "request_id": "issue-1",
                    "operation": "create",
                    "kind": "issue",
                    "title": "统一单会话执行",
                    "body": "消除多节点图编排",
                    "acceptance": "1:1 绑定且不重复建会话"
                }
            }
        }
    }));
    assert!(created_issue["error"].is_null(), "{created_issue}");
    let issue_id = created_issue["result"]["itemReceipt"]["itemId"]
        .as_str()
        .unwrap()
        .to_owned();

    let first = send(
        &engine,
        "issue-msg-1",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "issueId": issue_id,
            "mode": "codex",
            "input": [{"type": "text", "text": "开始第一轮推进"}]
        }),
    );
    let second = send(
        &engine,
        "issue-msg-2",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "issueId": issue_id,
            "mode": "codex",
            "input": [{"type": "text", "text": "补充第二条指示"}]
        }),
    );

    let sessions = second["selected"]["sessions"].as_array().unwrap();
    let issue_sessions: Vec<&Value> = sessions
        .iter()
        .filter(|s| s["kind"] == "issue" && s["primaryIssueId"] == issue_id)
        .collect();
    assert_eq!(
        issue_sessions.len(),
        1,
        "expected exactly 1 unique issue session, got: {sessions:?}"
    );
    let issue_session_id = issue_sessions[0]["id"].as_str().unwrap().to_owned();
    assert!(issue_sessions[0]["name"]
        .as_str()
        .unwrap()
        .contains("I-1"));

    let tasks = second["selected"]["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 3);
    assert_eq!(tasks[1]["sessionId"], issue_session_id);
    assert_eq!(tasks[2]["sessionId"], issue_session_id);
    assert_eq!(
        first["selected"]["tasks"][1]["sessionId"],
        issue_session_id
    );

    fs::write(project.join("release-turn"), b"").unwrap();
    let completed = wait_for(&engine, second, |s| {
        s["tasks"][1]["status"] == "completed" && s["tasks"][2]["status"] == "completed"
    });
    assert_eq!(
        completed["selected"]["tasks"][1]["nativeThreadId"],
        completed["selected"]["tasks"][2]["nativeThreadId"]
    );
}

#[test]
fn legacy_workflow_sqlite_and_comfy_directories_auto_upgrade_and_discover_markdown_documents() {
    let root = fixture("current");
    let legacy_plain = root.join("旧版普通项目");
    fs::create_dir_all(legacy_plain.join("docs/design")).unwrap();
    fs::write(legacy_plain.join("docs/design/spec.md"), "# 规格文档\n保留正文").unwrap();
    fs::create_dir_all(legacy_plain.join(".mixcat/state")).unwrap();
    fs::create_dir_all(legacy_plain.join(".mixcat/items")).unwrap();
    fs::write(legacy_plain.join(".mixcat/items/old.json"), "{}").unwrap();
    {
        let db = Connection::open(legacy_plain.join(".mixcat/state/workflow.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE project_state (id INTEGER PRIMARY KEY, schema_version INTEGER, body TEXT);",
        )
        .unwrap();
        let legacy_body = json!({
            "project": {
                "id": "legacy-plain-id",
                "name": "旧版文档项目",
                "root": legacy_plain,
                "template": "web-product",
                "status": "idle",
                "mode": "codex",
                "updatedAt": "2026-12-01T00:00:00.000Z"
            },
            "nodes": [{"id": "plan", "name": "规划"}]
        });
        db.execute(
            "INSERT INTO project_state VALUES(1, 4, ?1)",
            [legacy_body.to_string()],
        )
        .unwrap();
    }

    let legacy_comfy = root.join("旧版生图项目");
    fs::create_dir_all(legacy_comfy.join("docs")).unwrap();
    fs::write(legacy_comfy.join("docs/guide.md"), "# 生图手册").unwrap();
    fs::create_dir_all(legacy_comfy.join(".mixcat/state")).unwrap();
    fs::create_dir_all(legacy_comfy.join(".mixcat/comfy")).unwrap();
    {
        let comfy_db = Connection::open(legacy_comfy.join(".mixcat/comfy/state.sqlite")).unwrap();
        comfy_db
            .execute_batch(
                "CREATE TABLE metadata (id INTEGER PRIMARY KEY, project_id TEXT NOT NULL);
                 INSERT INTO metadata VALUES(1, 'preserved-comfy-uuid');",
            )
            .unwrap();
        let wf_db = Connection::open(legacy_comfy.join(".mixcat/state/workflow.sqlite")).unwrap();
        wf_db
            .execute_batch(
                "CREATE TABLE project_state (id INTEGER PRIMARY KEY, schema_version INTEGER, body TEXT);",
            )
            .unwrap();
        let comfy_body = json!({
            "project": {
                "id": "preserved-comfy-uuid",
                "name": "旧版 Comfy 工作区",
                "root": legacy_comfy,
                "template": "comfyui",
                "status": "idle",
                "mode": "codex",
                "updatedAt": "2026-12-01T00:00:00.000Z"
            },
            "nodes": []
        });
        wf_db
            .execute(
                "INSERT INTO project_state VALUES(1, 4, ?1)",
                [comfy_body.to_string()],
            )
            .unwrap();
    }

    // Register `legacy_comfy` in projects.json to verify `load_projects` auto-upgrade at startup.
    fs::write(
        root.join(".runtime/client/projects.json"),
        serde_json::to_vec(&json!([legacy_comfy])).unwrap(),
    )
    .unwrap();

    let engine = Engine::start(&root);
    let comfy_snap = send(
        &engine,
        "open-comfy",
        json!({"type": "snapshot", "projectId": "preserved-comfy-uuid"}),
    );
    assert_eq!(
        comfy_snap["selected"]["project"]["id"],
        "preserved-comfy-uuid"
    );
    assert_eq!(
        comfy_snap["selected"]["project"]["name"],
        "旧版 Comfy 工作区"
    );
    assert_eq!(comfy_snap["selected"]["project"]["template"], "comfyui");
    assert_eq!(
        comfy_snap["selected"]["sessions"][0]["id"],
        "comfy-assistant"
    );
    assert_eq!(comfy_snap["selected"]["sessions"][0]["kind"], "comfy");
    assert!(!legacy_comfy.join(".mixcat/state/workflow.sqlite").exists());
    assert!(legacy_comfy.join(PROJECT_STATE_FILE).exists());

    let comfy_docs = engine.request(json!({
        "id": "comfy-docs",
        "envelope": {
            "id": "comfy-docs",
            "command": {
                "type": "search_project_items",
                "projectId": "preserved-comfy-uuid",
                "query": {"kind": "document"}
            }
        }
    }));
    assert_eq!(
        comfy_docs["result"]["projectItems"]["items"][0]["path"],
        "docs/guide.md"
    );

    // Open `legacy_plain` via `create_project` to verify create/open path auto-upgrade & discovery.
    let opened_plain = engine.request(json!({
        "id": "open-plain",
        "envelope": {
            "id": "open-plain",
            "command": {
                "type": "create_project",
                "name": "用户输入名",
                "root": legacy_plain
            }
        }
    }));
    assert!(opened_plain["error"].is_null(), "{opened_plain}");
    let plain_selected = &opened_plain["result"]["snapshot"]["selected"];
    let plain_id = plain_selected["project"]["id"].as_str().unwrap().to_owned();
    assert_eq!(plain_selected["project"]["name"], "旧版文档项目");
    assert!(plain_selected["project"].get("template").is_none());
    assert_eq!(plain_selected["sessions"][0]["id"], "default-session");
    assert_eq!(plain_selected["sessions"][0]["kind"], "chat");
    assert!(!legacy_plain.join(".mixcat/state/workflow.sqlite").exists());
    assert!(!legacy_plain.join(".mixcat/items").exists());
    assert!(legacy_plain.join(PROJECT_STATE_FILE).exists());

    let plain_docs = engine.request(json!({
        "id": "plain-docs",
        "envelope": {
            "id": "plain-docs",
            "command": {
                "type": "search_project_items",
                "projectId": plain_id,
                "query": {"kind": "document"}
            }
        }
    }));
    assert_eq!(
        plain_docs["result"]["projectItems"]["items"][0]["path"],
        "docs/design/spec.md"
    );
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
    let stopped = send(&engine, "stop", session_control("stop_session"));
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
    let snapshot = send(
        &next,
        "read",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    let task = &snapshot["selected"]["tasks"][1];
    assert_eq!(task["status"], "needs_reconciliation");
    assert_eq!(task["id"], active["selected"]["tasks"][1]["id"]);
    assert_eq!(task["turnId"], "turn-1");
    assert_eq!(read_turns(&root).len(), 1);
}

fn read_turns(root: &Path) -> Vec<Value> {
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
    let command = json!({"type":"start","projectId":"project-fixture","mode":"codex","sessionId":"default-session","instruction":"第一轮"});
    let admitted = send(&engine, "initial", command);
    let running = wait_for(&engine, admitted, |s| s["tasks"][1]["turnId"] == "turn-1");
    let original = &running["selected"]["tasks"][1];
    let paused = send(&engine, "pause", session_control("pause_session"));
    let paused = wait_for(&engine, paused, |s| s["tasks"][1]["status"] == "paused");
    assert_eq!(paused["selected"]["tasks"][1]["id"], original["id"]);
    let resumed = send(&engine, "resume", session_control("resume_session"));
    let resumed = wait_for(&engine, resumed, |s| s["tasks"][1]["turnId"] == "turn-2");
    assert_eq!(resumed["selected"]["tasks"][1]["id"], original["id"]);
    assert_eq!(
        resumed["selected"]["tasks"][1]["nativeThreadId"],
        original["nativeThreadId"]
    );
    let turns = read_turns(&root);
    assert!(!turns[1]["input"].to_string().contains("第一轮"));
    let queued = send(&engine, "queued", message());
    assert_eq!(queued["selected"]["tasks"][2]["status"], "queued");
    let stopped = send(&engine, "stop", session_control("stop_session"));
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
        let snapshot = send(
            &reopened,
            "read",
            json!({"type":"snapshot","projectId":"project-fixture"}),
        );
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
    let unchanged = send(
        &engine,
        "read",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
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
        let event = engine.request(json!({"id":"next","subscribe":true,"projectId":"project-fixture","generation":snapshot["generation"],"revision":snapshot["revision"]}));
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
        running["selected"]["tasks"][1]["nativeThreadId"],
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

    let (schema, raw_body) = read_project(&project.join(PROJECT_STATE_FILE), &project).unwrap();
    assert_eq!(schema, PROJECT_SCHEMA_VERSION);
    let decoded = mixcat_engine::state::decode_project(&project, schema, &raw_body).unwrap();
    assert_eq!(decoded["tasks"][1]["id"], task_id);
    assert_eq!(decoded["tasks"][1]["status"], "completed");
    assert!(decoded["conversation"]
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
