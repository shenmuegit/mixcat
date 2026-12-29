mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use support::{fixture, Engine};

fn node_executable() -> String {
    if let Some(value) = std::env::var_os("MIXCAT_TEST_NODE") {
        return PathBuf::from(value).to_string_lossy().into_owned();
    }
    // Locate node.exe via PATH so set_agent_runtime receives a valid absolute path.
    let output = std::process::Command::new("node")
        .args(["-e", "process.stdout.write(process.execPath)"])
        .output()
        .expect("node executable must be available for engine integration tests");
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap()
}

fn setup_workbench(variant: &str) -> PathBuf {
    let root = fixture(variant);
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
        fs::write(cwd.join("acp"), include_str!("acp-server.cjs")).unwrap();
    }
    root
}

fn send(engine: &Engine, id: &str, command: Value) -> Value {
    let response = engine.request(json!({"id":id,"envelope":{"id":id,"command":command}}));
    assert!(response["error"].is_null(), "{response}");
    response["result"]["snapshot"].clone()
}

fn send_raw(engine: &Engine, id: &str, command: Value) -> Value {
    engine.request(json!({"id":id,"envelope":{"id":id,"command":command}}))
}

fn wait_for(engine: &Engine, mut snapshot: Value, test: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !test(&snapshot["selected"]) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for state; tasks: {}, requests: {}",
            snapshot["selected"]["tasks"],
            snapshot["selected"]["requests"]
        );
        let event = engine.request(json!({
            "id": "next",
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

fn read_jsonl(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn runtime_switch_persists_across_restarts_and_rejects_while_busy() {
    let root = setup_workbench("current");
    let project = root.join("项目 空间");
    let node_bin = node_executable();
    let engine = Engine::start(&root);

    let initial = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));
    assert_eq!(initial["agentRuntime"]["active"], "codex");
    assert_eq!(initial["selected"]["project"]["mode"], "codex");

    // Start an active Codex turn and verify runtime switching is rejected while running.
    let admitted = send(
        &engine,
        "codex-start",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex","input":[{"type":"text","text":"Codex 运行中"}]}),
    );
    let running = wait_for(&engine, admitted, |s| s["tasks"][1]["turnId"] == "turn-1");
    let blocked = send_raw(
        &engine,
        "switch-while-running",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );
    assert!(
        blocked["error"].as_str().is_some_and(|e| e.contains("停止")),
        "expected busy switch rejection, got {blocked}"
    );

    // Complete Codex turn, then switch to Antigravity and verify persistence across restart.
    fs::write(project.join("release-turn"), b"").unwrap();
    let _completed = wait_for(&engine, running, |s| s["tasks"][1]["status"] == "completed");

    let _initial = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));
    let switched = send(
        &engine,
        "switch-agy",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );
    assert_eq!(switched["agentRuntime"]["active"], "antigravity");
    assert_eq!(switched["selected"]["project"]["mode"], "antigravity");
    assert_eq!(switched["selected"]["nodes"][0]["threadId"], Value::Null);

    drop(engine);
    let restarted = Engine::start(&root);
    let persisted = send(
        &restarted,
        "snap-after-restart",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    assert_eq!(persisted["agentRuntime"]["active"], "antigravity");
    let agy_provider = persisted["agentRuntime"]["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "antigravity")
        .unwrap();
    assert_eq!(agy_provider["available"], true);
    assert_eq!(agy_provider["configuredExecutable"], node_bin);

    // Reject switching while an ACP interactive permission request is pending.
    fs::write(project.join("ask-acp-permission"), b"").unwrap();
    let agy_admitted = send(
        &restarted,
        "agy-perm-turn",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"需要审批"}]}),
    );
    let waiting_perm = wait_for(&restarted, agy_admitted, |s| {
        !s["requests"].as_array().unwrap().is_empty()
    });
    let rejected_on_perm = send_raw(
        &restarted,
        "switch-during-permission",
        json!({"type":"set_agent_runtime","agent":"codex"}),
    );
    assert!(rejected_on_perm["error"].is_string(), "{rejected_on_perm}");

    // Approve permission, wait for completion, then switch back to Codex.
    let req_key = waiting_perm["selected"]["requests"][0]["key"]
        .as_str()
        .unwrap()
        .to_owned();
    let responded = send(
        &restarted,
        "approve-perm",
        json!({
            "type": "respond_native",
            "projectId": "project-fixture",
            "requestKey": req_key,
            "result": { "outcome": { "outcome": "selected", "optionId": "allow-once" } }
        }),
    );
    let _agy_done = wait_for(&restarted, responded, |s| s["tasks"][2]["status"] == "completed");
    let back_to_codex = send(
        &restarted,
        "switch-codex",
        json!({"type":"set_agent_runtime","agent":"codex"}),
    );
    assert_eq!(back_to_codex["agentRuntime"]["active"], "codex");
    assert_eq!(back_to_codex["selected"]["project"]["mode"], "codex");
}

