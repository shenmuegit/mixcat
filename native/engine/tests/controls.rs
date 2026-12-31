#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use support::{fixture, Engine};

fn empty() -> PathBuf {
    let parent = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime/controls");
    fs::create_dir_all(&parent).unwrap();
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let root = parent.join(format!("workbench-{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir(&root).unwrap();
    root
}

fn send(engine: &Engine, key: &str, command: Value) -> Value {
    engine.request(json!({"id":key,"envelope":{"id":key,"command":command}}))
}
fn ok(engine: &Engine, key: &str, command: Value) -> Value {
    let mut response = send(engine, key, command);
    assert!(response["error"].is_null(), "{key}: {}", response["error"]);
    response["result"].take()
}
fn wait_for(engine: &Engine, mut snapshot: Value, check: impl Fn(&Value) -> bool) -> Value {
    let until = Instant::now() + Duration::from_secs(45);
    while !check(&snapshot) {
        assert!(
            Instant::now() < until,
            "expected update was not published; selected: {}",
            snapshot["selected"]
        );
        let mut command = json!({"id":"wait","subscribe":true,"generation":snapshot["generation"],"revision":snapshot["revision"]});
        if snapshot["selected"]["project"]["id"].is_string() {
            command["projectId"] = snapshot["selected"]["project"]["id"].clone();
        }
        let event = engine.request(command);
        if event["result"].is_object() {
            snapshot = event["result"]["snapshot"].clone();
        }
    }
    snapshot
}
fn controlled(root: &Path) -> PathBuf {
    let project = root.join("项目 空间");
    let home = root.join("host-codex");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join("auth.json"),
        json!({"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        project.join("app-server"),
        include_str!("workflow-server.cjs"),
    )
    .unwrap();
    project
}
fn send_message(engine: &Engine, id: &str) -> Value {
    ok(
        engine,
        id,
        json!({"type":"send_message","projectId":"project-fixture","sessionId":"default-session","mode":"codex","input":[{"type":"text","text":id}]}),
    )["snapshot"]
        .clone()
}

#[test]
fn stop_session_cancels_only_target_session_without_interrupting_sibling_session() {
    let root = fixture("current");
    let project = controlled(&root);
    fs::write(project.join("ask-user-thread-existing"), "").unwrap();
    let engine = Engine::start(&root);

    let created_issue = ok(
        &engine,
        "create-issue",
        json!({
            "type": "update_project_item",
            "projectId": "project-fixture",
            "input": {
                "request_id": "issue-isolation",
                "operation": "create",
                "kind": "issue",
                "title": "并发隔离 Issue",
                "body": "兄弟会话不受 stop_session 干扰"
            }
        }),
    );
    let issue_id = created_issue["itemReceipt"]["itemId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Start chat session `default-session` (thread-existing) + queue a second task on it.
    let s1_started = send_message(&engine, "s1-running");
    let _s1_queued = send_message(&engine, "s1-queued");

    // Concurrently start issue session `s2` via `issueId`.
    let s2_started = ok(
        &engine,
        "s2-running",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "issueId": issue_id,
            "mode": "codex",
            "input": [{"type": "text", "text": "s2-active-work"}]
        }),
    )["snapshot"]
        .clone();
    let s2_id = s2_started["selected"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["kind"] == "issue" && s["primaryIssueId"] == issue_id)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Wait until BOTH sessions have active running turns (and s1 has a pending native request).
    let both_running = wait_for(&engine, s2_started, |snap| {
        let tasks = snap["selected"]["tasks"].as_array().unwrap();
        let s1_active = tasks.iter().any(|t| {
            t["sessionId"] == "default-session"
                && t["status"] == "running"
                && t["turnId"].is_string()
        });
        let s2_active = tasks
            .iter()
            .any(|t| t["sessionId"] == s2_id && t["status"] == "running" && t["turnId"].is_string());
        let has_req = snap["selected"]["requests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["sessionId"] == "default-session");
        s1_active && s2_active && has_req
    });
    let _ = s1_started;
    let s2_thread = both_running["selected"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["sessionId"] == s2_id && t["status"] == "running")
        .unwrap()["nativeThreadId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Stop ONLY `default-session`.
    let stopped_s1 = ok(
        &engine,
        "stop-s1",
        json!({
            "type": "stop_session",
            "projectId": "project-fixture",
            "sessionId": "default-session"
        }),
    )["snapshot"]
        .clone();

    let after_stop = wait_for(&engine, stopped_s1, |snap| {
        snap["selected"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["sessionId"] == "default-session" && t["id"] != "task-existing")
            .all(|t| t["status"] == "cancelled")
    });

    // Verify s1's pending request was cleared and all new s1 tasks are cancelled, while s2 is STILL running!
    assert!(after_stop["selected"]["requests"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["sessionId"] != "default-session"));
    let s2_task_mid = after_stop["selected"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["sessionId"] == s2_id)
        .unwrap();
    assert_eq!(s2_task_mid["status"], "running");

    // Release s2's turn and verify s2 completes cleanly.
    fs::write(project.join(format!("release-turn-{s2_thread}")), "").unwrap();
    let final_snap = wait_for(&engine, after_stop, |snap| {
        snap["selected"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["sessionId"] == s2_id && t["status"] == "completed")
    });
    let s2_session = final_snap["selected"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == s2_id)
        .unwrap();
    assert_eq!(s2_session["status"], "completed");
}

#[test]
fn running_session_rejects_delete_session_and_issue_archive_while_idle_delete_preserves_issue() {
    let root = fixture("current");
    let project = controlled(&root);
    let engine = Engine::start(&root);

    let created = ok(
        &engine,
        "mk-issue",
        json!({
            "type": "update_project_item",
            "projectId": "project-fixture",
            "input": {
                "request_id": "mk-issue-1",
                "operation": "create",
                "kind": "issue",
                "title": "运行态保护测试"
            }
        }),
    );
    let issue_id = created["itemReceipt"]["itemId"]
        .as_str()
        .unwrap()
        .to_owned();
    let issue_rev = created["itemReceipt"]["revision"].as_u64().unwrap();

    let started = ok(
        &engine,
        "start-issue",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "issueId": issue_id,
            "mode": "codex",
            "input": [{"type": "text", "text": "执行 Issue"}]
        }),
    )["snapshot"]
        .clone();
    let session_id = started["selected"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["kind"] == "issue" && s["primaryIssueId"] == issue_id)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let running = wait_for(&engine, started, |snap| {
        snap["selected"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["sessionId"] == session_id && t["turnId"].is_string())
    });

    // 1. Deleting a running session must be rejected.
    let del_err = send(
        &engine,
        "del-running",
        json!({
            "type": "delete_session",
            "projectId": "project-fixture",
            "sessionId": session_id
        }),
    );
    assert!(del_err["error"].is_string(), "{del_err}");

    // 2. Archiving an Issue whose bound session is active must fail with the exact message.
    let archive_err = send(
        &engine,
        "archive-running",
        json!({
            "type": "update_project_item",
            "projectId": "project-fixture",
            "input": {
                "request_id": "arch-1",
                "operation": "archive",
                "id": issue_id,
                "expected_revision": issue_rev
            }
        }),
    );
    assert_eq!(
        archive_err["error"],
        "该 Issue 关联的执行会话正在运行或等待处理，请先停止会话后再归档。"
    );

    // 3. Finish turn, then delete the now-idle Issue session: session & tasks removed, Issue preserved!
    fs::write(project.join("release-turn"), "").unwrap();
    let finished = wait_for(&engine, running, |snap| {
        snap["selected"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["sessionId"] == session_id && t["status"] == "completed")
    });
    let _ = finished;

    let deleted = ok(
        &engine,
        "del-idle",
        json!({
            "type": "delete_session",
            "projectId": "project-fixture",
            "sessionId": session_id
        }),
    );
    assert!(deleted["snapshot"]["selected"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .all(|s| s["id"] != session_id));
    assert!(deleted["snapshot"]["selected"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .all(|t| t["sessionId"] != session_id));

    let item_still_there = ok(
        &engine,
        "get-issue",
        json!({
            "type": "get_project_item",
            "projectId": "project-fixture",
            "itemId": issue_id
        }),
    );
    assert_eq!(item_still_there["projectItem"]["item"]["id"], issue_id);
    assert_eq!(item_still_there["projectItem"]["item"]["archived"], false);
}

#[test]
fn login_emits_only_public_status_and_cancellation_is_bound_to_the_original_command() {
    let root = empty();
    fs::write(root.join("app-server"), include_str!("account-server.cjs")).unwrap();
    let engine = Engine::start(&root);
    let account = ok(
        &engine,
        "connect-account",
        json!({"type":"connect_account"}),
    );
    assert_ne!(account["snapshot"]["account"]["authenticated"], true);
    let start = ok(&engine, "first", json!({"type":"login"}));
    assert!(start["authUrl"].is_string());
    assert_eq!(start["snapshot"]["account"]["login"]["requestId"], "first");
    let wrong = ok(
        &engine,
        "wrong",
        json!({"type":"cancel_account_login","requestId":"unrelated"}),
    );
    assert_eq!(wrong["snapshot"]["account"]["login"]["requestId"], "first");
    let cancel = ok(
        &engine,
        "cancel",
        json!({"type":"cancel_account_login","requestId":"first"}),
    );
    assert!(cancel["snapshot"]["account"]["login"].is_null());
    let second = ok(&engine, "second", json!({"type":"login"}));
    fs::write(root.join("finish-login"), "").unwrap();
    let connected = wait_for(&engine, second["snapshot"].clone(), |s| {
        s["account"]["authenticated"] == true && s["account"]["login"].is_null()
    });
    let inspected = engine.request(json!({"id":"inspect","inspectId":"second"}));
    for result in [connected, inspected, start] {
        for secret in ["synthetic-access", "synthetic-refresh", "native-login-"] {
            assert!(!result.to_string().contains(secret));
        }
    }
}

#[test]
fn switching_accounts_during_an_active_project_turn_is_blocked() {
    let root = fixture("current");
    let project = controlled(&root);
    let engine = Engine::start(&root);
    wait_for(&engine, send_message(&engine, "first"), |s| {
        s["selected"]["tasks"][1]["turnId"] == "turn-1"
    });
    let response = send(&engine, "login", json!({"type":"login"}));
    assert!(response["error"]
        .as_str()
        .is_some_and(|text| text.contains("暂停或等待")));
    fs::write(project.join("release-turn"), "").unwrap();
}

#[test]
fn native_questions_match_the_originating_request_once() {
    let root = fixture("current");
    let project = controlled(&root);
    fs::write(project.join("ask-user"), "").unwrap();
    let engine = Engine::start(&root);
    let asked = wait_for(&engine, send_message(&engine, "ask"), |s| {
        s["selected"]["requests"][0].is_object() || s["selected"]["tasks"][1]["error"].is_string()
    });
    let request = &asked["selected"]["requests"][0];
    assert_eq!(request["sessionId"], "default-session");
    assert_eq!(request["method"], "item/tool/requestUserInput");
    assert!(request["receivedAt"].is_string());
    let mut command = json!({"type":"respond_native","requestKey":request["key"],"projectId":"project-fixture","result":{"answers":{"another":{"answers":["是"]}}}});
    assert!(send(&engine, "wrong-question", command.clone())["error"].is_string());
    command["result"] = json!({"answers":{"selection":{"answers":["是"]}}});
    assert!(
        ok(&engine, "correct", command.clone())["snapshot"]["selected"]["requests"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(send(&engine, "expired", command)["error"]
        .as_str()
        .is_some_and(|s| s.contains("已经结束")));
    let until = Instant::now() + Duration::from_secs(12);
    let answer = loop {
        match fs::read(project.join("answers.jsonl")) {
            Ok(bytes) if bytes.ends_with(b"\n") => break bytes,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => panic!("cannot read native answer: {error}"),
        }
        assert!(Instant::now() < until, "native answer did not finish");
        std::thread::sleep(Duration::from_millis(20));
    };
    let result: Value = serde_json::from_slice(&answer).unwrap();
    assert_eq!(result["answers"]["selection"]["answers"][0], "是");
    fs::write(project.join("release-turn"), "").unwrap();
}

#[test]
fn steering_is_reserved_and_only_the_expected_turn_can_receive_it() {
    let root = fixture("current");
    let project = controlled(&root);
    let engine = Engine::start(&root);
    let running = wait_for(&engine, send_message(&engine, "run"), |s| {
        s["selected"]["tasks"][1]["turnId"] == "turn-1"
    });
    let queued = send_message(&engine, "direction");
    let task = &queued["selected"]["tasks"][2];
    assert_eq!(task["canSteer"], true);
    let mut command = json!({"type":"steer_session_message","projectId":"project-fixture","sessionId":"default-session","taskId":task["id"],"activeTaskId":running["selected"]["tasks"][1]["id"],"expectedTurnId":"old"});
    assert!(send(&engine, "stale", command.clone())["error"].is_string());
    command["expectedTurnId"] = json!("turn-1");
    let accepted = ok(&engine, "steer", command.clone());
    assert_eq!(
        accepted["snapshot"]["selected"]["tasks"][2]["steering"],
        "accepted"
    );
    ok(&engine, "again", command);
    fs::write(project.join("release-turn"), "").unwrap();
    wait_for(&engine, accepted["snapshot"].clone(), |s| {
        s["selected"]["tasks"][1]["status"] == "completed"
    });
    assert_eq!(
        fs::read_to_string(project.join("turns.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    let sent: Value =
        serde_json::from_slice(&fs::read(project.join("steering.jsonl")).unwrap()).unwrap();
    assert_eq!(sent["clientUserMessageId"], task["id"]);
    assert_eq!(sent["input"][0]["text"], "direction");
}

#[test]
fn manual_retry_requires_confirmation_and_an_inactive_original_thread() {
    let root = fixture("current");
    let project = controlled(&root);
    fs::write(project.join("reject-first-turn"), "").unwrap();
    let engine = Engine::start(&root);
    let failed = wait_for(&engine, send_message(&engine, "fail"), |s| {
        s["selected"]["tasks"][1]["status"] == "failed"
    });
    let original = &failed["selected"]["tasks"][1];
    let mut command =
        json!({"type":"retry_task","projectId":"project-fixture","taskId":original["id"]});
    assert!(send(&engine, "unconfirmed", command.clone())["error"].is_string());
    fs::remove_file(project.join("reject-first-turn")).unwrap();
    fs::write(project.join("still-active"), "").unwrap();
    command["confirmed"] = json!(true);
    assert!(send(&engine, "active", command.clone())["error"]
        .as_str()
        .is_some_and(|s| s.contains("仍在执行")));
    fs::remove_file(project.join("still-active")).unwrap();
    fs::write(project.join("release-turn"), "").unwrap();
    let retry = ok(&engine, "retry", command);
    let completed = wait_for(&engine, retry["snapshot"].clone(), |s| {
        s["selected"]["tasks"][2]["status"] == "completed"
    });
    let retried = &completed["selected"]["tasks"][2];
    assert_eq!(retried["retryOfTaskId"], original["id"]);
    assert_ne!(retried["id"], original["id"]);
    assert_eq!(retried["attempt"], 2);
    assert!(fs::read_to_string(project.join("turns.jsonl"))
        .unwrap()
        .contains("用户已核对上次执行"));
}

#[test]
fn session_selections_are_sent_to_the_native_turn_once_and_recorded() {
    let root = fixture("current");
    let project = controlled(&root);
    let skill = project.join("SKILL.md");
    fs::write(&skill, "Project review").unwrap();
    fs::write(project.join("with-plugin"), "").unwrap();
    fs::write(project.join("release-turn"), "").unwrap();
    let engine = Engine::start(&root);
    let session = json!({
        "id": "custom",
        "kind": "chat",
        "name": "复核",
        "instructions": "独立核实",
        "revision": 0,
        "tools": [],
        "skills": [{"name": "Review", "path": skill}],
        "plugins": [{"name": "Review", "id": "review@local"}]
    });
    ok(
        &engine,
        "session",
        json!({"type":"save_session","projectId":"project-fixture","session":session}),
    );
    let start = ok(
        &engine,
        "send",
        json!({"type":"send_message","projectId":"project-fixture","sessionId":"custom","mode":"codex","input":[{"type":"text","text":"Review"}]}),
    );
    let complete = wait_for(&engine, start["snapshot"].clone(), |s| {
        matches!(
            s["selected"]["tasks"][1]["status"].as_str(),
            Some("failed" | "completed")
        )
    });
    let task = &complete["selected"]["tasks"][1];
    assert_eq!(task["status"], "completed", "{}", task["error"]);
    let turn: Value =
        serde_json::from_slice(&fs::read(project.join("turns.jsonl")).unwrap()).unwrap();
    assert_eq!(turn["input"].as_array().unwrap().len(), 3);
    assert_eq!(turn["input"][1]["type"], "skill");
    assert_eq!(turn["input"][2]["path"], "plugin://review@local");
    assert_eq!(task["provenance"]["plugins"][0]["id"], "review@local");
    assert!(task["provenance"]["skills"][0]["contentSha256"].is_string());
}

#[test]
fn ambiguous_steering_never_dispatches_a_duplicate_and_a_matching_item_wins_over_a_late_reply() {
    for (flag, expected) in [
        ("mismatch-steer", "unknown"),
        ("early-steer", "accepted"),
        ("reject-steer", "queued"),
    ] {
        let root = fixture("current");
        let project = controlled(&root);
        fs::write(project.join(flag), "").unwrap();
        let engine = Engine::start(&root);
        let running = wait_for(&engine, send_message(&engine, "run"), |s| {
            s["selected"]["tasks"][1]["turnId"] == "turn-1"
        });
        let queued = send_message(&engine, "direction");
        let task = &queued["selected"]["tasks"][2];
        let command = json!({"type":"steer_session_message","projectId":"project-fixture","sessionId":"default-session","taskId":task["id"],"activeTaskId":running["selected"]["tasks"][1]["id"],"expectedTurnId":"turn-1"});
        let result = ok(&engine, "steer", command);
        let steered = &result["snapshot"]["selected"]["tasks"][2];
        if expected == "queued" {
            assert_eq!(steered["status"], expected);
        } else {
            assert_eq!(steered["steering"], expected);
        }
        fs::write(project.join("release-turn"), "").unwrap();
        let done = wait_for(&engine, result["snapshot"].clone(), |s| {
            s["selected"]["tasks"][1]["status"] == "completed"
                && (expected != "queued" || s["selected"]["tasks"][2]["status"] == "completed")
        });
        let attempts = fs::read_to_string(project.join("turns.jsonl"))
            .unwrap()
            .lines()
            .count();
        assert_eq!(attempts, if expected == "queued" { 2 } else { 1 });
        if expected == "unknown" {
            assert_eq!(
                done["selected"]["tasks"][2]["status"],
                "needs_reconciliation"
            );
            drop(engine);
            let restarted = Engine::start(&root);
            let snapshot = ok(
                &restarted,
                "again",
                json!({"type":"snapshot","projectId":"project-fixture"}),
            );
            assert_eq!(
                snapshot["snapshot"]["selected"]["tasks"][2]["steering"],
                "unknown"
            );
        }
    }
}

#[test]
fn stop_session_cancels_a_retry_during_the_native_history_check() {
    let root = fixture("current");
    let project = controlled(&root);
    fs::write(project.join("reject-first-turn"), "").unwrap();
    fs::write(project.join("hold-read"), "").unwrap();
    let engine = Engine::start(&root);
    let failed = wait_for(&engine, send_message(&engine, "fail"), |s| {
        s["selected"]["tasks"][1]["status"] == "failed"
    });
    fs::remove_file(project.join("reject-first-turn")).unwrap();
    let command = json!({"type":"retry_task","projectId":"project-fixture","taskId":failed["selected"]["tasks"][1]["id"],"confirmed":true});
    std::thread::scope(|scope| {
        let retry = scope.spawn(|| send(&engine, "check", command));
        let deadline = Instant::now() + Duration::from_secs(20);
        while !project.join("checking-retry").exists() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
        ok(
            &engine,
            "stop",
            json!({"type":"stop_session","projectId":"project-fixture","sessionId":"default-session"}),
        );
        fs::write(project.join("release-read"), "").unwrap();
        assert!(retry.join().unwrap()["error"].is_string());
    });
    let state = ok(
        &engine,
        "verify",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(
        state["snapshot"]["selected"]["tasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(!project.join("turns.jsonl").exists());
}

#[test]
fn deletion_and_reset_reject_an_active_project_with_an_outstanding_request() {
    let root = fixture("current");
    let project = controlled(&root);
    fs::write(project.join("ask-user"), "").unwrap();
    let engine = Engine::start(&root);
    let active = wait_for(&engine, send_message(&engine, "ask"), |s| {
        s["selected"]["requests"][0].is_object()
    });
    let path = &active["selected"]["project"]["root"];
    let remove = send(
        &engine,
        "delete",
        json!({"type":"delete_project","projectId":"project-fixture","confirmedRoot":path}),
    );
    assert!(remove["error"]
        .as_str()
        .is_some_and(|s| s.contains("未完成任务")));
    assert!(send(
        &engine,
        "reset",
        json!({"type":"reset_sessions","projectId":"project-fixture","confirmed":true})
    )["error"]
        .is_string());
    assert!(send(
        &engine,
        "remove-session",
        json!({"type":"delete_session","projectId":"project-fixture","sessionId":"default-session"})
    )["error"]
        .is_string());
    let next = ok(
        &engine,
        "read",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(
        next["snapshot"]["selected"]["requests"][0]["key"],
        active["selected"]["requests"][0]["key"]
    );
    assert!(project.join("app-server").exists());
    fs::write(project.join("release-turn"), "").unwrap();
}

#[test]
fn retired_workflow_commands_are_rejected_cleanly() {
    let root = fixture("current");
    let engine = Engine::start(&root);
    for retired in [
        "pause",
        "resume",
        "stop",
        "pause_node",
        "resume_node",
        "steer_node_message",
        "reset_workflow",
        "save_node",
        "delete_node",
        "move_node",
        "move_nodes",
        "save_edge",
        "save_edge_layout",
        "delete_edge",
        "save_group",
        "delete_group",
        "save_review_policy",
        "configure_template",
        "template_setup",
        "create_demo",
    ] {
        let reply = send(
            &engine,
            &format!("retired-{retired}"),
            json!({"type": retired, "projectId": "project-fixture"}),
        );
        assert!(
            reply["error"].is_string(),
            "retired command {retired} must be rejected, got: {reply}"
        );
    }
}

#[test]
fn waiting_for_browser_login_blocks_dispatch_until_cancellation() {
    let root = fixture("current");
    let project = controlled(&root);
    fs::write(root.join("app-server"), include_str!("account-server.cjs")).unwrap();
    let engine = Engine::start(&root);
    ok(&engine, "switch", json!({"type":"login"}));
    let attempted = send(
        &engine,
        "send-during-login",
        json!({"type":"send_message","projectId":"project-fixture","sessionId":"default-session","mode":"codex","input":[{"type":"text","text":"wait"}]}),
    );
    assert!(
        attempted["error"]
            .as_str()
            .is_some_and(|s| s.contains("登录")),
        "{}",
        attempted["error"]
    );
    assert!(!project.join("turns.jsonl").exists());
    ok(
        &engine,
        "cancel",
        json!({"type":"cancel_account_login","requestId":"switch"}),
    );
    fs::write(project.join("release-turn"), "").unwrap();
    wait_for(&engine, send_message(&engine, "ready"), |s| {
        s["selected"]["tasks"][1]["status"] == "completed"
    });
}

#[test]
fn a_queued_missing_attachment_is_visible_after_the_previous_turn_and_restart() {
    let root = fixture("current");
    let project = controlled(&root);
    let folder = project.join(".mixcat").join("attachments");
    fs::create_dir_all(&folder).unwrap();
    let file = folder.join("evidence.png");
    fs::write(&file, b"fixture").unwrap();
    let engine = Engine::start(&root);
    wait_for(&engine, send_message(&engine, "first"), |s| {
        s["selected"]["tasks"][1]["turnId"] == "turn-1"
    });
    let pending = ok(
        &engine,
        "next",
        json!({"type":"send_message","mode":"codex","projectId":"project-fixture","sessionId":"default-session","input":[
            {"type":"localImage","path":file,"mixcatAttachment":{"artifact_id":"example","name":"evidence.png","path":file}}
        ]}),
    );
    assert_eq!(
        pending["snapshot"]["selected"]["tasks"][2]["status"],
        "queued"
    );
    fs::remove_file(&file).unwrap();
    fs::write(project.join("release-turn"), "").unwrap();
    let after = wait_for(&engine, pending["snapshot"].clone(), |s| {
        s["selected"]["tasks"][1]["status"] == "completed"
    });
    assert_eq!(after["selected"]["tasks"][2]["status"], "waiting_review");
    assert!(after["selected"]["tasks"][2]["error"]
        .as_str()
        .is_some_and(|message| message.contains("附件")));
    drop(engine);
    let next = Engine::start(&root);
    let snapshot = ok(
        &next,
        "reopen",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(
        snapshot["snapshot"]["selected"]["tasks"][2]["status"],
        "waiting_review"
    );
    assert_eq!(
        fs::read_to_string(project.join("turns.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}
