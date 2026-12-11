use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

struct Engine {
    child: Child,
    ready: Value,
}
impl Engine {
    fn start(root: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
            .args(["--workbench", root.to_str().unwrap()])
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut guard = Self {
            child,
            ready: Value::Null,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut text = String::new();
            let result = BufReader::new(stdout).read_line(&mut text).map(|_| text);
            let _ = tx.send(result);
        });
        let text = rx
            .recv_timeout(Duration::from_secs(8))
            .expect("engine readiness deadline")
            .unwrap();
        let ready: Value = serde_json::from_str(&text)
            .expect("engine publishes an authenticated reconnect endpoint");
        assert_eq!(ready["type"], "ready");
        guard.ready = ready;
        guard
    }
    fn request(&self, mut input: Value) -> Value {
        input["token"] = self.ready["token"].clone();
        request(&self.ready["address"], input)
    }
}
impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn request(address: &Value, input: Value) -> Value {
    let mut socket = TcpStream::connect(address.as_str().unwrap()).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(8)))
        .unwrap();
    writeln!(socket, "{}", input).unwrap();
    let mut output = String::new();
    BufReader::new(socket).read_line(&mut output).unwrap();
    serde_json::from_str(&output).unwrap()
}
fn fixture(variant: &str) -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let folder = root
        .join(".runtime/engine-tests")
        .join(format!("snapshot-{}-{suffix}", std::process::id()));
    fs::create_dir_all(&folder).unwrap();
    let outcome = Command::new("node")
        .args(["--import", "tsx", "native/engine/tests/generate-project.ts"])
        .arg(&folder)
        .arg(variant)
        .current_dir(&root)
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .status()
        .unwrap();
    assert!(
        outcome.success(),
        "old implementation must generate the fixture"
    );
    folder
}
fn normalized(mut result: Value) -> Value {
    let snapshot = result["snapshot"]
        .as_object_mut()
        .expect("AppReply.snapshot");
    assert!(snapshot.remove("generation").unwrap().is_u64());
    assert!(snapshot.remove("revision").unwrap().is_u64());
    result
}

fn state_files(folder: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    fs::read_dir(folder.join("项目 空间/.mixcat/state"))
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            (
                entry.file_name().to_string_lossy().into_owned(),
                fs::read(entry.path()).unwrap(),
            )
        })
        .collect()
}

#[test]
fn existing_project_snapshot_and_receipt_survive_client_reconnect() {
    let folder = fixture("current");
    let expected: Value =
        serde_json::from_slice(&fs::read(folder.join("expected.json")).unwrap()).unwrap();
    let database = folder.join("项目 空间/.mixcat/state/workflow.sqlite");
    let bytes = fs::read(&database).unwrap();
    let files = state_files(&folder);
    let mut engine = Engine::start(&folder);
    let input = json!({"id":"read-first","envelope":{"id":"snapshot-1","command":{"type":"snapshot","projectId":"project-fixture"}}});
    let first = engine.request(input.clone());
    assert_eq!(first["id"], "read-first");
    assert_eq!(normalized(first["result"].clone()), expected);
    assert!(
        engine.child.try_wait().unwrap().is_none(),
        "disconnect keeps engine alive"
    );
    let receipt = engine.request(json!({"id":"inspect","inspectId":"snapshot-1"}));
    assert_eq!(receipt["result"]["status"], "succeeded");
    assert_eq!(receipt["result"]["result"], first["result"]);
    let again = engine.request(input);
    assert_eq!(
        again["result"], first["result"],
        "same command id keeps the accepted reply after reconnect"
    );
    let conflict = engine.request(json!({"id":"conflict","envelope":{"id":"snapshot-1","command":{"type":"snapshot","projectId":"different-project"}}}));
    assert_eq!(conflict["error"], "同一命令编号不能用于不同内容。");
    let failed = engine.request(json!({"id":"missing-project","envelope":{"id":"missing-project","command":{"type":"snapshot","projectId":"missing"}}}));
    assert_eq!(failed["error"], "找不到项目。");
    let failed_receipt =
        engine.request(json!({"id":"inspect-failed","inspectId":"missing-project"}));
    assert_eq!(
        failed_receipt["result"],
        json!({"id":"missing-project","status":"failed","error":"找不到项目。"})
    );
    let unknown = engine.request(json!({"id":"inspect-unknown","inspectId":"missing"}));
    assert_eq!(
        unknown["result"],
        json!({"id":"missing","status":"unknown"})
    );
    assert_eq!(
        fs::read(database).unwrap(),
        bytes,
        "snapshot reads preserve old project database"
    );
    assert_eq!(
        state_files(&folder),
        files,
        "snapshot reading must not create or modify source sidecars"
    );
    assert!(
        !folder.join("项目 空间/.mixcat/read-snapshots").exists(),
        "project snapshot copies are cleaned after reading"
    );
}