#[test]
fn acp_full_lifecycle_streaming_config_permission_and_cancel() {
    let root = setup_workbench("current");
    let project = root.join("项目 空间");
    let node_bin = node_executable();
    let engine = Engine::start(&root);

    let _initial = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));
    let switched = send(
        &engine,
        "switch-agy",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );
    assert_eq!(switched["agentRuntime"]["active"], "antigravity");

    // 1. Catalog discovery via ACP configOptions.
    let catalog_reply = send_raw(
        &engine,
        "catalog",
        json!({"type":"catalog","projectId":"project-fixture"}),
    );
    assert!(catalog_reply["error"].is_null(), "{catalog_reply}");
    let models = catalog_reply["result"]["catalog"]["models"]
        .as_array()
        .unwrap();
    assert!(models.iter().any(|m| m["id"] == "gemini-2.5-pro"));
    assert!(models.iter().any(|m| m["id"] == "gemini-2.5-flash"));
    let pro = models.iter().find(|m| m["id"] == "gemini-2.5-pro").unwrap();
    assert!(pro["supportedReasoningEfforts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["reasoningEffort"] == "high"));

    // 2. Configure node model + reasoningEffort (thought_level) and run a turn with permission approval.
    let mut node = switched["selected"]["nodes"][0].clone();
    node["model"] = json!("gemini-2.5-pro");
    node["reasoningEffort"] = json!("high");
    let _saved = send(
        &engine,
        "save-node",
        json!({"type":"save_node","projectId":"project-fixture","node":node}),
    );

    fs::write(project.join("ask-acp-permission"), b"").unwrap();
    let admitted = send(
        &engine,
        "turn-1",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"请通过 ACP 执行检查"}]}),
    );
    let waiting = wait_for(&engine, admitted, |s| {
        s["requests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "acp/requestPermission")
    });
    let perm = &waiting["selected"]["requests"][0];
    assert_eq!(perm["method"], "acp/requestPermission");
    assert_eq!(perm["params"]["agent"], "antigravity");
    assert_eq!(perm["params"]["agentName"], "Antigravity");
    let perm_key = perm["key"].as_str().unwrap().to_owned();

    // Unadvertised optionId must be rejected by strict native_responses validation.
    let bad = send_raw(
        &engine,
        "bad-perm",
        json!({
            "type": "respond_native",
            "projectId": "project-fixture",
            "requestKey": perm_key,
            "result": { "outcome": { "outcome": "selected", "optionId": "forged" } }
        }),
    );
    assert!(bad["error"].is_string(), "{bad}");

    // Approve advertised optionId and verify streaming updates, plan, tool call, and provenance.
    let approved = send(
        &engine,
        "approve-perm",
        json!({
            "type": "respond_native",
            "projectId": "project-fixture",
            "requestKey": perm_key,
            "result": { "outcome": { "outcome": "selected", "optionId": "allow-once" } }
        }),
    );
    let completed = wait_for(&engine, approved, |s| s["tasks"][1]["status"] == "completed");
    let task = &completed["selected"]["tasks"][1];
    let first_session_id = task["threadId"].as_str().unwrap().to_owned();
    assert!(first_session_id.starts_with("acp-session-"));
    assert_eq!(task["provenance"]["actualModel"], "gemini-2.5-pro");
    assert_eq!(task["provenance"]["resolvedReasoningEffort"], "high");
    assert_eq!(task["provenance"]["native"]["protocol"], "acp-v1");

    let conversation = completed["selected"]["conversation"].as_array().unwrap();
    assert!(
        conversation.iter().any(|e| {
            e["taskId"] == task["id"]
                && e["direction"] == "output"
                && e["text"] == "Antigravity 执行完成（已获批执行）"
        }),
        "missing assembled agent_message_chunk output: {conversation:?}"
    );
    assert!(
        conversation.iter().any(|e| {
            e["taskId"] == task["id"]
                && e["rawItem"]["type"] == "reasoning"
                && e["text"].as_str().is_some_and(|t| t.contains("正在分析任务需求"))
        }),
        "missing agent_thought_chunk reasoning entry"
    );
    assert!(
        conversation.iter().any(|e| {
            e["taskId"] == task["id"]
                && e["rawItem"]["type"] == "commandExecution"
                && e["rawItem"]["status"] == "completed"
        }),
        "missing tool_call commandExecution entry"
    );
    assert!(
        conversation.iter().any(|e| {
            e["taskId"] == task["id"]
                && e["planStepReceipts"]
                    .as_array()
                    .is_some_and(|steps| steps.iter().any(|s| s["step"] == "生成结果" && s["status"] == "completed"))
        }),
        "missing plan update entry"
    );

    let events = read_jsonl(&project.join("acp-events.jsonl"));
    assert!(events.iter().any(|e| {
        e["method"] == "session/set_config_option"
            && e["params"]["configId"] == "model"
            && e["params"]["value"] == "gemini-2.5-pro"
    }));
    assert!(events.iter().any(|e| {
        e["method"] == "session/set_config_option"
            && e["params"]["configId"] == "thought_level"
            && e["params"]["value"] == "high"
    }));

    // 2b. Verify selecting the advertised reject-once permission option works cleanly.
    let turn_reject = send(
        &engine,
        "turn-reject",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"测试拒绝审批"}]}),
    );
    let waiting_reject = wait_for(&engine, turn_reject, |s| {
        s["requests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "acp/requestPermission")
    });
    let reject_key = waiting_reject["selected"]["requests"][0]["key"]
        .as_str()
        .unwrap()
        .to_owned();
    let rejected = send(
        &engine,
        "reject-perm",
        json!({
            "type": "respond_native",
            "projectId": "project-fixture",
            "requestKey": reject_key,
            "result": { "outcome": { "outcome": "selected", "optionId": "reject-once" } }
        }),
    );
    let reject_done = wait_for(&engine, rejected, |s| s["tasks"][2]["status"] == "completed");
    assert!(reject_done["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| {
            e["taskId"] == reject_done["selected"]["tasks"][2]["id"]
                && e["text"] == "Antigravity 执行完成（用户拒绝操作）"
        }));

    // 3. Mid-turn pause triggers session/cancel AND cancels pending permission requests.
    fs::write(project.join("hold-acp-turn"), b"").unwrap();
    let turn2 = send(
        &engine,
        "turn-2",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"中途取消测试"}]}),
    );
    let _waiting2 = wait_for(&engine, turn2, |s| {
        !s["requests"].as_array().unwrap().is_empty()
    });
    let pausing = send(&engine, "pause-turn2", json!({"type":"pause","projectId":"project-fixture"}));
    let paused = wait_for(&engine, pausing, |s| s["tasks"][3]["status"] == "paused");
    assert!(paused["selected"]["requests"].as_array().unwrap().is_empty());
    let perms = read_jsonl(&project.join("acp-permissions.jsonl"));
    assert_eq!(perms.last().unwrap()["outcome"]["outcome"], "cancelled");
    let cancels = read_jsonl(&project.join("acp-cancelled.jsonl"));
    assert!(cancels.iter().any(|c| c["sessionId"] == first_session_id));

    // 4. Restart engine and resume the paused task to exercise session/resume on the same sessionId.
    let _ = fs::remove_file(project.join("ask-acp-permission"));
    let _ = fs::remove_file(project.join("hold-acp-turn"));
    drop(engine);
    let reopened = Engine::start(&root);
    let resumed = send(&reopened, "resume-after-restart", json!({"type":"resume","projectId":"project-fixture"}));
    let resumed_done = wait_for(&reopened, resumed, |s| s["tasks"][3]["status"] == "completed");
    assert_eq!(resumed_done["selected"]["tasks"][3]["threadId"], first_session_id);
    let events_after = read_jsonl(&project.join("acp-events.jsonl"));
    assert!(events_after.iter().any(|e| {
        e["method"] == "session/resume" && e["sessionId"] == first_session_id
    }));

    // 5. Mid-turn stop cancels running ACP turn cleanly.
    fs::write(project.join("hold-acp-turn"), b"").unwrap();
    let _turn3 = send(
        &reopened,
        "turn-3",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"停止测试"}]}),
    );
    let held_deadline = Instant::now() + Duration::from_secs(15);
    while !project.join("acp-turn-held").exists() {
        assert!(Instant::now() < held_deadline, "ACP turn never reached held state");
        std::thread::sleep(Duration::from_millis(25));
    }
    let stopping = send(&reopened, "stop-turn3", json!({"type":"stop","projectId":"project-fixture"}));
    let stopped = wait_for(&reopened, stopping, |s| s["tasks"][4]["status"] == "cancelled");
    assert_eq!(stopped["selected"]["tasks"][4]["status"], "cancelled");
}

