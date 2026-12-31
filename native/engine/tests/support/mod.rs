use mixcat_engine::state::{PROJECT_SCHEMA_VERSION, PROJECT_STATE_FILE, SESSION_TOOLS};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

pub struct Engine {
    pub child: Child,
    pub ready: Value,
}
impl Engine {
    pub fn start(root: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
            .env("MIXCAT_HOST_CODEX_HOME", root.join("host-codex"))
            .env(
                "MIXCAT_CODEX",
                std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
            )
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
    pub fn request(&self, mut input: Value) -> Value {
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
pub fn request(address: &Value, input: Value) -> Value {
    let mut socket = TcpStream::connect(address.as_str().unwrap()).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(16)))
        .unwrap();
    writeln!(socket, "{}", input).unwrap();
    let mut output = String::new();
    BufReader::new(socket).read_line(&mut output).unwrap();
    serde_json::from_str(&output).unwrap()
}

pub fn write_project_sqlite(project_root: &Path, schema_version: i64, body: Option<&str>) {
    let db_path = project_root.join(PROJECT_STATE_FILE);
    fs::create_dir_all(db_path.parent().unwrap()).unwrap();
    let db = Connection::open(&db_path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE project_state (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL, body TEXT NOT NULL);",
    )
    .unwrap();
    if let Some(body) = body {
        db.execute(
            "INSERT INTO project_state(id, schema_version, body) VALUES(1, ?1, ?2)",
            rusqlite::params![schema_version, body],
        )
        .unwrap();
    }
    let _ = db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    drop(db);
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", db_path.display()));
        let _ = fs::remove_file(sidecar);
    }
}

fn default_session_state(project_root: &Path, with_existing_turn: bool) -> Value {
    let mut session = json!({
        "id": "default-session",
        "kind": "chat",
        "primaryIssueId": null,
        "name": "默认会话",
        "instructions": "Read the document",
        "tools": SESSION_TOOLS,
        "revision": 1,
        "model": null,
        "reasoningEffort": null,
        "skills": [],
        "plugins": [],
        "threads": if with_existing_turn { json!({"codex": "thread-existing"}) } else { json!({}) },
        "status": if with_existing_turn { "completed" } else { "idle" },
        "createdAt": "2026-12-11T00:00:00.000Z",
        "updatedAt": "2026-12-11T00:00:00.000Z",
    });
    let (tasks, conversation, project_status) = if with_existing_turn {
        (
            json!([{
                "id": "task-existing",
                "sessionId": "default-session",
                "instruction": "检查已有正文",
                "status": "completed",
                "nativeThreadId": "thread-existing",
                "turnId": "turn-existing",
                "attempt": 1,
                "input": null,
                "result": {"text": "审阅完成"},
                "error": null,
                "createdAt": "2026-12-11T00:00:00.000Z",
                "finishedAt": "2026-12-11T00:00:00.000Z",
                "runId": "run-private",
                "sessionSnapshot": {
                    "id": "default-session",
                    "kind": "chat",
                    "primaryIssueId": null,
                    "name": "默认会话",
                    "instructions": "Read the document",
                    "tools": SESSION_TOOLS,
                    "revision": 1,
                    "model": null,
                    "reasoningEffort": null,
                    "skills": [],
                    "plugins": [],
                    "createdAt": "2026-12-11T00:00:00.000Z",
                    "updatedAt": "2026-12-11T00:00:00.000Z"
                },
                "mode": "codex"
            }]),
            json!([{
                "id": "output-existing",
                "seq": 1,
                "sessionId": "default-session",
                "taskId": "task-existing",
                "nativeThreadId": "thread-existing",
                "turnId": "turn-existing",
                "itemId": "message-existing",
                "direction": "output",
                "source": {"kind": "session", "sessionId": "default-session", "name": "默认会话"},
                "content": {"type": "agentMessage", "text": "原始会话正文"},
                "text": "原始会话正文",
                "createdAt": "2026-12-11T00:00:00.000Z",
                "status": "completed",
                "rawItem": {"type": "agentMessage", "text": "原始会话正文"},
                "nativeRole": "assistant"
            }]),
            "completed",
        )
    } else {
        session["threads"] = json!({});
        (json!([]), json!([]), "idle")
    };
    json!({
        "project": {
            "id": "project-fixture",
            "name": "已有项目",
            "root": project_root,
            "status": project_status,
            "mode": "codex",
            "updatedAt": "2026-12-11T00:00:00.000Z"
        },
        "sessions": [session],
        "tasks": tasks,
        "activities": [],
        "conversation": conversation,
        "humanReviews": []
    })
}