#[test]
fn only_the_starting_user_secret_can_read_project_content() {
    let folder = fixture("current");
    let engine = Engine::start(&folder);
    let unauthorized = request(
        &engine.ready["address"],
        json!({"id":"unauthenticated","envelope":{"id":"read","command":{"type":"snapshot","projectId":"project-fixture"}}}),
    );
    assert_eq!(unauthorized["error"], "Unauthorized engine connection");
    assert!(unauthorized.get("result").is_none());
    let wrong = request(
        &engine.ready["address"],
        json!({"token":"wrong","id":"wrong","inspectId":"read"}),
    );
    assert_eq!(wrong["error"], "Unauthorized engine connection");
    let valid = engine.request(json!({"id":"read","envelope":{"id":"read","command":{"type":"snapshot","projectId":"project-fixture"}}}));
    assert_eq!(
        valid["result"]["snapshot"]["selected"]["project"]["id"],
        "project-fixture"
    );
}

#[test]
fn older_schema_snapshots_match_the_existing_reader_without_upgrading_source_data() {
    for schema in [1, 2, 3] {
        let folder = fixture(&format!("legacy-{schema}"));
        let expected: Value =
            serde_json::from_slice(&fs::read(folder.join("expected.json")).unwrap()).unwrap();
        let database = folder.join("项目 空间/.mixcat/state/workflow.sqlite");
        let source = fs::read(&database).unwrap();
        let engine = Engine::start(&folder);
        let response = engine.request(json!({"id":"legacy","envelope":{"id":"legacy-read","command":{"type":"snapshot","projectId":"project-fixture"}}}));
        assert_eq!(
            normalized(response["result"].clone()),
            expected,
            "schema {schema}"
        );
        assert_eq!(
            fs::read(database).unwrap(),
            source,
            "source schema {schema} is unchanged"
        );
    }
}

#[test]
fn unavailable_project_remains_visible_and_one_connection_handles_multiple_requests() {
    let folder = fixture("unavailable");
    let expected: Value =
        serde_json::from_slice(&fs::read(folder.join("expected.json")).unwrap()).unwrap();
    let engine = Engine::start(&folder);
    let mut socket = TcpStream::connect(engine.ready["address"].as_str().unwrap()).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(8)))
        .unwrap();
    let input = json!({"token":engine.ready["token"],"id":"catalog","envelope":{"id":"catalog-read","command":{"type":"snapshot","projectId":"project-fixture"}}});
    writeln!(socket, "{input}").unwrap();
    let mut reader = BufReader::new(socket);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(normalized(response["result"].clone()), expected);
    let inspect = json!({"token":engine.ready["token"],"id":"inspect","inspectId":"catalog-read"});
    writeln!(reader.get_mut(), "{inspect}").unwrap();
    line.clear();
    reader.read_line(&mut line).unwrap();
    let receipt: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(receipt["result"]["status"], "succeeded");
    assert_eq!(receipt["result"]["result"], response["result"]);
}

