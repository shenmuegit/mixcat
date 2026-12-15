#[allow(dead_code)]
mod support;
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
fn comparable(mut selected: Value) -> Value {
    for key in ["id", "updatedAt", "root"] {
        selected["project"].as_object_mut().unwrap().remove(key);
    }
    selected
}

#[test]
fn original_project_templates_match_including_layout_and_existing_files() {
    let examples =
        serde_json::from_str::<Value>(include_str!("records/business-templates.json")).unwrap();
    let root = directory();
    let engine = Engine::start(&root);
    for (template, original) in examples.as_object().unwrap() {
        let project = root.join(template);
        fs::create_dir(&project).unwrap();
        let existing = project.join("docs/design/requirements.md");
        if template == "web-product" {
            fs::create_dir_all(existing.parent().unwrap()).unwrap();
            fs::write(&existing, "existing text").unwrap();
        }
        let mut command =
            json!({"type":"create_project","name":"__MIXCAT_PROJECT_NAME__","root":project});
        match template.as_str() {
            "demo" => command = json!({"type":"create_demo"}),
            "default" => {}
            _ => command["template"] = json!(template),
        }
        let reply = ok(&engine, template, command);
        let actual = comparable(reply["snapshot"]["selected"].clone());
        let reference = comparable(original.clone());
        for key in reference.as_object().unwrap().keys() {
            assert_eq!(actual[key], reference[key], "{template} {key}");
        }
        assert_eq!(actual, reference);
        if template == "web-product" {
            assert_eq!(fs::read_to_string(&existing).unwrap(), "existing text");
            assert!(
                fs::read_to_string(project.join(".planning/mvp-001/task_plan.md"))
                    .unwrap()
                    .contains("__MIXCAT_PROJECT_NAME__")
            );
        }
    }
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
fn create_rename_and_reopen_match_the_original_public_commands() {
    let original =
        serde_json::from_str::<Value>(include_str!("records/business-cases.json")).unwrap();
    assert_eq!(original["first"]["projectCreated"], true);
    assert_eq!(original["renamed"]["selected"]["project"]["name"], "新名称");
    assert!(original["invalid"]["error"].is_string());
    let root = directory();
    let project = root.join("项目 空间");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let create = json!({"type":"create_project","name":"  业务项目  ","root":project});
    let first = ok(&engine, "first", create.clone());
    assert_eq!(first["projectCreated"], true);
    let selected = &first["snapshot"]["selected"];
    let id = selected["project"]["id"].as_str().unwrap();
    assert_eq!(
        comparable(selected.clone()),
        comparable(original["first"]["selected"].clone())
    );
    assert_eq!(ok(&engine, "first", create.clone()), first);
    let invalid = send(
        &engine,
        "invalid",
        json!({"type":"rename_project","projectId":id,"name":" "}),
    );
    assert_eq!(invalid["error"], original["invalid"]["error"]);
    let renamed = ok(
        &engine,
        "rename",
        json!({"type":"rename_project","projectId":id,"name":"  新名称  "}),
    );
    assert_eq!(
        comparable(renamed["snapshot"]["selected"].clone()),
        comparable(original["renamed"]["selected"].clone())
    );
    let again = ok(&engine, "again", create);
    assert_eq!(again["projectCreated"], false);
    assert_eq!(again["snapshot"]["selected"]["project"]["id"], id);
    assert_eq!(again["snapshot"]["selected"]["project"]["name"], "新名称");
    assert_eq!(
        send(
            &engine,
            "reset",
            json!({"type":"reset_workflow","projectId":id,"confirmed":false})
        )["error"],
        original["reset"]["error"]
    );
    assert_eq!(
        send(
            &engine,
            "unknown",
            json!({"type":"read_history","projectId":id,"nodeId":"missing"})
        )["error"],
        original["emptyHistory"]["error"]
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
        let result=engine.request(json!({"id":"update","projectId":project,"subscribe":true,"generation":snapshot["generation"],"revision":snapshot["revision"]}));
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
    let message = json!({"type":"send_message","projectId":id,"nodeId":"node-review","mode":"codex","input":[{"type":"text","text":"继续核对"}]});
    let started = ok(&engine, "send", message.clone());
    wait_for(&engine, id, started["snapshot"].clone(), |s| {
        s["tasks"][1]["turnId"] == "turn-1"
    });
    let reset = json!({"type":"reset_workflow","projectId":id,"confirmed":true});
    let denied = send(&engine, "early", reset.clone());
    assert!(denied["error"].as_str().unwrap().contains("未完成任务"));
    fs::write(project.join("release-turn"), "").unwrap();
    let finished = wait_for(&engine, id, started["snapshot"].clone(), |s| {
        s["tasks"][1]["status"] == "completed"
    });
    assert_eq!(
        finished["selected"]["tasks"][1]["threadId"],
        "thread-existing"
    );
    let read = json!({"type":"read_history","projectId":id,"nodeId":"node-review"});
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
    assert_eq!(state["nodes"][0]["threadId"], Value::Null);
    assert_eq!(state["nodes"][0]["id"], "node-review");
    assert_eq!(ok(&engine, "empty", read)["historyPending"], false);
    let next = ok(&engine, "after", message);
    let later = wait_for(&engine, id, next["snapshot"].clone(), |s| {
        s["tasks"][0]["status"] == "completed"
    });
    assert_eq!(later["selected"]["tasks"][0]["threadId"], "thread-new");
    drop(engine);
    let previous = reopen(&root, id);
    assert_eq!(previous["selected"]["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(previous["selected"]["tasks"][0]["threadId"], "thread-new");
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
        json!({"type":"catalog","projectId":id,"nodeId":"plan"}),
    );
    assert_eq!(catalog["catalog"]["models"][0]["id"], "fixture");
    let first = ok(
        &engine,
        "send",
        json!({"type":"send_message","mode":"codex","projectId":id,"nodeId":"plan","input":[{"type":"text","text":"请确认格式"}]}),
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
    assert_eq!(state["edges"].as_array().unwrap().len(), 1);
    assert_eq!(state["nodes"][0]["status"], "blocked");
    let review = &state["humanReviews"][0];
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
        result["selected"]["tasks"][1]["threadId"],
        review["threadId"]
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
    assert_eq!(reopened["selected"]["edges"][0]["id"], "plan-write");
}

#[test]
fn demonstration_finishes_the_revision_cycle_without_an_account() {
    let root = directory();
    let engine = Engine::start(&root);
    let project = ok(&engine, "demo", json!({"type":"create_demo"}));
    let id = project["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();
    let started = ok(
        &engine,
        "run",
        json!({"type":"start","mode":"demo","projectId":id,"nodeId":"plan","instruction":"整理上线清单"}),
    );
    let finished = wait_for(&engine, id, started["snapshot"].clone(), |s| {
        s["project"]["status"] == "completed" || s["project"]["status"] == "blocked"
    });
    let selected = &finished["selected"];
    assert_eq!(selected["project"]["mode"], "demo");
    assert_eq!(
        selected["messages"].as_array().unwrap().len(),
        4,
        "{}",
        selected["tasks"]
    );
    let tasks = selected["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 5);
    assert!(tasks.iter().all(|t| t["status"] == "completed"));
    assert_eq!(tasks[2]["threadId"], tasks[4]["threadId"]);
    assert_eq!(tasks[4]["result"]["verdict"], "approved");
    let history = ok(
        &engine,
        "demo-history",
        json!({"type":"read_history","projectId":id,"nodeId":"plan"}),
    );
    assert_eq!(history["historyPending"], false);
    drop(engine);
    let old = reopen(&root, id);
    assert_eq!(old["selected"]["messages"].as_array().unwrap().len(), 4);
    assert_eq!(old["selected"]["tasks"][4]["result"]["verdict"], "approved");
}

#[test]
fn grouped_workflow_survives_restart_with_its_coordinator_and_edges() {
    let root = support::fixture("edges");
    let engine = Engine::start(&root);
    let project = "project-fixture";
    let saved = ok(
        &engine,
        "group",
        json!({"type":"save_group","projectId":project,
        "group":{"id":"team","name":"Review","nodeIds":["node-review","node-write"],
        "coordinatorNodeId":"node-review","revision":0}}),
    );
    let graph = &saved["snapshot"]["selected"];
    assert_eq!(graph["groups"][0]["coordinatorNodeId"], "node-review");
    assert_eq!(graph["edges"].as_array().unwrap().len(), 2);
    drop(engine);
    let reopened = Engine::start(&root);
    let reply = ok(
        &reopened,
        "snapshot",
        json!({"type":"snapshot","projectId":project}),
    );
    for key in ["nodes", "edges", "groups"] {
        assert_eq!(reply["snapshot"]["selected"][key], graph[key], "{key}");
    }
}

#[test]
fn workflow_edits_keep_revisions_and_a_fresh_engine_sees_the_committed_graph() {
    let root = directory();
    let project = root.join("graph");
    fs::create_dir(&project).unwrap();
    let engine = Engine::start(&root);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","name":"编辑","root":project}),
    );
    let id = created["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();
    let edit = |key: &str, mut command: Value| {
        command["projectId"] = json!(id);
        ok(&engine, key, command)["snapshot"]["selected"].clone()
    };
    let added = edit(
        "new",
        json!({"type":"save_node","node":{"id":"audit","name":"复核","instructions":"独立核实","revision":0,"position":{"x":10,"y":20},"tools":[],"resultSchema":{}}}),
    );
    assert_eq!(added["nodes"][3]["revision"], 1);
    let edge = json!({"id":"link","revision":0,"sourceNodeId":"review","targetNodeId":"audit","condition":"请复核"});
    edit("edge", json!({"type":"save_edge","edge":edge}));
    let rejected = send(
        &engine,
        "stale",
        json!({"type":"save_edge","projectId":id,"edge":edge}),
    );
    assert!(rejected["error"].is_string());
    let group = json!({"id":"group","name":"复核小组","nodeIds":["review","audit"],"coordinatorNodeId":"audit","revision":0});
    edit("group", json!({"type":"save_group","group":group}));
    edit(
        "pos",
        json!({"type":"move_node","nodeId":"audit","position":{"x":70,"y":80}}),
    );
    let moved = edit(
        "move",
        json!({"type":"move_nodes","positions":[{"nodeId":"review","position":{"x":11,"y":12}},{"nodeId":"audit","position":{"x":99,"y":100}}]}),
    );
    assert_eq!(moved["nodes"][3]["position"], json!({"x":99,"y":100}));
    assert_eq!(moved["nodes"][3]["revision"], 1);
    assert_eq!(moved["groups"][0]["coordinatorNodeId"], "audit");
    edit(
        "ungroup",
        json!({"type":"delete_group","groupId":"group","revision":1}),
    );
    edit("delete-edge", json!({"type":"delete_edge","edgeId":"link"}));
    let last = edit("delete", json!({"type":"delete_node","nodeId":"audit"}));
    assert_eq!(last["archivedNodes"][0]["id"], "audit");
    drop(engine);
    let old = reopen(&root, id);
    for key in ["archivedNodes", "edges", "groups", "activities"] {
        assert_eq!(old["selected"][key], last[key]);
    }
}

#[test]
fn reset_can_be_retried_after_a_rejected_write_without_reopening_the_engine() {
    let root = support::fixture("current");
    let engine = Engine::start(&root);
    let db =
        rusqlite::Connection::open(root.join("项目 空间/.mixcat/state/workflow.sqlite")).unwrap();
    let cmd = json!({"type":"reset_workflow","projectId":"project-fixture","confirmed":true});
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
        json!({"type":"send_message","mode":"codex","nodeId":"node-review","projectId":"project-fixture","input":[{"type":"text","text":"继续"}]}),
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
            json!({"id":"wait","token":ready["token"],"envelope":{"id":"slow","command":{"type":"read_history","projectId":"project-fixture","nodeId":"node-review"}}}),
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
        json!({"type":"pause","projectId":"project-fixture"}),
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
        json!({"type":"start","projectId":"project-fixture","mode":"codex","nodeId":"node-review","instruction":"失败后核对"}),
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
    assert_eq!(snapshot["selected"]["tasks"][0]["threadId"], "thread-new");
    let history = ok(
        &engine,
        "read",
        json!({"type":"read_history","projectId":"project-fixture","nodeId":"node-review"}),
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
    let reset = json!({"type":"reset_workflow","confirmed":true,"projectId":"project-fixture"});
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
            json!({"id":"wait","token":ready["token"],"envelope":{"id":"slow","command":{"type":"read_history","projectId":"project-fixture","nodeId":"node-review"}}}),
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
        json!({"type":"reset_workflow","confirmed":true,"projectId":"project-fixture"}),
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
        json!({"type":"read_history","projectId":"project-fixture","nodeId":"node-review"}),
    );
    assert_eq!(again["historyPending"], false);
    assert!(again["snapshot"]["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["text"] == "历史补齐"));
}
