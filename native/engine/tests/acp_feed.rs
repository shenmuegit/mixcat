#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant},
};
use support::{fixture, Engine};

fn node_executable() -> String {
    if let Some(value) = std::env::var_os("MIXCAT_TEST_NODE") {
        return PathBuf::from(value).to_string_lossy().into_owned();
    }
    let output = std::process::Command::new("node")
        .args(["-e", "process.stdout.write(process.execPath)"])
        .output()
        .expect("node executable must be available for engine integration tests");
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap()
}

fn setup_workspace(variant: &str) -> (PathBuf, PathBuf) {
    let root = fixture(variant);
    let work = root.join("feed-work");
    fs::create_dir(&work).unwrap();
    let host = root.join("host-codex");
    fs::create_dir(&host).unwrap();
    fs::write(
        host.join("auth.json"),
        json!({"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}})
            .to_string(),
    )
    .unwrap();
    for cwd in [&root, &work, &root.join("项目 空间")] {
        fs::write(cwd.join("app-server"), include_str!("feed-controls.cjs")).unwrap();
        fs::write(cwd.join("acp"), include_str!("acp-server.cjs")).unwrap();
    }
    // Use workflow-server for project directory so project workflow tests work too.
    fs::write(
        root.join("项目 空间").join("app-server"),
        include_str!("workflow-server.cjs"),
    )
    .unwrap();
    (root, work)
}

fn send_raw(engine: &Engine, key: &str, command: Value) -> Value {
    engine.request(json!({"id":key,"envelope":{"id":key,"command":command}}))
}

fn send_snapshot(engine: &Engine, key: &str, command: Value) -> Value {
    let response = send_raw(engine, key, command);
    assert!(response["error"].is_null(), "{key}: {response}");
    response["result"]["snapshot"].clone()
}

fn send_feed(engine: &Engine, key: &str, command: Value) -> Value {
    let response = send_raw(engine, key, command);
    assert!(response["error"].is_null(), "{key}: {response}");
    response["result"]["feed"].clone()
}

fn wait_feed(engine: &Engine, collection: &str, check: impl Fn(&Value) -> bool) -> Value {
    static READ: AtomicUsize = AtomicUsize::new(1);
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let key = format!("feed-read-{}", READ.fetch_add(1, Ordering::Relaxed));
        let detail = send_feed(
            engine,
            &key,
            json!({"type":"get_feed_collection","collectionId":collection}),
        );
        if check(&detail["collection"]) {
            return detail["collection"].clone();
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for feed detail: {}",
            detail["collection"]
        );
        let snap = &detail["snapshot"];
        engine.request(json!({
            "id": "feed-wait",
            "subscribeFeed": true,
            "generation": snap["generation"],
            "revision": snap["revision"]
        }));
    }
}

fn wait_project(engine: &Engine, mut snapshot: Value, test: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !test(&snapshot["selected"]) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for project state: {}",
            snapshot["selected"]["tasks"]
        );
        let event = engine.request(json!({
            "id": "project-wait",
            "subscribe": true,
            "projectId": "project-fixture",
            "generation": snapshot["generation"],
            "revision": snapshot["revision"]
        }));
        assert!(event["error"].is_null(), "{event}");
        if event["result"].is_null() {
            continue;
        }
        snapshot = event["result"]["snapshot"].clone();
    }
    snapshot
}

