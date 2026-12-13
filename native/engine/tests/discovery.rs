use mixcat_connection::{connect_or_start, exchange};
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

fn fixture() -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.runtime/verification");
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).unwrap();
    let root = root.join(format!("connection-{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir_all(&root).unwrap();
    root.canonicalize().unwrap()
}
fn stop(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill.exe")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .output();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill").arg(pid.to_string()).status();
    }
}
struct Process(Option<u32>);
impl Drop for Process {
    fn drop(&mut self) {
        if let Some(pid) = self.0.take() {
            stop(pid);
        }
    }
}
impl Process {
    fn stop(&mut self) {
        if let Some(pid) = self.0.take() {
            stop(pid);
        }
    }
}
#[test]
fn discovery_launches_once_and_reopening_reuses_the_authenticated_engine_process() {
    let root = fixture();
    #[cfg(windows)]
    let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    let endpoint = connect_or_start(
        &root,
        Path::new(env!("CARGO_BIN_EXE_mixcat-engine")),
        Duration::from_secs(12),
    )
    .unwrap();
    let _process = Process(Some(endpoint.pid));
    let snapshot = exchange(
        &endpoint,
        json!({"id":"before-close","envelope":{"id":"snapshot-1","command":{"type":"snapshot"}}}),
        Duration::from_secs(3),
    )
    .unwrap();
    assert!(snapshot["snapshot"]["projects"].is_array());
    let pid = endpoint.pid;
    let instance = endpoint.instance_id.clone();
    drop(endpoint);
    let reopened = connect_or_start(
        &root,
        Path::new(env!("CARGO_BIN_EXE_mixcat-engine")),
        Duration::from_secs(12),
    )
    .unwrap();
    assert_eq!(reopened.pid, pid);
    assert_eq!(reopened.instance_id, instance);
    let receipt = exchange(
        &reopened,
        json!({"id":"inspect-after-reopen","inspectId":"snapshot-1"}),
        Duration::from_secs(3),
    )
    .unwrap();
    assert_eq!(receipt["id"], "snapshot-1");
    assert_eq!(receipt["status"], "succeeded");
}

