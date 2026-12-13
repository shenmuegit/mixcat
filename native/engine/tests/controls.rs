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
        assert!(Instant::now() < until, "expected update was not published");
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
    ok(engine,id,json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex","input":[{"type":"text","text":id}]}))["snapshot"].clone()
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
    assert_eq!(request["nodeId"], "node-review");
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
    // appendFileSync creates the file before publishing its first JSONL record.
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
    let mut command = json!({"type":"steer_node_message","projectId":"project-fixture","nodeId":"node-review","taskId":task["id"],"activeTaskId":running["selected"]["tasks"][1]["id"],"expectedTurnId":"old"});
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
fn template_inspection_and_configuration_use_the_project_catalog() {
    let root = empty();
    let project = root.join("项目 空间");
    fs::create_dir(&project).unwrap();
    controlled(&root);
    let engine = Engine::start(&root);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","name":"调研","root":project,"template":"research-analysis"}),
    );
    let id = &created["snapshot"]["selected"]["project"]["id"];
    let report = ok(
        &engine,
        "inspect",
        json!({"type":"template_setup","phase":"inspect","projectId":id}),
    );
    assert!(report["templateSetup"].is_object());
    let configured = ok(
        &engine,
        "configure",
        json!({"type":"configure_template","projectId":id}),
    );
    assert!(configured["catalog"].is_object());
    let stale = send(
        &engine,
        "stale-hook",
        json!({"type":"trust_hooks","projectId":id,"hooks":[{"key":"absent","currentHash":"old"}]}),
    );
    assert!(stale["error"]
        .as_str()
        .is_some_and(|error| error.contains("变化")));
}

#[test]
fn node_selections_are_sent_to_the_native_turn_once_and_recorded() {
    let root = fixture("current");
    let project = controlled(&root);
    let skill = project.join("SKILL.md");
    fs::write(&skill, "Project review").unwrap();
    fs::write(project.join("with-plugin"), "").unwrap();
    fs::write(project.join("release-turn"), "").unwrap();
    let engine = Engine::start(&root);
    let node = json!({"id":"custom","name":"复核","instructions":"独立核实","revision":0,"position":{"x":10,"y":20},"tools":[],"resultSchema":{},"skills":[{"name":"Review","path":skill}],"plugins":[{"name":"Review","id":"review@local"}]});
    ok(
        &engine,
        "node",
        json!({"type":"save_node","projectId":"project-fixture","node":node}),
    );
    let start = ok(
        &engine,
        "send",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"custom","mode":"codex","input":[{"type":"text","text":"Review"}]}),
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
        let command = json!({"type":"steer_node_message","projectId":"project-fixture","nodeId":"node-review","taskId":task["id"],"activeTaskId":running["selected"]["tasks"][1]["id"],"expectedTurnId":"turn-1"});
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
fn stop_cancels_a_retry_during_the_native_history_check() {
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
            json!({"type":"stop","projectId":"project-fixture"}),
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
        json!({"type":"reset_workflow","projectId":"project-fixture","confirmed":true})
    )["error"]
        .is_string());
    assert!(send(
        &engine,
        "remove-node",
        json!({"type":"delete_node","projectId":"project-fixture","nodeId":"node-review"})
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
fn answering_during_template_configuration_does_not_invalidate_the_project_state() {
    let root = empty();
    fs::create_dir(root.join("项目 空间")).unwrap();
    let project = controlled(&root);
    fs::write(project.join("ask-during-catalog"), "").unwrap();
    let engine = Engine::start(&root);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","name":"调研","root":project,"template":"research-analysis"}),
    );
    let id = &created["snapshot"]["selected"]["project"]["id"];
    std::thread::scope(|scope| {
        let configuring = scope.spawn(|| {
            send(
                &engine,
                "configure",
                json!({"type":"configure_template","projectId":id}),
            )
        });
        let asked = wait_for(&engine, created["snapshot"].clone(), |s| {
            s["selected"]["requests"][0].is_object()
        });
        let request = &asked["selected"]["requests"][0];
        ok(
            &engine,
            "answer",
            json!({"type":"respond_native","projectId":id,"requestKey":request["key"],"result":{"answers":{"selection":{"answers":["是"]}}}}),
        );
        let response = configuring.join().unwrap();
        assert!(response["error"].is_null(), "{}", response["error"]);
        assert!(response["result"]["catalog"].is_object());
    });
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
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex","input":[{"type":"text","text":"wait"}]}),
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
        json!({"type":"send_message","mode":"codex","projectId":"project-fixture","nodeId":"node-review","input":[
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
