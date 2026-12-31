#[allow(dead_code)]
mod support;
use mixcat_engine::state::{COMFY_TOOLS, SESSION_TOOLS};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
use support::Engine;

fn directory() -> PathBuf {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.runtime/engine-tests");
    fs::create_dir_all(&root).unwrap();
    let path = root.join(format!("business-{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir(&path).unwrap();
    fs::canonicalize(&path)
        .unwrap()
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .into()
}
fn reopen(root: &Path, id: &str) -> Value {
    let engine = Engine::start(root);
    ok(
        &engine,
        "reopened",
        json!({"type":"snapshot","projectId":id}),
    )["snapshot"]
        .take()
}
fn send(engine: &Engine, key: &str, command: Value) -> Value {
    engine.request(json!({"id":key,"envelope":{"id":key,"command":command}}))
}
fn ok(engine: &Engine, key: &str, command: Value) -> Value {
    let mut response = send(engine, key, command);
    assert!(response["error"].is_null(), "{key}: {}", response["error"]);
    response["result"].take()
}

#[test]
fn create_project_initializes_default_or_comfy_session_and_discovers_existing_documents() {
    let root = directory();
    let engine = Engine::start(&root);

    // 1. Default project with pre-existing Markdown document on disk.
    let default_dir = root.join("default-project");
    let existing_doc = default_dir.join("docs/design/requirements.md");
    fs::create_dir_all(existing_doc.parent().unwrap()).unwrap();
    fs::write(&existing_doc, "existing text").unwrap();

    let created = ok(
        &engine,
        "create-default",
        json!({"type":"create_project","name":"统一工作台项目","root":default_dir}),
    );
    assert_eq!(created["projectCreated"], true);
    let selected = &created["snapshot"]["selected"];
    let default_id = selected["project"]["id"].as_str().unwrap();
    assert_eq!(selected["project"]["name"], "统一工作台项目");
    assert_eq!(selected["project"]["mode"], "codex");
    assert!(selected["project"].get("template").is_none());
    assert!(selected.get("nodes").is_none());
    assert!(selected.get("edges").is_none());
    assert!(selected.get("groups").is_none());
    assert!(selected.get("reviewPolicy").is_none());

    let sessions = selected["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["id"], "default-session");
    assert_eq!(sessions[0]["kind"], "chat");
    assert_eq!(sessions[0]["primaryIssueId"], Value::Null);
    assert_eq!(sessions[0]["tools"], json!(SESSION_TOOLS));
    assert_eq!(sessions[0]["nativeThreadId"], Value::Null);
    assert_eq!(sessions[0]["historyPending"], false);
    assert_eq!(fs::read_to_string(&existing_doc).unwrap(), "existing text");
    assert_eq!(selected["managementRevision"], 1);

    let docs = ok(
        &engine,
        "discover-docs",
        json!({"type":"search_project_items","projectId":default_id,"query":{"kind":"document"}}),
    );
    assert_eq!(docs["projectItems"]["total"], 1);
    assert_eq!(
        docs["projectItems"]["items"][0]["path"],
        "docs/design/requirements.md"
    );

    // 2. ComfyUI project initializes comfy-assistant with SESSION_TOOLS + COMFY_TOOLS.
    let comfy_dir = root.join("comfy-project");
    fs::create_dir(&comfy_dir).unwrap();
    let comfy_created = ok(
        &engine,
        "create-comfy",
        json!({"type":"create_project","name":"Comfy 工作台","root":comfy_dir,"template":"comfyui"}),
    );
    let comfy_selected = &comfy_created["snapshot"]["selected"];
    assert_eq!(comfy_selected["project"]["template"], "comfyui");
    let comfy_sessions = comfy_selected["sessions"].as_array().unwrap();
    assert_eq!(comfy_sessions.len(), 1);
    assert_eq!(comfy_sessions[0]["id"], "comfy-assistant");
    assert_eq!(comfy_sessions[0]["kind"], "comfy");
    let expected_comfy_tools: Vec<&str> = SESSION_TOOLS
        .iter()
        .chain(COMFY_TOOLS.iter())
        .copied()
        .collect();
    assert_eq!(comfy_sessions[0]["tools"], json!(expected_comfy_tools));

    // 3. Retired create_demo command is rejected.
    let demo_rejected = send(&engine, "demo", json!({"type":"create_demo"}));
    assert!(demo_rejected["error"].is_string(), "{demo_rejected}");
}

#[test]
fn damaged_project_cannot_be_recreated_and_is_not_discarded_when_registering_another() {
    let root = support::fixture("unavailable");
    let engine = Engine::start(&root);
    let bad = root.join("空状态项目");
    let error = send(
        &engine,
        "bad",
        json!({"type":"create_project","name":"改名","root":bad}),
    );
    assert!(
        error["error"]
            .as_str()
            .is_some_and(|msg| msg.contains("项目状态缺失")),
        "{error}"
    );
    let project = root.join("另一个目录");
    fs::create_dir(&project).unwrap();
    ok(
        &engine,
        "fresh",
        json!({"type":"create_project","name":"另一个目录","root":project}),
    );
    drop(engine);
    let reopened = Engine::start(&root);
    let projects = ok(&reopened, "all", json!({"type":"snapshot"}));
    assert_eq!(
        projects["snapshot"]["projects"].as_array().unwrap().len(),
        4
    );
}

#[test]
fn create_rename_and_reopen_match_the_public_session_commands() {
    let root = directory();
    let project = root.join("项目 空间");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let create = json!({"type":"create_project","name":"  业务项目  ","root":project});
    let first = ok(&engine, "first", create.clone());
    assert_eq!(first["projectCreated"], true);
    let selected = &first["snapshot"]["selected"];
    let id = selected["project"]["id"].as_str().unwrap();
    assert_eq!(selected["project"]["name"], "业务项目");
    assert_eq!(selected["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(selected["sessions"][0]["id"], "default-session");
    assert_eq!(ok(&engine, "first", create.clone()), first);
    let invalid = send(
        &engine,
        "invalid",
        json!({"type":"rename_project","projectId":id,"name":" "}),
    );
    assert_eq!(
        invalid["error"],
        "项目名称不能为空，且不能超过 100 个字符。"
    );
    let renamed = ok(
        &engine,
        "rename",
        json!({"type":"rename_project","projectId":id,"name":"  新名称  "}),
    );
    assert_eq!(
        renamed["snapshot"]["selected"]["project"]["name"],
        "新名称"
    );
    let again = ok(&engine, "again", create);
    assert_eq!(again["projectCreated"], false);
    assert_eq!(again["snapshot"]["selected"]["project"]["id"], id);
    assert_eq!(again["snapshot"]["selected"]["project"]["name"], "新名称");
    assert_eq!(
        send(
            &engine,
            "reset",
            json!({"type":"reset_sessions","projectId":id,"confirmed":false})
        )["error"],
        "重置前请明确确认清空全部执行会话，此操作不可撤销。"
    );
    assert_eq!(
        send(
            &engine,
            "unknown",
            json!({"type":"read_history","projectId":id,"sessionId":"missing"})
        )["error"],
        "会话不存在。"
    );
    drop(engine);
    let next = Engine::start(&root);
    let reopened = ok(&next, "rd", json!({"type":"snapshot","projectId":id}));
    assert_eq!(
        reopened["snapshot"]["selected"]["project"],
        renamed["snapshot"]["selected"]["project"]
    );
    drop(next);
    assert_eq!(
        reopen(&root, id)["selected"],
        reopened["snapshot"]["selected"]
    );
}

fn controlled(root: &Path, project: &Path) {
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
}

fn wait_for(
    engine: &Engine,
    project: &str,
    mut snapshot: Value,
    check: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
    while !check(&snapshot["selected"]) {
        assert!(
            std::time::Instant::now() < deadline,
            "timed out: {}",
            snapshot["selected"]["tasks"]
        );
        let result = engine.request(json!({"id":"update","projectId":project,"subscribe":true,"generation":snapshot["generation"],"revision":snapshot["revision"]}));
        if result["result"].is_object() {
            snapshot = result["result"]["snapshot"].clone();
        }
    }
    snapshot
}

#[test]
fn original_thread_dispatch_history_and_confirmed_reset_use_the_same_project() {
    let root = support::fixture("current");
    let project = root.join("项目 空间");
    controlled(&root, &project);
    let engine = Engine::start(&root);
    let id = "project-fixture";
    let connected = ok(&engine, "connect", json!({"type":"connect","projectId":id}));
    assert_eq!(connected["snapshot"]["runtime"]["connected"], true);
    let message = json!({"type":"send_message","projectId":id,"sessionId":"default-session","mode":"codex","input":[{"type":"text","text":"继续核对"}]});
    let started = ok(&engine, "send", message.clone());
    wait_for(&engine, id, started["snapshot"].clone(), |s| {
        s["tasks"][1]["turnId"] == "turn-1"
    });
    let reset = json!({"type":"reset_sessions","projectId":id,"confirmed":true});
    let denied = send(&engine, "early", reset.clone());
    assert!(denied["error"].as_str().unwrap().contains("未完成任务"));
    fs::write(project.join("release-turn"), "").unwrap();
    let finished = wait_for(&engine, id, started["snapshot"].clone(), |s| {
        s["tasks"][1]["status"] == "completed"
    });
    assert_eq!(
        finished["selected"]["tasks"][1]["nativeThreadId"],
        "thread-existing"
    );
    let read = json!({"type":"read_history","projectId":id,"sessionId":"default-session"});
    for key in ["history", "again"] {
        let reply = ok(&engine, key, read.clone());
        assert_eq!(reply["historyPending"], false);
        let entries = reply["snapshot"]["selected"]["conversation"]
            .as_array()
            .unwrap();
        assert_eq!(
            entries.iter().filter(|e| e["text"] == "历史补齐").count(),
            1
        );
        assert!(entries.iter().any(|e| e["text"] == "继续核对"));
        assert_eq!(
            engine.request(json!({"id":"inspect","inspectId":key}))["result"]["result"],
            reply
        );
    }
    let cleared = ok(&engine, "clear", reset);
    let state = &cleared["snapshot"]["selected"];
    assert_eq!(state["tasks"], json!([]));
    assert_eq!(state["conversation"], json!([]));
    assert_eq!(state["sessions"][0]["nativeThreadId"], Value::Null);
    assert_eq!(state["sessions"][0]["id"], "default-session");
    assert_eq!(ok(&engine, "empty", read)["historyPending"], false);
    let next = ok(&engine, "after", message);
    let later = wait_for(&engine, id, next["snapshot"].clone(), |s| {
        s["tasks"][0]["status"] == "completed"
    });
    assert_eq!(
        later["selected"]["tasks"][0]["nativeThreadId"],
        "thread-new"
    );
    drop(engine);
    let previous = reopen(&root, id);
    assert_eq!(previous["selected"]["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(
        previous["selected"]["tasks"][0]["nativeThreadId"],
        "thread-new"
    );
}

#[test]
fn a_new_project_can_ask_for_a_decision_then_resume_on_its_own_thread() {
    let root = directory();
    let project = root.join("new");
    fs::create_dir(&project).unwrap();
    controlled(&root, &project);
    fs::write(
        project.join("business-session.mjs"),
        include_str!("business-session.mjs"),
    )
    .unwrap();
    let engine = Engine::start(&root);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","root":project,"name":"项目"}),
    );
    let id = created["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();
    let catalog = ok(
        &engine,
        "catalog",
        json!({"type":"catalog","projectId":id,"sessionId":"default-session"}),
    );
    assert_eq!(catalog["catalog"]["models"][0]["id"], "fixture");
    let first = ok(
        &engine,
        "send",
        json!({"type":"send_message","mode":"codex","projectId":id,"sessionId":"default-session","input":[{"type":"text","text":"请确认格式"}]}),
    );
    let asked = wait_for(&engine, id, first["snapshot"].clone(), |s| {
        s["tasks"][0]["status"] != "queued" && s["tasks"][0]["status"] != "running"
    });
    let state = &asked["selected"];
    assert_eq!(
        state["tasks"][0]["status"],
        "completed",
        "{:?}",
        fs::read_to_string(project.join("edge-failure"))
    );
    assert_eq!(state["humanReviews"].as_array().unwrap().len(), 1);
    assert_eq!(state["sessions"][0]["status"], "blocked");
    let review = &state["humanReviews"][0];
    assert_eq!(review["kind"], "question");
    assert_eq!(
        review["id"],
        fs::read_to_string(project.join("submitted")).unwrap()
    );
    let mut decision = json!({"type":"decide_review","projectId":id,"reviewId":review["id"],"version":review["version"],"bundleHash":"wrong","decision":"approved","comment":"选 B"});
    assert!(send(&engine, "wrong", decision.clone())["error"].is_string());
    decision["bundleHash"] = review["bundleHash"].clone();
    let admitted = ok(&engine, "answer", decision.clone());
    let result = wait_for(&engine, id, admitted["snapshot"].clone(), |s| {
        matches!(
            s["tasks"][1]["status"].as_str(),
            Some("failed" | "completed")
        )
    });
    assert_eq!(
        result["selected"]["tasks"][1]["status"],
        "completed",
        "{:?}",
        fs::read_to_string(project.join("edge-failure"))
    );
    assert_eq!(
        result["selected"]["tasks"][1]["nativeThreadId"],
        review["nativeThreadId"]
    );
    assert_eq!(result["selected"]["tasks"][1]["turnId"], "turn-2");
    assert_eq!(ok(&engine, "answer", decision), admitted);
    drop(engine);
    let reopened = reopen(&root, id);
    assert_eq!(
        reopened["selected"]["humanReviews"][0]["decision"]["comment"],
        "选 B"
    );
    assert_eq!(reopened["selected"]["tasks"].as_array().unwrap().len(), 2);
}

#[test]
fn session_crud_preserves_revisions_and_survives_engine_reopen() {
    let root = directory();
    let project = root.join("sessions");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","name":"会话编辑","root":project}),
    );
    let id = created["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();

    // Create a second chat session.
    let added = ok(
        &engine,
        "add-session",
        json!({
            "type": "save_session",
            "projectId": id,
            "session": {
                "id": "audit",
                "kind": "chat",
                "primaryIssueId": null,
                "name": "独立复核",
                "instructions": "独立核实成果",
                "revision": 0,
                "tools": SESSION_TOOLS,
                "skills": [],
                "plugins": []
            }
        }),
    )["snapshot"]["selected"]
        .clone();
    assert_eq!(added["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(added["sessions"][1]["id"], "audit");
    assert_eq!(added["sessions"][1]["revision"], 1);

    // Stale revision is rejected cleanly.
    let stale = send(
        &engine,
        "stale-session",
        json!({
            "type": "save_session",
            "projectId": id,
            "session": {
                "id": "audit",
                "kind": "chat",
                "primaryIssueId": null,
                "name": "过期编辑",
                "instructions": "不应覆盖",
                "revision": 0,
                "tools": SESSION_TOOLS
            }
        }),
    );
    assert!(stale["error"].is_string(), "{stale}");

    // Valid revision update increments revision to 2.
    let updated = ok(
        &engine,
        "edit-session",
        json!({
            "type": "save_session",
            "projectId": id,
            "session": {
                "id": "audit",
                "kind": "chat",
                "primaryIssueId": null,
                "name": "独立复核 v2",
                "instructions": "深度核实成果",
                "revision": 1,
                "tools": SESSION_TOOLS
            }
        }),
    )["snapshot"]["selected"]
        .clone();
    assert_eq!(updated["sessions"][1]["name"], "独立复核 v2");
    assert_eq!(updated["sessions"][1]["revision"], 2);

    // Reopen fresh engine and verify updated session persisted, then delete it.
    drop(engine);
    let reopened = Engine::start(&root);
    let snap = ok(
        &reopened,
        "snap-after-reopen",
        json!({"type":"snapshot","projectId":id}),
    )["snapshot"]["selected"]
        .clone();
    assert_eq!(snap["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(snap["sessions"][1]["name"], "独立复核 v2");
    assert_eq!(snap["sessions"][1]["revision"], 2);

    let after_delete = ok(
        &reopened,
        "delete-audit",
        json!({"type":"delete_session","projectId":id,"sessionId":"audit"}),
    )["snapshot"]["selected"]
        .clone();
    assert_eq!(after_delete["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(after_delete["sessions"][0]["id"], "default-session");
    drop(reopened);

    let final_snap = reopen(&root, id);
    assert_eq!(
        final_snap["selected"]["sessions"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        final_snap["selected"]["activities"],
        after_delete["activities"]
    );
}

#[test]
fn reset_can_be_retried_after_a_rejected_write_without_reopening_the_engine() {
    let root = support::fixture("current");
    let engine = Engine::start(&root);
    let db =
        rusqlite::Connection::open(root.join("项目 空间/.mixcat/state/project.sqlite")).unwrap();
    let cmd = json!({"type":"reset_sessions","projectId":"project-fixture","confirmed":true});
    db.execute_batch("CREATE TRIGGER reject_reset BEFORE UPDATE ON project_state BEGIN SELECT RAISE(ABORT, 'injected reset failure'); END;").unwrap();
    let failed = send(&engine, "first", cmd.clone());
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("injected reset failure"));
    let unchanged = ok(
        &engine,
        "read",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(
        unchanged["snapshot"]["selected"]["tasks"][0]["id"],
        "task-existing"
    );
    db.execute_batch("DROP TRIGGER reject_reset;").unwrap();
    assert_eq!(
        ok(&engine, "retry", cmd)["snapshot"]["selected"]["tasks"],
        json!([])
    );
}

#[test]
fn project_names_follow_the_original_javascript_whitespace_rules() {
    let root = directory();
    let project = root.join("names");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let invalid = send(
        &engine,
        "empty",
        json!({"type":"create_project","name":"\u{feff}","root":project}),
    );
    assert!(invalid["error"].is_string());
    let valid = ok(
        &engine,
        "valid",
        json!({"type":"create_project","name":"\u{feff} 名称\u{feff}","root":project}),
    );
    assert_eq!(valid["snapshot"]["selected"]["project"]["name"], "名称");
}

#[test]
fn active_turn_can_be_interrupted_while_history_is_blocked() {
    let root = support::fixture("current");
    let project = root.join("项目 空间");
    controlled(&root, &project);
    let engine = Engine::start(&root);
    let sent = ok(
        &engine,
        "sent",
        json!({"type":"send_message","mode":"codex","sessionId":"default-session","projectId":"project-fixture","input":[{"type":"text","text":"继续"}]}),
    );
    wait_for(
        &engine,
        "project-fixture",
        sent["snapshot"].clone(),
        |state| state["tasks"][1]["turnId"] == "turn-1",
    );
    fs::write(project.join("hold-history"), "").unwrap();
    let ready = engine.ready.clone();
    let reader = std::thread::spawn(move || {
        support::request(
            &ready["address"],
            json!({"id":"wait","token":ready["token"],"envelope":{"id":"slow","command":{"type":"read_history","projectId":"project-fixture","sessionId":"default-session"}}}),
        )
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !project.join("history-pending").exists() {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    ok(
        &engine,
        "pause",
        json!({"type":"pause_session","projectId":"project-fixture","sessionId":"default-session"}),
    );
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !project.join("interrupt-seen").exists() && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let observed = project.join("interrupt-seen").exists();
    fs::write(project.join("release-history"), "").unwrap();
    let read = reader.join().unwrap();
    assert!(observed, "a slow native history read blocked the interrupt");
    assert_eq!(read["result"]["historyPending"], true);
}

#[test]
fn first_dispatch_failure_releases_the_fresh_thread_for_reconciliation() {
    let root = support::fixture("fresh");
    let project = root.join("项目 空间");
    controlled(&root, &project);
    fs::write(project.join("reject-first-turn"), "").unwrap();
    let engine = Engine::start(&root);
    let started = ok(
        &engine,
        "start",
        json!({"type":"start","projectId":"project-fixture","mode":"codex","sessionId":"default-session","instruction":"失败后核对"}),
    );
    let snapshot = wait_for(
        &engine,
        "project-fixture",
        started["snapshot"].clone(),
        |state| {
            matches!(
                state["tasks"][0]["status"].as_str(),
                Some("needs_reconciliation" | "failed")
            )
        },
    );
    assert_eq!(
        snapshot["selected"]["tasks"][0]["nativeThreadId"],
        "thread-new"
    );
    let history = ok(
        &engine,
        "read",
        json!({"type":"read_history","projectId":"project-fixture","sessionId":"default-session"}),
    );
    assert_eq!(history["historyPending"], false);
    assert!(history["snapshot"]["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["text"] == "历史补齐"));
}

#[test]
fn reset_receipt_survives_other_commands_without_resetting_new_history() {
    let root = support::fixture("current");
    let engine = Engine::start(&root);
    let reset = json!({"type":"reset_sessions","confirmed":true,"projectId":"project-fixture"});
    let first = ok(&engine, "reset-once", reset.clone());
    for n in 0..40 {
        ok(
            &engine,
            &format!("read-{n}"),
            json!({"type":"snapshot","projectId":"project-fixture"}),
        );
    }
    let kept = engine.request(json!({"id":"inspect","inspectId":"reset-once"}));
    assert_eq!(kept["result"]["status"], "succeeded");
    assert_eq!(ok(&engine, "reset-once", reset), first);
}

#[test]
fn delayed_history_does_not_hold_the_dispatcher_or_overwrite_concurrent_edits() {
    let root = support::fixture("current");
    let project = root.join("项目 空间");
    controlled(&root, &project);
    fs::write(project.join("hold-history"), "").unwrap();
    let engine = Engine::start(&root);
    let ready = engine.ready.clone();
    let handle = std::thread::spawn(move || {
        support::request(
            &ready["address"],
            json!({"id":"wait","token":ready["token"],"envelope":{"id":"slow","command":{"type":"read_history","projectId":"project-fixture","sessionId":"default-session"}}}),
        )
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while !project.join("history-pending").exists() {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(
        engine.request(json!({"id":"inspect","inspectId":"slow"}))["result"]["status"],
        "running"
    );
    let reset = send(
        &engine,
        "reset",
        json!({"type":"reset_sessions","confirmed":true,"projectId":"project-fixture"}),
    );
    assert!(reset["error"].as_str().unwrap().contains("未完成"));
    ok(
        &engine,
        "rename",
        json!({"type":"rename_project","projectId":"project-fixture","name":"新项目名"}),
    );
    fs::write(project.join("release-history"), "").unwrap();
    let read = handle.join().unwrap();
    assert_eq!(read["result"]["historyPending"], true);
    assert_eq!(
        read["result"]["snapshot"]["selected"]["project"]["name"],
        "新项目名"
    );
    let again = ok(
        &engine,
        "reload",
        json!({"type":"read_history","projectId":"project-fixture","sessionId":"default-session"}),
    );
    assert_eq!(again["historyPending"], false);
    assert!(again["snapshot"]["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["text"] == "历史补齐"));
}