#[test]
fn feed_runs_on_antigravity_saves_result_without_codex_meta_steers_and_isolates_threads() {
    let (root, work) = setup_workspace("current");
    let node_bin = node_executable();
    let engine = Engine::start(&root);

    // 1. Run once under Codex (default) to establish a Codex thread on the collection.
    let created = send_feed(
        &engine,
        "create-feed",
        json!({
            "type": "create_feed_collection",
            "requestId": "req-create",
            "name": "单 Agent 信息流",
            "directory": work,
            "instruction": "追踪最新动态",
            "input": { "text": "Codex 首次采集" }
        }),
    );
    let cid = created["admission"]["collectionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let codex_done = wait_feed(&engine, &cid, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });
    let codex_thread = codex_done["collection"]["threadId"]
        .as_str()
        .expect("Codex run should persist a threadId")
        .to_owned();

    // 2. Switch the entire client to Antigravity.
    let switched = send_snapshot(
        &engine,
        "switch-to-agy",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );
    assert_eq!(switched["agentRuntime"]["active"], "antigravity");

    // 3. Verify collection-less AND collection-scoped feed_capabilities return ACP models.
    let global_caps = send_feed(
        &engine,
        "caps-global",
        json!({"type":"feed_capabilities","modelsOnly":true}),
    );
    let global_models = global_caps["capabilities"]["models"].as_array().unwrap();
    assert!(
        global_models.iter().any(|m| m["id"] == "gemini-2.5-pro"),
        "expected ACP models without collectionId, got {global_caps}"
    );
    let scoped_caps = send_feed(
        &engine,
        "caps-scoped",
        json!({"type":"feed_capabilities","collectionId":cid,"modelsOnly":true}),
    );
    assert!(
        scoped_caps["capabilities"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == "gemini-2.5-flash"),
        "expected ACP models for collection, got {scoped_caps}"
    );

    // 4. Enable ACP Feed MCP test + permission + hold so we verify MCP save_feed_result (without _meta),
    //    ACP permission response, and steering in one end-to-end Feed run.
    fs::write(work.join("enable-acp-feed-test"), b"").unwrap();
    fs::write(work.join("ask-acp-permission"), b"").unwrap();
    fs::write(work.join("hold-acp-turn"), b"").unwrap();

    let agy_sent = send_feed(
        &engine,
        "agy-msg",
        json!({
            "type": "send_feed_message",
            "collectionId": cid,
            "requestId": "req-agy-1",
            "input": { "text": "用 Antigravity 执行一次采集" }
        }),
    );
    let agy_run_id = agy_sent["admission"]["runId"].as_str().unwrap().to_owned();

    // Wait for ACP permission request to arrive on Feed.
    let with_perm = wait_feed(&engine, &cid, |d| {
        d["requests"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
    });
    let perm_key = with_perm["requests"][0]["key"].as_str().unwrap().to_owned();
    assert_eq!(
        with_perm["requests"][0]["request"]["method"],
        "acp/requestPermission"
    );
    assert_eq!(with_perm["runtime"]["mode"], "antigravity");

    send_feed(
        &engine,
        "respond-feed-perm",
        json!({
            "type": "respond_feed_native",
            "collectionId": cid,
            "requestKey": perm_key,
            "result": { "outcome": { "outcome": "selected", "optionId": "allow-once" } }
        }),
    );

    // Wait until the ACP turn is held, then verify runtime switch is rejected while Feed is running,
    // AND verify steer_feed_run works on the active ACP turn.
    let deadline = Instant::now() + Duration::from_secs(15);
    while !work.join("acp-turn-held").exists() {
        assert!(Instant::now() < deadline, "ACP feed turn did not reach held state");
        std::thread::sleep(Duration::from_millis(20));
    }

    let blocked_switch = send_raw(
        &engine,
        "switch-blocked-by-feed",
        json!({"type":"set_agent_runtime","agent":"codex"}),
    );
    assert!(
        blocked_switch["error"].is_string(),
        "set_agent_runtime must fail while Feed run is active: {blocked_switch}"
    );

    let steer_msg = send_feed(
        &engine,
        "feed-steer-msg",
        json!({
            "type": "send_feed_message",
            "collectionId": cid,
            "requestId": "req-agy-steer-msg",
            "input": { "text": "补充关注安全更新" }
        }),
    );
    let steer_run_id = steer_msg["admission"]["runId"]
        .as_str()
        .unwrap()
        .to_owned();
    let steered = send_feed(
        &engine,
        "feed-steer-cmd",
        json!({
            "type": "steer_feed_run",
            "runId": steer_run_id,
            "activeRunId": agy_run_id,
            "requestId": "req-agy-steer-cmd"
        }),
    );
    assert_eq!(steered["run"]["dispatchState"], "acknowledged");
    assert!(
        work.join("acp-steers.jsonl").exists(),
        "ACP steer should dispatch session/prompt to active turn"
    );

    // Release turn and wait for completion.
    fs::write(work.join("release-acp-turn"), b"").unwrap();
    let agy_done = wait_feed(&engine, &cid, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });
    let agy_thread = agy_done["collection"]["threadId"]
        .as_str()
        .expect("Antigravity run should persist its isolated threadId")
        .to_owned();
    assert_ne!(
        agy_thread, codex_thread,
        "Antigravity and Codex Feed threads must be isolated"
    );
    assert!(agy_thread.starts_with("acp-session-"));

    // Verify saved entry from save_feed_result (without Codex _meta).
    let results = send_feed(
        &engine,
        "list-results",
        json!({"type":"list_feed_results","collectionId":cid}),
    );
    let items = results["results"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "expected 1 saved ACP feed result: {results}");
    let entry_id = items[0]["entryId"].as_str().unwrap();
    let entry = send_feed(
        &engine,
        "get-entry",
        json!({"type":"get_feed_entry","entryId":entry_id}),
    );
    assert!(entry["entry"]["body"]
        .as_str()
        .unwrap()
        .contains("Antigravity 信息流采集正文"));

    // Verify local history includes both assistant output and reasoning from ACP.
    let history = send_feed(
        &engine,
        "read-history",
        json!({"type":"read_feed_history","collectionId":cid}),
    );
    let hist_items = history["history"]["items"].as_array().unwrap();
    assert!(
        hist_items.iter().any(|h| h["text"]
            .as_str()
            .is_some_and(|t| t.contains("Antigravity 信息流已完成采集"))),
        "missing ACP assistant message in feed history: {history}"
    );
    assert!(
        hist_items.iter().any(|h| h["rawItem"]["type"] == "reasoning"
            && h["text"]
                .as_str()
                .is_some_and(|t| t.contains("Antigravity 正在整理采集结果"))),
        "missing ACP reasoning in feed history: {history}"
    );

    // Verify load_feed_native_history under Antigravity succeeds with nextCursor: null.
    let native_hist = send_feed(
        &engine,
        "agy-native-history",
        json!({"type":"load_feed_native_history","collectionId":cid}),
    );
    assert_eq!(native_hist["nativeHistory"]["nextCursor"], Value::Null);

    // 5. Switch back to Codex and verify Codex thread, account connect, and Feed run all work cleanly.
    send_snapshot(
        &engine,
        "switch-back-codex",
        json!({"type":"set_agent_runtime","agent":"codex"}),
    );
    let back = send_feed(
        &engine,
        "read-codex-thread",
        json!({"type":"get_feed_collection","collectionId":cid}),
    );
    assert_eq!(back["collection"]["collection"]["threadId"], codex_thread);

    let reconnected = send_snapshot(
        &engine,
        "reconnect-codex-account",
        json!({"type":"connect_account"}),
    );
    assert_eq!(reconnected["account"]["connected"], true);

    send_feed(
        &engine,
        "codex-msg-after-switch-back",
        json!({
            "type": "send_feed_message",
            "collectionId": cid,
            "requestId": "req-codex-back",
            "input": { "text": "切回 Codex 后继续采集" }
        }),
    );
    let codex_again = wait_feed(&engine, &cid, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });
    assert_eq!(codex_again["collection"]["threadId"], codex_thread);
}

