#[allow(dead_code)]
mod support;
use mixcat_engine::state::{PROJECT_SCHEMA_VERSION, PROJECT_STATE_FILE, SESSION_TOOLS};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use support::{fixture, request, write_project_sqlite, Engine};

fn normalized(mut result: Value) -> Value {
    let snapshot = result["snapshot"]
        .as_object_mut()
        .expect("AppReply.snapshot");
    assert!(snapshot.remove("generation").unwrap().is_u64());
    assert!(snapshot.remove("revision").unwrap().is_u64());
    assert_eq!(
        snapshot.remove("agentRuntime").unwrap()["active"],
        "codex"
    );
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

fn assert_clean_project_snapshot_shape(selected: &Value) {
    let obj = selected.as_object().expect("ProjectSnapshot object");
    for required in [
        "project",
        "managementRevision",
        "sessions",
        "tasks",
        "activities",
        "humanReviews",
        "conversation",
        "requests",
    ] {
        assert!(obj.contains_key(required), "missing required key {required}");
    }
    for retired in [
        "nodes",
        "archivedNodes",
        "edges",
        "groups",
        "edgeLayouts",
        "handoffs",
        "messages",
        "reviewPolicy",
        "resumeNodeIds",
        "templateSetup",
    ] {
        assert!(!obj.contains_key(retired), "unexpected retired key {retired}");
    }
}

#[test]
fn existing_project_snapshot_and_receipt_survive_client_reconnect() {
    let folder = fixture("current");
    let database = folder.join("项目 空间").join(PROJECT_STATE_FILE);
    let bytes = fs::read(&database).unwrap();
    let files = state_files(&folder);
    let mut engine = Engine::start(&folder);
    let input = json!({"id":"read-first","envelope":{"id":"snapshot-1","command":{"type":"snapshot","projectId":"project-fixture"}}});
    let first = engine.request(input.clone());
    assert_eq!(first["id"], "read-first");
    let clean = normalized(first["result"].clone());
    let selected = &clean["snapshot"]["selected"];
    assert_clean_project_snapshot_shape(selected);
    assert_eq!(selected["project"]["id"], "project-fixture");
    assert_eq!(selected["project"]["name"], "已有项目");
    assert_eq!(selected["project"]["status"], "completed");
    assert_eq!(selected["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(selected["sessions"][0]["id"], "default-session");
    assert_eq!(selected["sessions"][0]["nativeThreadId"], "thread-existing");
    assert_eq!(selected["sessions"][0]["historyPending"], false);
    assert!(selected["sessions"][0].get("threads").is_none());
    assert_eq!(selected["tasks"][0]["id"], "task-existing");
    assert_eq!(selected["tasks"][0]["sessionId"], "default-session");
    assert_eq!(selected["tasks"][0]["nativeThreadId"], "thread-existing");
    assert!(selected["tasks"][0].get("runId").is_none());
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
        "snapshot reads preserve existing project.sqlite database"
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
fn legacy_workflow_sqlite_directory_is_upgraded_cleanly_to_project_sqlite_v1() {
    let folder = fixture("fresh");
    let project_dir = folder.join("项目 空间");
    fs::remove_file(project_dir.join(PROJECT_STATE_FILE)).unwrap();
    fs::create_dir_all(project_dir.join("docs")).unwrap();
    fs::write(project_dir.join("docs/spec.md"), "# 规范正文").unwrap();

    let legacy_db = rusqlite::Connection::open(project_dir.join(".mixcat/state/workflow.sqlite")).unwrap();
    legacy_db
        .execute_batch(
            "CREATE TABLE project_state (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL, body TEXT NOT NULL);",
        )
        .unwrap();
    let legacy_state = json!({
        "project": {
            "id": "legacy-upgraded-id",
            "name": "旧版工作流项目",
            "root": project_dir,
            "status": "idle",
            "mode": "codex",
            "updatedAt": "2026-12-01T00:00:00.000Z"
        },
        "nodes": [{"id": "plan", "name": "规划"}],
        "edges": [],
        "tasks": []
    });
    legacy_db
        .execute(
            "INSERT INTO project_state VALUES(1, 4, ?1)",
            [legacy_state.to_string()],
        )
        .unwrap();
    drop(legacy_db);

    let engine = Engine::start(&folder);
    let catalog = engine.request(json!({
        "id": "legacy-list",
        "envelope": {
            "id": "legacy-list",
            "command": {"type": "snapshot"}
        }
    }));
    assert!(catalog["error"].is_null(), "{catalog}");
    let projects = catalog["result"]["snapshot"]["projects"].as_array().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0]["name"], "旧版工作流项目");
    let upgraded_id = projects[0]["id"].as_str().unwrap();
    assert_ne!(upgraded_id, "legacy-upgraded-id");

    let response = engine.request(json!({
        "id": "legacy",
        "envelope": {
            "id": "legacy-read",
            "command": {"type": "snapshot", "projectId": upgraded_id}
        }
    }));
    assert!(response["error"].is_null(), "{response}");
    let selected = &response["result"]["snapshot"]["selected"];
    assert_clean_project_snapshot_shape(selected);
    assert_eq!(selected["project"]["id"], upgraded_id);
    assert_eq!(selected["project"]["name"], "旧版工作流项目");
    assert_eq!(selected["sessions"][0]["id"], "default-session");
    assert_eq!(selected["managementRevision"], 1);
    assert!(!project_dir.join(".mixcat/state/workflow.sqlite").exists());
    assert!(project_dir.join(PROJECT_STATE_FILE).is_file());
}

#[test]
fn unavailable_project_remains_visible_and_one_connection_handles_multiple_requests() {
    let folder = fixture("unavailable");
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
    assert!(response["error"].is_null(), "{response}");
    let projects = response["result"]["snapshot"]["projects"]
        .as_array()
        .unwrap();
    assert_eq!(projects.len(), 3);
    assert_eq!(projects[0]["id"], "project-fixture");
    assert_eq!(projects[1]["status"], "blocked");
    assert!(projects[1]["unavailable"].is_string());
    assert_eq!(projects[2]["status"], "blocked");
    assert!(projects[2]["unavailable"].is_string());
    let inspect = json!({"token":engine.ready["token"],"id":"inspect","inspectId":"catalog-read"});
    writeln!(reader.get_mut(), "{inspect}").unwrap();
    line.clear();
    reader.read_line(&mut line).unwrap();
    let receipt: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(receipt["result"]["status"], "succeeded");
    assert_eq!(receipt["result"]["result"], response["result"]);
}

#[test]
fn rich_sessions_reviews_materials_and_conversation_project_cleanly() {
    let folder = fixture("fresh");
    let project_dir = folder.join("项目 空间");
    let issue_id = "474f0ffc-2241-4af2-b6c9-14317187695e";
    let rich_state = json!({
        "project": {
            "id": "project-fixture",
            "name": "多会话项目",
            "root": project_dir,
            "status": "blocked",
            "mode": "codex",
            "updatedAt": "2026-12-15T00:00:00.000Z"
        },
        "management": {
            "revision": 2,
            "items": [{
                "id": issue_id,
                "kind": "issue",
                "number": 1,
                "title": "实现单会话模型",
                "body": "当前正文",
                "acceptance": "全部测试通过",
                "status": "doing",
                "priority": "P1",
                "ownerId": "agent",
                "parentId": null,
                "position": 0,
                "issueType": "feature",
                "path": null,
                "archived": false,
                "revision": 2,
                "createdAt": "2026-12-15T00:00:00.000Z",
                "updatedAt": "2026-12-15T00:00:00.000Z",
                "comments": []
            }],
            "events": [],
            "receipts": []
        },
        "sessions": [
            {
                "id": "default-session",
                "kind": "chat",
                "primaryIssueId": null,
                "name": "默认会话",
                "instructions": "自由探讨",
                "tools": SESSION_TOOLS,
                "revision": 1,
                "model": null,
                "reasoningEffort": null,
                "skills": [],
                "plugins": [],
                "threads": {"codex": "thread-chat"},
                "status": "idle",
                "createdAt": "2026-12-15T00:00:00.000Z",
                "updatedAt": "2026-12-15T00:00:00.000Z"
            },
            {
                "id": "issue-session-1",
                "kind": "issue",
                "primaryIssueId": issue_id,
                "name": "I-1 实现单会话模型",
                "instructions": "专注执行 I-1",
                "tools": SESSION_TOOLS,
                "revision": 1,
                "model": "gpt-5.4",
                "reasoningEffort": "high",
                "skills": [],
                "plugins": [],
                "threads": {"codex": "thread-issue-1", "antigravity": "acp-other"},
                "status": "blocked",
                "createdAt": "2026-12-15T00:00:00.000Z",
                "updatedAt": "2026-12-15T00:00:00.000Z"
            }
        ],
        "tasks": [],
        "activities": [{
            "id": 1,
            "createdAt": "2026-12-15T00:00:00.000Z",
            "kind": "review",
            "sessionId": "issue-session-1",
            "taskId": null,
            "text": "发起方案核对"
        }],
        "conversation": [
            {
                "id": "c-2",
                "seq": 2,
                "sessionId": "issue-session-1",
                "taskId": null,
                "nativeThreadId": "thread-issue-1",
                "turnId": "turn-1",
                "itemId": "m-2",
                "direction": "output",
                "source": {"kind": "session", "sessionId": "issue-session-1", "name": "I-1 实现单会话模型"},
                "content": {"type": "agentMessage", "text": "第二条"},
                "text": "第二条",
                "createdAt": "2026-12-15T00:00:02.000Z"
            },
            {
                "id": "c-1",
                "seq": 1,
                "sessionId": "default-session",
                "taskId": null,
                "nativeThreadId": "thread-chat",
                "turnId": "turn-0",
                "itemId": "m-1",
                "direction": "input",
                "source": {"kind": "user"},
                "content": {"type": "userMessage", "text": "第一条"},
                "text": "第一条",
                "createdAt": "2026-12-15T00:00:01.000Z"
            }
        ],
        "humanReviews": [
            {
                "id": "rev-current",
                "projectId": "project-fixture",
                "kind": "review",
                "reviewKey": "spec-review",
                "version": 2,
                "requestId": "req-rev-2",
                "sessionId": "issue-session-1",
                "taskId": "task-1",
                "nativeThreadId": "thread-issue-1",
                "turnId": "turn-1",
                "callId": "call-2",
                "title": "最新方案核对",
                "content": {"summary": "v2"},
                "attachments": [],
                "sourceFiles": [],
                "bundleHash": "sha256:current",
                "status": "pending",
                "createdAt": "2026-12-15T00:00:02.000Z",
                "decision": null,
                "supersededBy": null,
                "itemMaterials": [{
                    "id": issue_id,
                    "kind": "issue",
                    "body": "当前正文",
                    "acceptance": "全部测试通过",
                    "issueType": "feature"
                }]
            },
            {
                "id": "rev-stale",
                "projectId": "project-fixture",
                "kind": "review",
                "reviewKey": "spec-review",
                "version": 1,
                "requestId": "req-rev-1",
                "sessionId": "issue-session-1",
                "taskId": "task-0",
                "nativeThreadId": "thread-issue-1",
                "turnId": "turn-0",
                "callId": "call-1",
                "title": "旧版方案核对",
                "content": {"summary": "v1"},
                "attachments": [],
                "sourceFiles": [],
                "bundleHash": "sha256:stale",
                "status": "superseded",
                "createdAt": "2026-12-15T00:00:01.000Z",
                "decision": null,
                "supersededBy": "rev-current",
                "itemMaterials": [{
                    "id": issue_id,
                    "kind": "issue",
                    "body": "旧版正文",
                    "acceptance": "全部测试通过",
                    "issueType": "feature"
                }]
            }
        ]
    });
    fs::remove_file(project_dir.join(PROJECT_STATE_FILE)).unwrap();
    write_project_sqlite(
        &project_dir,
        PROJECT_SCHEMA_VERSION,
        Some(&rich_state.to_string()),
    );

    let engine = Engine::start(&folder);
    let response = engine.request(json!({
        "id": "rich",
        "envelope": {"id": "rich", "command": {"type": "snapshot", "projectId": "project-fixture"}}
    }));
    assert!(response["error"].is_null(), "{response}");
    let selected = &response["result"]["snapshot"]["selected"];
    assert_clean_project_snapshot_shape(selected);
    assert_eq!(selected["managementRevision"], 2);
    assert_eq!(selected["sessions"][1]["nativeThreadId"], "thread-issue-1");
    assert_eq!(selected["conversation"][0]["id"], "c-1");
    assert_eq!(selected["conversation"][1]["id"], "c-2");
    assert_eq!(selected["humanReviews"][0]["materialsCurrent"], true);
    assert_eq!(selected["humanReviews"][1]["materialsCurrent"], false);
    assert_eq!(selected["humanReviews"][1]["supersededBy"], "rev-current");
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
    let database = folder.join("项目 空间").join(PROJECT_STATE_FILE);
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
        .get("project.sqlite-wal")
        .is_some_and(|wal| !wal.is_empty()));
    let engine = Engine::start(&folder);
    let reply = engine.request(json!({"id":"wal","envelope":{"id":"wal","command":{"type":"snapshot","projectId":"project-fixture"}}}));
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
        let database = folder.join("项目 空间").join(PROJECT_STATE_FILE);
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