#[test]
fn acp_dynamic_edge_mcp_collaboration_without_codex_meta() {
    let root = setup_workbench("edges");
    let project = root.join("项目 空间");
    let node_bin = node_executable();
    fs::write(project.join("enable-acp-edge-test"), b"").unwrap();

    let engine = Engine::start(&root);
    let _initial = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));
    let switched = send(
        &engine,
        "switch-agy",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );
    assert_eq!(switched["agentRuntime"]["active"], "antigravity");

    let accepted = send(
        &engine,
        "submit-edge",
        json!({
            "type": "send_message",
            "projectId": "project-fixture",
            "nodeId": "node-review",
            "mode": "antigravity",
            "input": [{"type": "text", "text": "通过 ACP 发起协作"}]
        }),
    );
    let source_task_id = accepted["selected"]["tasks"][1]["id"].clone();
    let deadline = Instant::now() + Duration::from_secs(35);
    while !project.join("acp-delivery-receipt.json").exists() {
        if let Ok(reason) = fs::read_to_string(project.join("acp-edge-failure")) {
            panic!("ACP edge failure: {reason}");
        }
        assert!(Instant::now() < deadline, "ACP edge delivery receipt never appeared");
        std::thread::sleep(Duration::from_millis(35));
    }

    let snapshot = send(
        &engine,
        "read-edge",
        json!({"type":"snapshot","projectId":"project-fixture"}),
    );
    let completed = wait_for(&engine, snapshot, |s| {
        s["tasks"].as_array().unwrap().len() >= 4 && s["tasks"][3]["status"] == "completed"
    });
    let selected = &completed["selected"];
    let messages = selected["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["sourceTaskId"], source_task_id);
    assert_eq!(messages[0]["edgeSnapshot"]["id"], "out");
    assert_eq!(messages[1]["replyTo"], messages[0]["message_id"]);

    let final_task = &selected["tasks"][3];
    let expected_result = json!({"reviewed": true, "title": "ACP交付"});
    assert_eq!(final_task["result"], expected_result);
    assert_eq!(final_task["threadId"], "acp-session-1");
    assert_eq!(selected["tasks"][2]["threadId"], "acp-session-2");

    let artifact_path = project
        .join(".mixcat/artifacts")
        .join(format!("{}.json", final_task["id"].as_str().unwrap()));
    let persisted: Value =
        serde_json::from_slice(&fs::read(artifact_path).expect("complete_task must persist artifact"))
            .unwrap();
    assert_eq!(persisted, expected_result);

    let receipt: Value =
        serde_json::from_slice(&fs::read(project.join("acp-delivery-receipt.json")).unwrap())
            .unwrap();
    assert_eq!(receipt["receipt"]["message_id"], messages[0]["message_id"]);
    assert_eq!(receipt["replies"].as_array().unwrap().len(), 1);
}