#[test]
fn single_active_agent_blocks_paused_project_switch_and_never_starts_codex_under_antigravity() {
    let (root, work) = setup_workspace("current");
    let node_bin = node_executable();
    let project = root.join("项目 空间");

    // Part A: Start a Codex project task, pause it, and verify runtime switch is rejected
    // both while owned AND after engine restart (persisted Project::Snapshot).
    {
        let engine = Engine::start(&root);
        let _initial = send_snapshot(
            &engine,
            "snap-p0",
            json!({"type":"snapshot","projectId":"project-fixture"}),
        );
        let started = send_snapshot(
            &engine,
            "codex-start",
            json!({
                "type":"send_message",
                "projectId":"project-fixture",
                "sessionId":"default-session",
                "mode":"codex",
                "input":[{"type":"text","text":"准备暂停的任务"}]
            }),
        );
        let _running = wait_project(&engine, started, |s| s["tasks"][1]["turnId"] == "turn-1");
        let pausing = send_snapshot(
            &engine,
            "codex-pause",
            json!({"type":"pause_session","projectId":"project-fixture","sessionId":"default-session"}),
        );
        let _paused = wait_project(&engine, pausing, |s| s["tasks"][1]["status"] == "paused");

        let blocked_owned = send_raw(
            &engine,
            "switch-while-paused-owned",
            json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
        );
        assert!(
            blocked_owned["error"].is_string(),
            "set_agent_runtime must reject when a project has paused tasks: {blocked_owned}"
        );
    }

    // Restart engine without opening the project -> still Project::Snapshot with paused task.
    {
        let engine = Engine::start(&root);
        let blocked_snapshot = send_raw(
            &engine,
            "switch-while-paused-snapshot",
            json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
        );
        assert!(
            blocked_snapshot["error"].is_string(),
            "set_agent_runtime must reject when an unopened snapshot project has paused tasks: {blocked_snapshot}"
        );

        // Stop the paused task so the project has no unfinished work, then switch to Antigravity.
        let stopped = send_snapshot(
            &engine,
            "stop-paused",
            json!({"type":"stop_session","projectId":"project-fixture","sessionId":"default-session"}),
        );
        assert_eq!(stopped["selected"]["tasks"][1]["status"], "cancelled");

        let switched = send_snapshot(
            &engine,
            "switch-agy-clean",
            json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
        );
        assert_eq!(switched["agentRuntime"]["active"], "antigravity");
    }

    // Part B: Remove Codex completely (no auth, replace app-server with a marker trap) and restart
    // while persisted active runtime is Antigravity. Verify ZERO Codex invocations happen.
    let codex_trap = root.join("codex-was-spawned");
    let trap_script = format!(
        "require('node:fs').writeFileSync({}, 'spawned'); process.exit(1);",
        serde_json::to_string(codex_trap.to_str().unwrap()).unwrap()
    );
    fs::remove_dir_all(root.join("host-codex")).unwrap();
    // Create a local account auth.json to ensure AccountController does NOT eagerly restore Codex under Antigravity!
    let account_dir = root.join(".runtime/client/account");
    fs::create_dir_all(&account_dir).unwrap();
    fs::write(
        account_dir.join("auth.json"),
        json!({"tokens":{"access_token":"stale-codex-token","account_id":"stale-account"}})
            .to_string(),
    )
    .unwrap();
    for cwd in [&root, &work, &project] {
        fs::write(cwd.join("app-server"), &trap_script).unwrap();
    }
    fs::write(work.join("enable-acp-feed-test"), b"").unwrap();

    let engine = Engine::start(&root);
    let snap = send_snapshot(
        &engine,
        "snap-agy-boot",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(snap["agentRuntime"]["active"], "antigravity");
    assert_eq!(snap["selected"]["project"]["mode"], "antigravity");

    // Codex account operations must be rejected while Antigravity is the active agent.
    for cmd in [
        json!({"type":"connect_account"}),
        json!({"type":"login"}),
        json!({"type":"cancel_account_login","requestId":"req-x"}),
    ] {
        let rejected = send_raw(
            &engine,
            &format!("reject-{}", cmd["type"].as_str().unwrap()),
            cmd,
        );
        assert!(
            rejected["error"].is_string(),
            "Codex account command must be rejected under Antigravity: {rejected}"
        );
    }

    // Mismatched native mode on project send_message must be rejected.
    let mismatched = send_raw(
        &engine,
        "reject-codex-mode",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "sessionId": "default-session",
            "mode": "codex",
            "input": [{"type":"text","text":"禁止启动 Codex"}]
        }),
    );
    assert!(
        mismatched["error"].is_string(),
        "sending mode=codex under Antigravity must be rejected: {mismatched}"
    );

    // Collection-less feed_capabilities works via Antigravity without touching Codex.
    let caps = send_feed(
        &engine,
        "agy-only-caps",
        json!({"type":"feed_capabilities","modelsOnly":true}),
    );
    assert!(caps["capabilities"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "gemini-2.5-pro"));

    // Create and complete a Feed run solely on Antigravity (zero Codex).
    let created = send_feed(
        &engine,
        "agy-only-feed",
        json!({
            "type": "create_feed_collection",
            "requestId": "req-agy-only",
            "name": "纯 Antigravity 采集",
            "directory": work,
            "instruction": "仅使用 Antigravity",
            "input": { "text": "立即采集" }
        }),
    );
    let cid = created["admission"]["collectionId"]
        .as_str()
        .unwrap()
        .to_owned();
    wait_feed(&engine, &cid, |d| {
        d["activeRun"].is_null() && d["queuedCount"] == 0
    });

    // Codex-only Notion connect fails fast under Antigravity without spawning Codex.
    let notion_err = send_raw(
        &engine,
        "reject-notion-under-agy",
        json!({"type":"connect_feed_notion","collectionId":cid}),
    );
    assert!(
        notion_err["error"].is_string(),
        "Codex-only Notion OAuth must fail fast under Antigravity: {notion_err}"
    );

    // Execute a Project task on Antigravity too.
    let agy_task = send_snapshot(
        &engine,
        "agy-only-project",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "sessionId": "default-session",
            "mode": "antigravity",
            "input": [{"type":"text","text":"纯 Antigravity 项目任务"}]
        }),
    );
    let finished = wait_project(&engine, agy_task, |s| {
        s["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["status"] == "completed" && t["instruction"] == "纯 Antigravity 项目任务")
    });
    assert_eq!(finished["selected"]["project"]["mode"], "antigravity");

    // Confirm Codex was NEVER spawned once during startup, Feed, or Project execution!
    assert!(
        !codex_trap.exists(),
        "Codex process was unexpectedly spawned while active runtime is Antigravity!"
    );
}