#[test]
fn historical_messages_review_actions_and_archived_threads_match_the_existing_projection() {
    let folder = fixture("rich");
    let expected: Value =
        serde_json::from_slice(&fs::read(folder.join("expected.json")).unwrap()).unwrap();
    let engine = Engine::start(&folder);
    let response=engine.request(json!({"id":"rich","envelope":{"id":"rich","command":{"type":"snapshot","projectId":"project-fixture"}}}));
    assert_eq!(normalized(response["result"].clone()), expected);
}

#[test]
fn malformed_history_is_reported_as_an_unavailable_project() {
    let folder = fixture("malformed");
    let engine = Engine::start(&folder);
    let response =
        engine.request(json!({"id":"bad","envelope":{"id":"bad","command":{"type":"snapshot"}}}));
    assert_eq!(
        response["result"]["snapshot"]["projects"][0]["status"],
        "blocked"
    );
    assert!(response["result"]["snapshot"]["projects"][0]["unavailable"].is_string());
}

#[test]
fn live_wal_contents_are_read_without_modifying_the_source_database_or_sidecars() {
    let folder = fixture("current");
    let database = folder.join("项目 空间/.mixcat/state/workflow.sqlite");
    let original_main = fs::read(&database).unwrap();
    let writer = rusqlite::Connection::open(&database).unwrap();
    writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    let body: String = writer
        .query_row("SELECT body FROM project_state WHERE id=1", [], |row| {
            row.get(0)
        })
        .unwrap();
    let mut changed: Value = serde_json::from_str(&body).unwrap();
    changed["project"]["name"] = json!("WAL 内的新名称");
    writer
        .execute(
            "UPDATE project_state SET body=? WHERE id=1",
            [changed.to_string()],
        )
        .unwrap();
    assert_eq!(
        fs::read(&database).unwrap(),
        original_main,
        "fixture change lives only in WAL"
    );
    let before = state_files(&folder);
    assert!(before
        .get("workflow.sqlite-wal")
        .is_some_and(|wal| !wal.is_empty()));
    let engine = Engine::start(&folder);
    let reply=engine.request(json!({"id":"wal","envelope":{"id":"wal","command":{"type":"snapshot","projectId":"project-fixture"}}}));
    assert_eq!(
        reply["result"]["snapshot"]["selected"]["project"]["name"],
        "WAL 内的新名称"
    );
    assert_eq!(
        state_files(&folder),
        before,
        "source main/WAL/SHM bytes are unchanged"
    );
}

#[test]
fn hardlinked_sqlite_files_are_rejected_without_altering_their_contents() {
    for suffix in ["", "-shm"] {
        let folder = fixture("current");
        let database = folder.join("项目 空间/.mixcat/state/workflow.sqlite");
        let sidecar = PathBuf::from(format!("{}{suffix}", database.display()));
        let linked = folder.join("项目 空间/.mixcat/state/linked.sqlite");
        if suffix.is_empty() {
            fs::hard_link(&database, &linked).unwrap();
        } else {
            fs::write(&linked, vec![0u8; 32768]).unwrap();
            fs::hard_link(&linked, &sidecar).unwrap();
        }
        let before = state_files(&folder);
        let engine = Engine::start(&folder);
        let reply = engine.request(
            json!({"id":"linked","envelope":{"id":"linked","command":{"type":"snapshot"}}}),
        );
        assert_eq!(
            reply["result"]["snapshot"]["projects"][0]["unavailable"],
            "项目数据库及旁文件必须是项目内无链接的普通文件。"
        );
        assert_eq!(state_files(&folder), before);
    }
}

#[test]
fn invalid_workbench_roots_are_rejected_before_starting_a_service() {
    for root in ["relative-project", "C:\\"] {
        let mut process = Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
            .args(["--workbench", root])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(status) = process.try_wait().unwrap() {
                assert!(!status.success());
                break;
            }
            if std::time::Instant::now() > deadline {
                let _ = process.kill();
                let _ = process.wait();
                panic!("invalid workbench root started an engine");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let mut error = String::new();
        std::io::Read::read_to_string(&mut process.stderr.take().unwrap(), &mut error).unwrap();
        assert!(error.contains("请选择非 C 盘的本地项目绝对路径。"));
    }
}