#[test]
fn idle_project_runtime_switch_isolates_codex_and_antigravity_threads() {
    let root = setup_workbench("current");
    let project = root.join("项目 空间");
    let node_bin = node_executable();
    fs::write(project.join("release-turn"), b"").unwrap();
    let engine = Engine::start(&root);
    let _initial = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));

    // 1. Run a turn on Codex (existing thread-existing).
    let codex_turn1 = send(
        &engine,
        "codex-1",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex","input":[{"type":"text","text":"Codex 第一轮"}]}),
    );
    let after_codex1 = wait_for(&engine, codex_turn1, |s| s["tasks"][1]["status"] == "completed");
    assert_eq!(after_codex1["selected"]["tasks"][1]["threadId"], "thread-existing");
    assert_eq!(after_codex1["selected"]["nodes"][0]["threadId"], "thread-existing");

    // 2. Switch idle project to Antigravity: old history stays visible, active threadId is isolated.
    let switched_agy = send(
        &engine,
        "to-agy",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );
    assert_eq!(switched_agy["selected"]["project"]["mode"], "antigravity");
    assert_eq!(switched_agy["selected"]["nodes"][0]["threadId"], Value::Null);
    assert!(switched_agy["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["text"] == "独立引擎执行完成"));

    // 3. Run a turn on Antigravity: creates distinct threads.antigravity session ID.
    let agy_turn = send(
        &engine,
        "agy-1",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"Antigravity 执行"}]}),
    );
    let after_agy = wait_for(&engine, agy_turn, |s| s["tasks"][2]["status"] == "completed");
    let agy_thread = after_agy["selected"]["tasks"][2]["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(agy_thread.starts_with("acp-session-"));
    assert_ne!(agy_thread, "thread-existing");
    assert_eq!(after_agy["selected"]["nodes"][0]["threadId"], agy_thread);

    // 4. Switch back to Codex: original thread-existing is restored, read_history reads Codex thread
    //    even while persisted project.mode is still "antigravity", and next turn resumes thread-existing.
    let back_codex = send(
        &engine,
        "back-codex",
        json!({"type":"set_agent_runtime","agent":"codex"}),
    );
    assert_eq!(back_codex["selected"]["project"]["mode"], "codex");
    assert_eq!(back_codex["selected"]["nodes"][0]["threadId"], "thread-existing");
    let read_history = send(
        &engine,
        "read-codex-history",
        json!({"type":"read_history","projectId":"project-fixture","nodeId":"node-review"}),
    );
    let history = read_history["selected"]["conversation"].as_array().unwrap();
    assert!(history.iter().any(|e| e["text"] == "历史补齐"));
    assert!(history.iter().any(|e| e["text"] == "独立引擎执行完成"));
    assert!(history.iter().any(|e| e["text"] == "Antigravity 执行完成"));

    let codex_turn2 = send(
        &engine,
        "codex-2",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"codex","input":[{"type":"text","text":"回到 Codex 续接"}]}),
    );
    let after_codex2 = wait_for(&engine, codex_turn2, |s| s["tasks"][3]["status"] == "completed");
    assert_eq!(after_codex2["selected"]["tasks"][3]["threadId"], "thread-existing");
    let codex_turns = read_jsonl(&project.join("turns.jsonl"));
    assert_eq!(codex_turns.len(), 2);
    assert_eq!(codex_turns[1]["threadId"], "thread-existing");
}