fn workspace() -> PathBuf {
    let root = fixture();
    #[cfg(windows)]
    let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    root
}
fn connect(root: &Path) -> mixcat_connection::Endpoint {
    connect_or_start(
        root,
        Path::new(env!("CARGO_BIN_EXE_mixcat-engine")),
        Duration::from_secs(12),
    )
    .unwrap()
}
#[test]
fn a_running_engine_repairs_its_record_and_a_dead_engine_can_be_restarted() {
    let root = workspace();
    let first = connect(&root);
    let mut process = Process(Some(first.pid));
    fs::write(
        mixcat_connection::state_directory(&root)
            .unwrap()
            .join("connection.v1"),
        "broken record",
    )
    .unwrap();
    let repaired = connect(&root);
    assert_eq!(repaired.pid, first.pid);
    assert_eq!(repaired.instance_id, first.instance_id);
    process.stop();
    let restarted = connect(&root);
    let _process = Process(Some(restarted.pid));
    assert_ne!(restarted.instance_id, first.instance_id);
    assert!(exchange(
        &first,
        json!({"id":"stale","inspectId":"missing"}),
        Duration::from_secs(1)
    )
    .is_err());
    assert!(exchange(&restarted,json!({"id":"after-restart","envelope":{"id":"after-restart","command":{"type":"snapshot"}}}),Duration::from_secs(3)).unwrap()["snapshot"]["projects"].is_array());
}
fn helper(root: &Path, collection: Option<&str>) -> serde_json::Value {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--ignored",
            "--exact",
            "controlled_client_process",
            "--nocapture",
        ])
        .env("MIXCAT_DISCOVERY_ROOT", root)
        .env(
            "MIXCAT_CODEX",
            std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
        )
        .env("MIXCAT_HOST_CODEX_HOME", root.join("host-codex"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(collection) = collection {
        command.env("MIXCAT_DISCOVERY_COLLECTION", collection);
    }
    let child = command.spawn().unwrap();
    let pid = child.id();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    let output = match receiver.recv_timeout(Duration::from_secs(30)) {
        Ok(value) => value.unwrap(),
        Err(error) => {
            stop(pid);
            if let Ok(endpoint) = connect_or_start(
                root,
                Path::new(env!("CARGO_BIN_EXE_mixcat-engine")),
                Duration::from_secs(1),
            ) {
                stop(endpoint.pid);
            }
            panic!("Controlled client did not detach its stdio: {error}");
        }
    };
    let report = String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| {
            line.strip_prefix("CLIENT_READY ")
                .map(|value| serde_json::from_str::<serde_json::Value>(value).unwrap())
        });
    if !output.status.success() {
        if let Some(pid) = report.as_ref().and_then(|value| value["pid"].as_u64()) {
            stop(pid as u32);
        }
        panic!("{}", String::from_utf8_lossy(&output.stderr));
    }
    report.expect("Controlled client must publish only public process identity")
}
#[test]
#[ignore = "helper executable for controlled client lifecycle tests"]
fn controlled_client_process() {
    let root = PathBuf::from(std::env::var_os("MIXCAT_DISCOVERY_ROOT").unwrap());
    let endpoint = connect(&root);
    let mut cleanup = Process(Some(endpoint.pid));
    let mut report = json!({"pid":endpoint.pid,"instanceId":endpoint.instance_id,"clientPid":std::process::id()});
    if let Ok(collection) = std::env::var("MIXCAT_DISCOVERY_COLLECTION") {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut index = 0;
        loop {
            let id = format!("task-before-close-{index}");
            index += 1;
            let result=exchange(&endpoint,json!({"id":id,"envelope":{"id":id,"command":{"type":"list_feed_runs","collectionId":collection}}}),Duration::from_secs(3)).unwrap();
            let run = &result["feed"]["runs"]["items"][0];
            if run["status"] == "running" && run["turnId"].is_string() {
                report["runId"] = run["id"].clone();
                report["turnId"] = run["turnId"].clone();
                report["requestId"] = json!(id);
                break;
            }
            assert!(
                Instant::now() < deadline,
                "Scheduled fixture did not start: {run}"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    } else {
        let id = format!("client-command-{}", std::process::id());
        exchange(
            &endpoint,
            json!({"id":id,"envelope":{"id":id,"command":{"type":"snapshot"}}}),
            Duration::from_secs(3),
        )
        .unwrap();
        report["requestId"] = json!(id);
    }
    println!("CLIENT_READY {report}");
    // Only a successful handoff transfers cleanup responsibility to the parent.
    cleanup.0.take();
}
#[test]
fn reopening_after_client_exit_keeps_the_command_receipt() {
    let root = workspace();
    let report = helper(&root, None);
    let _process = Process(Some(report["pid"].as_u64().unwrap() as u32));
    assert_ne!(report["clientPid"], report["pid"]);
    let endpoint = connect(&root);
    assert_eq!(endpoint.pid as u64, report["pid"].as_u64().unwrap());
    assert_eq!(endpoint.instance_id, report["instanceId"]);
    let receipt = exchange(
        &endpoint,
        json!({"id":"after-client-exit","inspectId":report["requestId"]}),
        Duration::from_secs(3),
    )
    .unwrap();
    assert_eq!(receipt["status"], "succeeded");
}
#[test]
fn a_scheduled_task_keeps_its_identity_and_finishes_after_its_client_process_exits() {
    let root = workspace();
    let node = std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into());
    let output = Command::new(node)
        .args(["--import", "tsx", "native/engine/tests/feed-process.ts"])
        .arg(&root)
        .arg("seed")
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
    let seeded: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let collection = seeded["collectionId"].as_str().unwrap();
    let workspace = root
        .join(".runtime/client/feed/collections")
        .join(collection)
        .join("workspace");
    let script = workspace.join("app-server");
    let body=fs::read_to_string(&script).unwrap().replace("const listed=await rpc('tools/list',{});","while (!(await import('node:fs')).existsSync('release')) await new Promise(done=>setTimeout(done,20));\n const listed=await rpc('tools/list',{});");
    fs::write(script, body).unwrap();
    let report = helper(&root, Some(collection));
    let endpoint = connect(&root);
    let _process = Process(Some(endpoint.pid));
    assert_eq!(endpoint.pid as u64, report["pid"].as_u64().unwrap());
    assert_eq!(endpoint.instance_id, report["instanceId"]);
    fs::write(workspace.join("release"), "continue after client exit").unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut index = 0;
    loop {
        let id = format!("read-after-close-{index}");
        index += 1;
        let result=exchange(&endpoint,json!({"id":id,"envelope":{"id":id,"command":{"type":"list_feed_runs","collectionId":collection}}}),Duration::from_secs(3)).unwrap();
        let run = &result["feed"]["runs"]["items"][0];
        assert_eq!(run["id"], report["runId"]);
        if run["status"] == "completed" {
            assert_eq!(run["turnId"], report["turnId"]);
            break;
        }
        assert!(
            Instant::now() < deadline,
            "Background task did not complete: {run}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(fs::read_to_string(workspace.join("starts")).unwrap(), "1");
    assert_eq!(
        exchange(
            &endpoint,
            json!({"id":"receipt-after-exit","inspectId":report["requestId"]}),
            Duration::from_secs(3)
        )
        .unwrap()["status"],
        "succeeded"
    );
    println!(
        "{}",
        json!({"scenario":"client-exit-background-completion-reconnect","clientPid":report["clientPid"],"enginePidBefore":report["pid"],"enginePidAfter":endpoint.pid,"runId":report["runId"],"turnId":report["turnId"],"status":"completed","nativeStarts":1,"receipt":"succeeded"})
    );
}
