#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use support::Engine;

fn start() -> (Engine, PathBuf, PathBuf) {
    let parent = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime")
        .join("feed-commands");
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
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    fs::create_dir_all(&parent).unwrap();
    let root = parent.join(format!("case-{:032x}", u128::from_be_bytes(bytes)));
    fs::create_dir(&root).unwrap();
    let work = root.join("采集");
    fs::create_dir(&work).unwrap();
    let host = root.join("host-codex");
    fs::create_dir(&host).unwrap();
    fs::write(
        host.join("auth.json"),
        json!({"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}})
            .to_string(),
    )
    .unwrap();
    for folder in [&work, &root] {
        fs::write(folder.join("app-server"), include_str!("feed-controls.cjs")).unwrap();
    }
    (Engine::start(&root), root, work)
}

fn send(engine: &Engine, key: &str, command: Value) -> Value {
    engine.request(json!({"id":key,"envelope":{"id":key,"command":command}}))
}
fn ok(engine: &Engine, key: &str, command: Value) -> Value {
    let result = send(engine, key, command);
    assert!(result["error"].is_null(), "{key}: {}", result["error"]);
    result["result"]["feed"].clone()
}
fn create(engine: &Engine, dir: &Path, text: &str) -> Value {
    ok(
        engine,
        "create",
        json!({"type":"create_feed_collection","requestId":"new","name":"目标","directory":dir,"instruction":"仅受控采集","input":{"text":text}}),
    )
}
fn wait(engine: &Engine, collection: &Value, check: impl Fn(&Value) -> bool) -> Value {
    let until = Instant::now() + Duration::from_secs(42);
    static READ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    loop {
        let key = format!(
            "read-{}",
            READ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let detail = ok(
            engine,
            &key,
            json!({"type":"get_feed_collection","collectionId":collection}),
        );
        if check(&detail["collection"]) {
            return detail["collection"].clone();
        }
        assert!(
            Instant::now() < until,
            "no update: {}",
            detail["collection"]
        );
        let snap = &detail["snapshot"];
        engine.request(json!({"id":"wait","subscribeFeed":true,"generation":snap["generation"],"revision":snap["revision"]}));
    }
}

#[test]
fn manual_admission_steering_and_stop_persist_in_the_original_queue() {
    let (engine, root, work) = start();
    let created = create(&engine, &work, "hold");
    let id = &created["admission"]["collectionId"];
    let run = &created["admission"]["runId"];
    assert_eq!(created["collection"]["collection"]["id"], *id);
    wait(&engine, id, |d| d["activeRun"]["status"] == "running");
    let message = ok(
        &engine,
        "msg",
        json!({"type":"send_feed_message","requestId":"msg","collectionId":id,"input":{"text":"new direction"}}),
    );
    let request = json!({"type":"steer_feed_run","requestId":"guide","runId":message["admission"]["runId"],"activeRunId":run});
    let guide = ok(&engine, "steer", request.clone());
    assert_eq!(guide["run"]["dispatchState"], "acknowledged");
    assert_eq!(ok(&engine, "replay", request)["run"]["status"], "steered");
    assert_eq!(
        fs::read_to_string(work.join("guidance"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    ok(
        &engine,
        "stop",
        json!({"type":"stop_feed_run","requestId":"stop","runId":run}),
    );
    let held = wait(&engine, id, |d| d["activeRun"].is_null());
    assert_eq!(held["collection"]["queueHeld"], true);
    let pending = ok(
        &engine,
        "more",
        json!({"type":"run_feed_collection","requestId":"again","collectionId":id,"input":{"text":"resume"}}),
    );
    assert_eq!(
        fs::read_to_string(work.join("starts"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    drop(engine);
    let next = Engine::start(&root);
    ok(
        &next,
        "continue",
        json!({"type":"continue_feed_queue","collectionId":id,"requestId":"continue"}),
    );
    wait(&next, id, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });
    let runs = ok(
        &next,
        "runs",
        json!({"type":"list_feed_runs","collectionId":id}),
    );
    let attempts = runs["runs"]["items"].as_array().unwrap();
    assert!(attempts
        .iter()
        .any(|r| r["id"] == pending["admission"]["runId"] && r["status"] == "completed"));
    assert!(attempts
        .iter()
        .any(|r| r["id"] == *run && r["status"] == "stopped"));
}

#[test]
fn feed_question_is_scoped_to_the_run_and_history_cursors_are_local() {
    let (engine, _, work) = start();
    let created = create(&engine, &work, "question");
    let id = &created["admission"]["collectionId"];
    let asked = wait(&engine, id, |d| d["requests"][0]["key"].is_string());
    let answer = json!({"type":"respond_feed_native","collectionId":id,"requestKey":asked["requests"][0]["key"],"result":{"answers":{"q":{"answers":["是"]}}}});
    ok(&engine, "respond", answer.clone());
    assert!(send(&engine, "stale", answer)["error"].is_string());
    wait(&engine, id, |d| d["activeRun"].is_null());
    let history = json!({"type":"load_feed_native_history","collectionId":id});
    let first = ok(&engine, "history", history.clone());
    let cursor = &first["nativeHistory"]["nextCursor"];
    assert!(cursor.is_string() && *cursor != "native-next");
    let mut next = history.clone();
    next["cursor"] = cursor.clone();
    assert!(ok(&engine, "next", next.clone())["nativeHistory"]["nextCursor"].is_null());
    assert!(send(&engine, "reused", next)["error"].is_string());
    let data = ok(
        &engine,
        "list-history",
        json!({"type":"read_feed_history","collectionId":id}),
    );
    assert!(data["history"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["text"] == "补齐记录"));
    assert_eq!(
        fs::read_to_string(work.join("answers"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
fn disconnected_feed_turn_is_reconciled_without_dispatching_again() {
    let (engine, _, work) = start();
    let created = create(&engine, &work, "disconnect");
    let id = &created["admission"]["collectionId"];
    let run = &created["admission"]["runId"];
    wait(&engine, id, |d| {
        d["activeRun"]["status"] == "needs_reconciliation"
    });
    let request = json!({"type":"reconcile_feed_run","runId":run,"requestId":"reconcile"});
    for key in ["confirm", "repeat"] {
        assert_eq!(
            ok(&engine, key, request.clone())["run"]["status"],
            "completed"
        );
    }
    assert_eq!(
        fs::read_to_string(work.join("starts"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
fn selected_capabilities_must_be_discovered_before_feed_dispatch() {
    let (engine, _, work) = start();
    let account = ok(&engine, "models", json!({"type":"feed_capabilities"}));
    assert_eq!(account["capabilities"]["models"][0]["id"], "feed-model");
    let caps = json!({"model":"feed-model","skills":[{"name":"summarize","path":"controlled/SKILL.md"}],"plugins":[{"name":"example","id":"example@approved"}]});
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_feed_collection","requestId":"cap","name":"目标","directory":work,"instruction":"仅受控采集","input":{"text":"first"},"capabilities":caps}),
    );
    let id = &created["admission"]["collectionId"];
    wait(&engine, id, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });
    assert_eq!(
        fs::read_to_string(work.join("installs")).ok().as_deref(),
        Some("example")
    );
    let sent: Value =
        serde_json::from_str(&fs::read_to_string(work.join("starts")).unwrap()).unwrap();
    assert_eq!(sent["model"], "feed-model");
    assert!(sent["input"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["type"] == "mention" && p["path"] == "plugin://example@approved"));
    assert!(sent["input"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["type"] == "skill" && p["name"] == "summarize"));
    let catalog = ok(
        &engine,
        "catalog",
        json!({"type":"feed_capabilities","collectionId":id}),
    );
    assert_eq!(
        catalog["capabilities"]["plugins"][0]["id"],
        "example@approved"
    );
    assert_eq!(catalog["capabilities"]["plugins"][0]["installed"], true);
    let mut invalid = caps.clone();
    invalid["skills"][0]["name"] = json!("other");
    ok(
        &engine,
        "next",
        json!({"type":"run_feed_collection","collectionId":id,"requestId":"bad","input":{"text":"rejected","capabilities":invalid}}),
    );
    wait(&engine, id, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });
    assert_eq!(
        fs::read_to_string(work.join("starts"))
            .unwrap()
            .lines()
            .count(),
        1
    );
    assert_eq!(
        fs::read_to_string(work.join("installs")).unwrap(),
        "example"
    );
}

#[test]
fn queue_commands_schedule_and_capability_provenance_use_the_same_collection() {
    let (engine, _root, work) = start();
    let first = create(&engine, &work, "hold");
    let collection = &first["admission"]["collectionId"];
    wait(&engine, collection, |d| {
        d["activeRun"]["status"] == "running"
    });
    let page = ok(
        &engine,
        "page",
        json!({"type":"list_feed_collections","limit":10}),
    );
    assert_eq!(page["collectionPage"]["items"][0]["id"], *collection);
    let detail = ok(
        &engine,
        "details",
        json!({"type":"get_feed_collection","collectionId":collection}),
    );
    let revision = detail["collection"]["collection"]["revision"].clone();
    let planned = ok(
        &engine,
        "schedule",
        json!({"type":"set_feed_schedule","collectionId":collection,"requestId":"daily","expectedRevision":revision,"schedule":{"frequency":"daily","enabled":true,"time":"08:20","timeZone":"Asia/Shanghai"}}),
    );
    assert!(planned["collection"]["collection"]["nextDueAt"].is_string());
    let run = ok(
        &engine,
        "queue",
        json!({"type":"send_feed_message","collectionId":collection,"requestId":"later","input":{"text":"later"}}),
    );
    let cancelled = ok(
        &engine,
        "cancel",
        json!({"type":"cancel_feed_run","runId":run["admission"]["runId"],"requestId":"cancel"}),
    );
    assert_eq!(cancelled["run"]["status"], "cancelled");
    let history = ok(
        &engine,
        "history",
        json!({"type":"read_feed_history","collectionId":collection}),
    );
    assert!(history["history"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["rawItem"]["type"] == "runtimeCapabilities"));
    let compare = send(
        &engine,
        "compare",
        json!({"type":"get_feed_execution_comparison","timeZone":"Asia/Shanghai"}),
    );
    assert_eq!(
        compare["result"]["feedExecutionComparison"]["collectionCount"],
        1
    );
    assert_eq!(
        compare["result"]["feedExecutionComparison"]["weeks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let active = send(
        &engine,
        "delete",
        json!({"type":"delete_feed_collection","collectionId":collection,"expectedRevision":planned["collection"]["collection"]["revision"],"requestId":"blocked-delete"}),
    );
    assert!(active["error"].is_string());
    ok(
        &engine,
        "stop",
        json!({"type":"stop_feed_run","runId":first["admission"]["runId"],"requestId":"end"}),
    );
    wait(&engine, collection, |d| d["activeRun"].is_null());
}

#[test]
fn a_new_feed_thread_does_not_import_unrelated_history_before_its_first_completion() {
    let (engine, _, work) = start();
    let first = create(&engine, &work, "hold");
    let id = &first["admission"]["collectionId"];
    wait(&engine, id, |d| d["activeRun"]["status"] == "running");
    let history = ok(
        &engine,
        "during",
        json!({"type":"load_feed_native_history","collectionId":id}),
    );
    assert_eq!(history["nativeHistory"], json!({"nextCursor":null}));
    let view = ok(
        &engine,
        "view",
        json!({"type":"read_feed_history","collectionId":id}),
    );
    assert!(!view["history"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["text"] == "补齐记录"));
    ok(
        &engine,
        "stop",
        json!({"type":"stop_feed_run","runId":first["admission"]["runId"],"requestId":"stop"}),
    );
    wait(&engine, id, |d| d["activeRun"].is_null());
}

#[test]
fn a_stop_after_native_dispatch_and_before_acknowledgement_is_not_lost() {
    let (engine, _, work) = start();
    let first = create(&engine, &work, "waiting-start");
    let id = &first["admission"]["collectionId"];
    let run = &first["admission"]["runId"];
    let until = Instant::now() + Duration::from_secs(30);
    while !work.join("starts").exists() {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(30));
    }
    ok(
        &engine,
        "stop",
        json!({"type":"stop_feed_run","runId":run,"requestId":"stop"}),
    );
    fs::write(work.join("allow-start-reply"), "").unwrap();
    wait(&engine, id, |d| d["activeRun"].is_null());
    let list = ok(
        &engine,
        "runs",
        json!({"type":"list_feed_runs","collectionId":id}),
    );
    assert_eq!(list["runs"]["items"][0]["status"], "stopped");
    assert_eq!(
        fs::read_to_string(work.join("starts"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
fn reading_a_collection_without_notion_does_not_require_sign_in() {
    let (engine, root, work) = start();
    fs::remove_file(root.join("host-codex/auth.json")).unwrap();
    let created = create(&engine, &work, "first");
    let id = &created["admission"]["collectionId"];
    let status = ok(
        &engine,
        "notion",
        json!({"type":"read_feed_notion","collectionId":id}),
    );
    assert_eq!(status["notion"], json!({"connected":false}));
    assert!(!work.join("starts").exists());
}

#[test]
fn reconciling_a_failed_interrupt_releases_the_collection_for_the_next_run() {
    let (engine, _, work) = start();
    let created = create(&engine, &work, "hold");
    let id = &created["admission"]["collectionId"];
    let run = &created["admission"]["runId"];
    wait(&engine, id, |d| d["activeRun"]["status"] == "running");
    fs::write(work.join("reject-interrupt"), "").unwrap();
    ok(
        &engine,
        "stop",
        json!({"type":"stop_feed_run","runId":run,"requestId":"stop"}),
    );
    wait(&engine, id, |d| {
        d["activeRun"]["status"] == "needs_reconciliation"
    });
    let verified = ok(
        &engine,
        "check",
        json!({"type":"reconcile_feed_run","runId":run,"requestId":"check"}),
    );
    assert_eq!(verified["run"]["status"], "completed");
    ok(
        &engine,
        "restart-queue",
        json!({"type":"continue_feed_queue","collectionId":id,"requestId":"resume"}),
    );
    let next = ok(
        &engine,
        "next",
        json!({"type":"run_feed_collection","collectionId":id,"requestId":"next","input":{"text":"after check"}}),
    );
    wait(&engine, id, |detail| {
        detail["activeRun"].is_null() && detail["queuedCount"] == 0
    });
    let runs = ok(
        &engine,
        "history",
        json!({"type":"list_feed_runs","collectionId":id}),
    );
    let fresh = runs["runs"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == next["admission"]["runId"])
        .unwrap();
    assert_eq!(fresh["status"], "completed", "{}", fresh["error"]);
    assert_eq!(
        fs::read_to_string(work.join("starts"))
            .unwrap()
            .lines()
            .count(),
        2
    );
}

#[test]
fn resolved_native_questions_are_complete_in_history_after_a_restart() {
    let (engine, root, work) = start();
    let created = create(&engine, &work, "self-resolving");
    let id = &created["admission"]["collectionId"];
    let pending = wait(&engine, id, |d| d["requests"][0].is_object());
    let key = pending["requests"][0]["key"].as_str().unwrap();
    fs::write(work.join("resolve"), "").unwrap();
    wait(&engine, id, |d| d["activeRun"].is_null());
    drop(engine);
    let next = Engine::start(&root);
    let history = ok(
        &next,
        "saved",
        json!({"type":"read_feed_history","collectionId":id}),
    );
    let question = history["history"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == format!("request:{key}"))
        .unwrap();
    assert_eq!(question["completed"], true);
    assert!(question["revision"].as_u64().unwrap() >= 2);
}