#[test]
fn acp_session_load_rolls_back_failed_load_and_recovers() {
    let root = setup_workbench("current");
    let project = root.join("项目 空间");
    let node_bin = node_executable();
    fs::write(project.join("use-session-load"), b"").unwrap();
    let engine = Engine::start(&root);
    let _ = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));
    let _ = send(
        &engine,
        "switch-agy",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":node_bin}),
    );

    // First turn creates acp-session-1.
    let t1 = send(
        &engine,
        "load-turn-1",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"首次会话"}]}),
    );
    let done1 = wait_for(&engine, t1, |s| s["tasks"][1]["status"] == "completed");
    let session_id = done1["selected"]["tasks"][1]["threadId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Restart engine so session must be restored via session/load, and inject one transient failure.
    drop(engine);
    fs::write(project.join("fail-session-load-once"), b"").unwrap();
    let reopened = Engine::start(&root);
    let _ = send(&reopened, "snap-1", json!({"type":"snapshot","projectId":"project-fixture"}));
    let t2 = send(
        &reopened,
        "load-turn-2-fail",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"首次载入失败"}]}),
    );
    let failed = wait_for(&reopened, t2, |s| s["tasks"][2]["status"] == "failed");
    assert!(failed["selected"]["tasks"][2]["error"]
        .as_str()
        .is_some_and(|e| e.contains("Transient session/load failure")));

    // Next turn MUST retry session/load (not skip it due to poisoned cache) and succeed cleanly.
    let t3 = send(
        &reopened,
        "load-turn-3-recover",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"重试载入恢复"}]}),
    );
    let recovered = wait_for(&reopened, t3, |s| s["tasks"][3]["status"] == "completed");
    assert_eq!(recovered["selected"]["tasks"][3]["threadId"], session_id);
    assert!(!recovered["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["text"] == "replayed-during-load"));
    let events = read_jsonl(&project.join("acp-events.jsonl"));
    assert_eq!(
        events
            .iter()
            .filter(|e| e["method"] == "session/load" && e["sessionId"] == session_id)
            .count(),
        2
    );
}

#[cfg(windows)]
#[test]
fn acp_spawns_windows_cmd_wrapper_from_spaced_path() {
    let root = setup_workbench("current");
    let node_bin = node_executable();
    let wrapper_dir = root.join("bin dir");
    fs::create_dir_all(&wrapper_dir).unwrap();
    let wrapper = wrapper_dir.join("agy wrapper.cmd");
    fs::write(
        &wrapper,
        format!("@echo off\r\n\"{node_bin}\" %*\r\n"),
    )
    .unwrap();

    let engine = Engine::start(&root);
    let _ = send(&engine, "snap-0", json!({"type":"snapshot","projectId":"project-fixture"}));
    let switched = send(
        &engine,
        "switch-cmd",
        json!({"type":"set_agent_runtime","agent":"antigravity","executable":wrapper.to_string_lossy()}),
    );
    assert_eq!(switched["agentRuntime"]["active"], "antigravity");

    let t1 = send(
        &engine,
        "cmd-turn",
        json!({"type":"send_message","projectId":"project-fixture","nodeId":"node-review","mode":"antigravity","input":[{"type":"text","text":"通过 cmd 包装器执行"}]}),
    );
    let done = wait_for(&engine, t1, |s| s["tasks"][1]["status"] == "completed");
    assert!(done["selected"]["conversation"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["taskId"] == done["selected"]["tasks"][1]["id"] && e["text"] == "Antigravity 执行完成"));
}