#[test]
fn acp_feed_reconcile_settles_crashed_acp_run_and_rejects_cross_agent_mismatch() {
    let (root, work) = setup_workspace("current");
    let node_bin = node_executable();
    fs::write(work.join("enable-acp-feed-test"), b"").unwrap();
    fs::write(work.join("hold-acp-turn"), b"").unwrap();

    // 1. Switch to Antigravity and start a Feed run that stays mid-turn when the engine drops.
    let (cid, run_id) = {
        let engine = Engine::start(&root);
        send_snapshot(
            &engine,
            "switch-agy-rec",
            json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
        );
        let created = send_feed(
            &engine,
            "create-agy-rec",
            json!({
                "type": "create_feed_collection",
                "requestId": "req-agy-rec",
                "name": "待核对 ACP 采集",
                "directory": work,
                "instruction": "核对测试",
                "input": { "text": "执行并模拟中断" }
            }),
        );
        let cid = created["admission"]["collectionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let run_id = created["admission"]["runId"].as_str().unwrap().to_owned();
        let deadline = Instant::now() + Duration::from_secs(15);
        while !work.join("acp-turn-held").exists() {
            assert!(Instant::now() < deadline, "ACP feed turn did not hold");
            std::thread::sleep(Duration::from_millis(20));
        }
        (cid, run_id)
    };
    let _ = fs::remove_file(work.join("hold-acp-turn"));

    // 2. Externally switch agent-runtime.json to Codex and verify reconcile_feed_run rejects cross-agent mismatch.
    let cfg_path = root.join(".runtime/client/agent-runtime.json");
    let original_cfg = fs::read_to_string(&cfg_path).unwrap();
    fs::write(
        &cfg_path,
        json!({"active":"codex","providers":{"codex":{"executable":null},"antigravity":{"executable":node_bin}}}).to_string(),
    )
    .unwrap();
    {
        let engine = Engine::start(&root);
        let mismatch = send_raw(
            &engine,
            "reconcile-wrong-agent",
            json!({"type":"reconcile_feed_run","runId":run_id,"requestId":"req-rec-wrong"}),
        );
        assert!(
            mismatch["error"]
                .as_str()
                .is_some_and(|e| e.contains("Antigravity")),
            "expected cross-agent reconcile rejection, got {mismatch}"
        );
    }

    // 3. Restore Antigravity config, restart, and verify reconcile_feed_run settles the ACP run
    //    and unblocks switching back to Codex.
    fs::write(&cfg_path, original_cfg).unwrap();
    {
        let engine = Engine::start(&root);
        let before = send_feed(
            &engine,
            "detail-before-rec",
            json!({"type":"get_feed_collection","collectionId":cid}),
        );
        assert_eq!(before["collection"]["activeRun"]["status"], "needs_reconciliation");

        let reconciled = send_feed(
            &engine,
            "reconcile-agy-run",
            json!({"type":"reconcile_feed_run","runId":run_id,"requestId":"req-rec-ok"}),
        );
        assert_eq!(reconciled["run"]["status"], "failed");
        assert_eq!(reconciled["run"]["dispatchState"], "acknowledged");

        let switched = send_snapshot(
            &engine,
            "switch-codex-after-rec",
            json!({"type":"set_agent_runtime","agent":"codex"}),
        );
        assert_eq!(switched["agentRuntime"]["active"], "codex");
    }
}