pub fn fixture(variant: &str) -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let parent = root.join(".runtime/engine-tests");
    fs::create_dir_all(&parent).unwrap();
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let folder = parent.join(format!("snapshot-{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir(&folder).unwrap();
    let folder = fs::canonicalize(&folder).unwrap();
    #[cfg(windows)]
    let folder = PathBuf::from(folder.to_string_lossy().trim_start_matches(r"\\?\"));

    let project_dir = folder.join("项目 空间");
    fs::create_dir_all(&project_dir).unwrap();
    let client_dir = folder.join(".runtime/client");
    fs::create_dir_all(&client_dir).unwrap();

    match variant {
        "current" => {
            let state = default_session_state(&project_dir, true);
            write_project_sqlite(&project_dir, PROJECT_SCHEMA_VERSION, Some(&state.to_string()));
            fs::write(
                client_dir.join("projects.json"),
                serde_json::to_vec(&json!([project_dir])).unwrap(),
            )
            .unwrap();
        }
        "fresh" => {
            let state = default_session_state(&project_dir, false);
            write_project_sqlite(&project_dir, PROJECT_SCHEMA_VERSION, Some(&state.to_string()));
            fs::write(
                client_dir.join("projects.json"),
                serde_json::to_vec(&json!([project_dir])).unwrap(),
            )
            .unwrap();
        }
        "unavailable" => {
            let state = default_session_state(&project_dir, true);
            write_project_sqlite(&project_dir, PROJECT_SCHEMA_VERSION, Some(&state.to_string()));
            let broken_dir = folder.join("损坏项目");
            fs::create_dir_all(&broken_dir).unwrap();
            let broken_state = default_session_state(&broken_dir, true);
            write_project_sqlite(&broken_dir, 99, Some(&broken_state.to_string()));
            let empty_dir = folder.join("空状态项目");
            fs::create_dir_all(&empty_dir).unwrap();
            write_project_sqlite(&empty_dir, PROJECT_SCHEMA_VERSION, None);
            fs::write(
                client_dir.join("projects.json"),
                serde_json::to_vec(&json!([project_dir, broken_dir, empty_dir])).unwrap(),
            )
            .unwrap();
        }
        "malformed" => {
            let malformed = json!({
                "project": {
                    "id": "project-fixture",
                    "name": "已有项目",
                    "root": project_dir,
                    "status": "completed",
                    "mode": "codex",
                    "updatedAt": "2026-12-11T00:00:00.000Z"
                },
                "sessions": [17],
                "tasks": [],
                "activities": [],
                "conversation": [],
                "humanReviews": []
            });
            write_project_sqlite(
                &project_dir,
                PROJECT_SCHEMA_VERSION,
                Some(&malformed.to_string()),
            );
            fs::write(
                client_dir.join("projects.json"),
                serde_json::to_vec(&json!([project_dir])).unwrap(),
            )
            .unwrap();
        }
        other => panic!("unsupported test fixture variant: {other}"),
    }
    folder
}

#[allow(dead_code)]
#[path = "../../src/test_records.rs"]
mod test_records;
#[allow(unused_imports)]
pub use test_records::run as load_record;
