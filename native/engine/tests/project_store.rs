use mixcat_engine::{
    legacy_cleanup::cleanup_legacy_if_needed,
    state::{
        decode, decode_project, initial_project_state, COMFY_TOOLS, PROJECT_SCHEMA_VERSION,
        PROJECT_STATE_FILE, SESSION_TOOLS,
    },
    storage::read_project,
    store::{ProjectStore, StoreError},
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

struct TempProjectDir(PathBuf);

impl TempProjectDir {
    fn new(label: &str) -> Self {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        let base = repo.join(".runtime/project-store-tests");
        fs::create_dir_all(&base).unwrap();
        let folder = loop {
            let mut bytes = [0u8; 16];
            getrandom::fill(&mut bytes).unwrap();
            let suffix = bytes
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let candidate = base.join(format!("{label}-{suffix}"));
            match fs::create_dir(&candidate) {
                Ok(()) => break candidate,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("{error}"),
            }
        };
        let project_root = folder.join("项目 空间");
        fs::create_dir(&project_root).unwrap();
        Self(project_root)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl std::ops::Deref for TempProjectDir {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Drop for TempProjectDir {
    fn drop(&mut self) {
        if let Some(container) = self.0.parent() {
            let _ = fs::remove_dir_all(container);
        }
    }
}

fn temp_project_dir(label: &str) -> TempProjectDir {
    TempProjectDir::new(label)
}

fn register_standard_project(root: &Path, id: &str, name: &str) -> (ProjectStore, bool) {
    ProjectStore::register(root, || {
        Ok(initial_project_state(
            root,
            id.to_string(),
            name.to_string(),
            "codex",
            false,
            "2026-12-31T00:00:00.000Z",
        ))
    })
    .unwrap()
}

fn write_legacy_v4_workflow_sqlite(
    root: &Path,
    project_id: &str,
    project_name: &str,
    template: Option<&str>,
) {
    let state_dir = root.join(".mixcat/state");
    fs::create_dir_all(&state_dir).unwrap();
    let db_path = state_dir.join("workflow.sqlite");
    let db = Connection::open(&db_path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE project_state (
             id INTEGER PRIMARY KEY CHECK(id=1),
             schema_version INTEGER NOT NULL,
             body TEXT NOT NULL
         );",
    )
    .unwrap();
    let mut project = json!({
        "id": project_id,
        "name": project_name,
        "root": root,
        "status": "idle",
        "mode": "codex",
        "updatedAt": "2026-12-30T10:00:00.000Z"
    });
    if let Some(tpl) = template {
        project["template"] = json!(tpl);
    }
    let legacy_body = json!({
        "project": project,
        "nodes": [{"id": "plan", "name": "规划", "threads": {}, "status": "idle"}],
        "edges": [],
        "groups": [],
        "tasks": [],
        "handoffs": [],
        "activities": [],
        "conversation": [],
        "messages": [],
        "humanReviews": [],
        "reviewPolicy": {"revision": 0, "checkpoints": []}
    });
    db.execute(
        "INSERT INTO project_state(id, schema_version, body) VALUES (1, 4, ?)",
        [legacy_body.to_string()],
    )
    .unwrap();
    drop(db);

    // Populate legacy sidecar & runtime directories that must be cleaned up.
    fs::write(state_dir.join("writer.sqlite"), b"legacy-writer").unwrap();
    fs::write(state_dir.join("writer.sqlite-wal"), b"legacy-writer-wal").unwrap();
    fs::create_dir_all(root.join(".mixcat/items")).unwrap();
    fs::write(root.join(".mixcat/items/old-todo.json"), "{}").unwrap();
    fs::create_dir_all(root.join(".mixcat/attachments/node-plan")).unwrap();
    fs::write(
        root.join(".mixcat/attachments/node-plan/cache.bin"),
        b"cached",
    )
    .unwrap();
    fs::create_dir_all(root.join(".mixcat/read-snapshots/stale")).unwrap();
    fs::write(
        root.join(".mixcat/read-snapshots/stale/workflow.sqlite"),
        b"snap",
    )
    .unwrap();
}

#[test]
fn initial_project_state_creates_project_sqlite_v1_for_standard_and_comfy_projects() {
    assert_eq!(PROJECT_STATE_FILE, ".mixcat/state/project.sqlite");
    assert_eq!(PROJECT_SCHEMA_VERSION, 1);

    let standard_dir = temp_project_dir("init-standard");
    let (store, created) = register_standard_project(&standard_dir, "proj-std-1", "标准工作区项目");
    assert!(created);
    assert!(standard_dir.join(PROJECT_STATE_FILE).is_file());
    assert!(!standard_dir.join(".mixcat/state/workflow.sqlite").exists());

    let current = store.current();
    assert_eq!(current["project"]["id"], "proj-std-1");
    assert_eq!(current["project"]["name"], "标准工作区项目");
    assert_eq!(current["project"]["status"], "idle");
    assert_eq!(current["project"]["mode"], "codex");
    assert!(current["project"].get("template").is_none());
    assert!(current.get("nodes").is_none());
    assert!(current.get("edges").is_none());
    assert!(current.get("reviewPolicy").is_none());

    let sessions = current["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["name"], "默认会话");
    assert_eq!(sessions[0]["kind"], "chat");
    assert!(sessions[0]["primaryIssueId"].is_null());
    let expected_std_tools: Vec<Value> = SESSION_TOOLS.iter().map(|t| json!(t)).collect();
    assert_eq!(sessions[0]["tools"], Value::Array(expected_std_tools));
    for empty_array in ["tasks", "activities", "conversation", "humanReviews"] {
        assert_eq!(current[empty_array], json!([]));
    }
    drop(store);

    // Reopening existing project via register returns created == false without overwriting state.
    let (reopened, created_again) = ProjectStore::register(&standard_dir, || {
        panic!("existing project.sqlite must not invoke create initializer")
    })
    .unwrap();
    assert!(!created_again);
    assert_eq!(reopened.current()["project"]["id"], "proj-std-1");
    drop(reopened);

    // ComfyUI project initializes comfy-assistant session with COMFY_TOOLS.
    let comfy_dir = temp_project_dir("init-comfy");
    let (comfy_store, comfy_created) = ProjectStore::register(&comfy_dir, || {
        Ok(initial_project_state(
            &comfy_dir,
            "proj-comfy-init".into(),
            "生图工作区".into(),
            "antigravity",
            true,
            "2026-12-31T01:00:00.000Z",
        ))
    })
    .unwrap();
    assert!(comfy_created);
    let comfy_state = comfy_store.current();
    assert_eq!(comfy_state["project"]["template"], "comfyui");
    assert_eq!(comfy_state["project"]["mode"], "antigravity");
    let comfy_sessions = comfy_state["sessions"].as_array().unwrap();
    assert_eq!(comfy_sessions.len(), 1);
    assert_eq!(comfy_sessions[0]["id"], "comfy-assistant");
    assert_eq!(comfy_sessions[0]["kind"], "comfy");
    assert!(comfy_sessions[0]["primaryIssueId"].is_null());
    let comfy_tools = comfy_sessions[0]["tools"].as_array().unwrap();
    for tool in SESSION_TOOLS.iter().chain(COMFY_TOOLS.iter()) {
        assert!(
            comfy_tools.contains(&json!(tool)),
            "missing comfy session tool {tool}"
        );
    }
}

#[test]
fn exclusive_writer_lock_blocks_second_store_until_owner_is_dropped() {
    let dir = temp_project_dir("writer-lock");
    let (owner, _) = register_standard_project(&dir, "proj-lock", "独占写锁项目");

    assert!(matches!(ProjectStore::open(&dir), Err(StoreError::Busy)));
    assert!(matches!(
        ProjectStore::register(&dir, || unreachable!()),
        Err(StoreError::Busy)
    ));

    // Read-only snapshot copy reader still succeeds while writer holds exclusive lock.
    let (schema, raw_body) = read_project(&dir.join(PROJECT_STATE_FILE), &dir).unwrap();
    assert_eq!(schema, PROJECT_SCHEMA_VERSION);
    let decoded = decode(&dir, schema, &raw_body).unwrap();
    assert_eq!(decoded["project"]["name"], "独占写锁项目");
    assert!(!dir.join(".mixcat/read-snapshots").exists());

    drop(owner);
    let reopened = ProjectStore::open(&dir).expect("acquires released writer lock");
    assert_eq!(reopened.current()["project"]["id"], "proj-lock");
}

#[test]
fn atomic_commit_snapshot_read_optimistic_concurrency_and_rollback_preserve_integrity() {
    let dir = temp_project_dir("atomic-commit");
    let (mut store, _) = register_standard_project(&dir, "proj-atomic", "初始名称");
    let initial = store.current().clone();

    let mut candidate = store.candidate();
    candidate["project"]["name"] = json!("提交后新名称");
    candidate["sessions"].as_array_mut().unwrap().push(json!({
        "id": "issue-session-1",
        "kind": "issue",
        "primaryIssueId": "issue-101",
        "name": "I-1 实现新存储",
        "instructions": "围绕 I-1 执行",
        "tools": SESSION_TOOLS,
        "revision": 1,
        "model": null,
        "reasoningEffort": null,
        "skills": [],
        "plugins": [],
        "threads": {},
        "status": "idle",
        "createdAt": "2026-12-31T02:00:00.000Z",
        "updatedAt": "2026-12-31T02:00:00.000Z"
    }));
    assert_eq!(store.current(), &initial, "candidate mutation is isolated");

    store.commit(candidate).unwrap();
    assert_eq!(store.current()["project"]["name"], "提交后新名称");
    assert_eq!(store.current()["sessions"].as_array().unwrap().len(), 2);

    let (schema, body) = read_project(&dir.join(PROJECT_STATE_FILE), &dir).unwrap();
    assert_eq!(schema, 1);
    let snapshot = decode(&dir, schema, &body).unwrap();
    assert_eq!(snapshot["project"]["name"], "提交后新名称");
    assert_eq!(snapshot["sessions"][1]["primaryIssueId"], "issue-101");

    // SQLite trigger abort retains trusted in-memory and persisted state, then recovers.
    let before_abort = store.current().clone();
    let external_db = Connection::open(dir.join(PROJECT_STATE_FILE)).unwrap();
    external_db
        .execute_batch(
            "CREATE TRIGGER reject_update BEFORE UPDATE ON project_state
             BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
        )
        .unwrap();
    let mut doomed = store.candidate();
    doomed["project"]["name"] = json!("被回滚的名称");
    assert!(store.commit(doomed).is_err());
    assert_eq!(store.current(), &before_abort);
    external_db
        .execute_batch("DROP TRIGGER reject_update;")
        .unwrap();

    let mut recovered = store.candidate();
    recovered["project"]["name"] = json!("恢复后提交");
    store.commit(recovered).unwrap();
    assert_eq!(store.current()["project"]["name"], "恢复后提交");

    // External concurrent body update triggers StoreError::Stale without clobbering.
    let mut externally_updated = store.candidate();
    externally_updated["project"]["name"] = json!("外部较新状态");
    external_db
        .execute(
            "UPDATE project_state SET body = ? WHERE id = 1",
            [externally_updated.to_string()],
        )
        .unwrap();
    drop(external_db);

    let mut stale_candidate = store.candidate();
    stale_candidate["project"]["name"] = json!("过期候选");
    assert!(matches!(
        store.commit(stale_candidate),
        Err(StoreError::Stale)
    ));
    let (_, latest_body) = read_project(&dir.join(PROJECT_STATE_FILE), &dir).unwrap();
    assert_eq!(
        decode(&dir, 1, &latest_body).unwrap()["project"]["name"],
        "外部较新状态"
    );
}

#[test]
fn schema_v1_validates_sessions_primary_issue_uniqueness_and_rejects_legacy_fields() {
    let dir = temp_project_dir("schema-validation");
    let valid = initial_project_state(
        &dir,
        "proj-val".into(),
        "校验项目".into(),
        "codex",
        false,
        "2026-12-31T00:00:00.000Z",
    );
    let valid_str = valid.to_string();

    // Schema != 1 is rejected.
    for bad_schema in [0, 2, 3, 4, -1] {
        assert!(
            decode_project(&dir, bad_schema, &valid_str).is_err(),
            "schema {bad_schema} must be rejected"
        );
    }

    // Legacy workflow top-level structures are rejected.
    for legacy_key in ["nodes", "edges", "groups", "handoffs", "messages", "reviewPolicy"] {
        let mut with_legacy = valid.clone();
        with_legacy[legacy_key] = json!([]);
        assert!(
            decode(&dir, 1, &with_legacy.to_string()).is_err(),
            "legacy field {legacy_key} must be rejected"
        );
    }

    // Retired non-comfyui templates are rejected.
    for retired_tpl in ["web-product", "bug-fix", "research-analysis", "content-creation"] {
        let mut bad_tpl = valid.clone();
        bad_tpl["project"]["template"] = json!(retired_tpl);
        assert!(
            decode(&dir, 1, &bad_tpl.to_string()).is_err(),
            "retired template {retired_tpl} must be rejected"
        );
    }

    // Duplicate primaryIssueId across issue sessions is rejected.
    let issue_session = |id: &str, issue_id: Value| {
        json!({
            "id": id,
            "kind": "issue",
            "primaryIssueId": issue_id,
            "name": format!("Issue Session {id}"),
            "instructions": "",
            "tools": SESSION_TOOLS,
            "revision": 1,
            "threads": {},
            "status": "idle",
            "createdAt": "2026-12-31T00:00:00.000Z",
            "updatedAt": "2026-12-31T00:00:00.000Z"
        })
    };

    let mut dup_issue = valid.clone();
    dup_issue["sessions"]
        .as_array_mut()
        .unwrap()
        .push(issue_session("sess-i1-a", json!("issue-1")));
    dup_issue["sessions"]
        .as_array_mut()
        .unwrap()
        .push(issue_session("sess-i1-b", json!("issue-1")));
    assert!(
        decode(&dir, 1, &dup_issue.to_string()).is_err(),
        "duplicate primaryIssueId must be rejected"
    );

    // Issue session missing primaryIssueId is rejected.
    let mut missing_issue = valid.clone();
    missing_issue["sessions"]
        .as_array_mut()
        .unwrap()
        .push(issue_session("sess-no-issue", Value::Null));
    assert!(decode(&dir, 1, &missing_issue.to_string()).is_err());

    // Chat session with non-null primaryIssueId is rejected.
    let mut chat_with_issue = valid.clone();
    chat_with_issue["sessions"][0]["primaryIssueId"] = json!("issue-9");
    assert!(decode(&dir, 1, &chat_with_issue.to_string()).is_err());

    // Retired workflow tools (handoff, send_message, update_workflow, edge_*) are rejected.
    for retired_tool in ["handoff", "send_message", "update_workflow", "edge_review"] {
        let mut bad_tools = valid.clone();
        bad_tools["sessions"][0]["tools"] = json!(["get_project_context", retired_tool]);
        assert!(
            decode(&dir, 1, &bad_tools.to_string()).is_err(),
            "retired tool {retired_tool} must be rejected"
        );
    }

    // Activities accept valid v1 sessionId/null entries and reject non-objects or legacy nodeId.
    let mut valid_with_activities = valid.clone();
    valid_with_activities["activities"] = json!([
        {"id": 1, "sessionId": "default-session", "taskId": "t-1", "kind": "turn", "text": "ok", "createdAt": "2026-12-31T00:00:00.000Z"},
        {"id": 2, "sessionId": null, "taskId": null, "kind": "recovery", "text": "recovered", "createdAt": "2026-12-31T00:00:01.000Z"}
    ]);
    assert!(decode_project(&dir, 1, &valid_with_activities.to_string()).is_ok());

    let mut activity_with_node_id = valid.clone();
    activity_with_node_id["activities"] = json!([
        {"id": 1, "nodeId": "plan", "taskId": "t-1", "kind": "turn", "text": "legacy", "createdAt": "2026-12-31T00:00:00.000Z"}
    ]);
    assert!(
        decode_project(&dir, 1, &activity_with_node_id.to_string()).is_err(),
        "activities entry with legacy nodeId must be rejected"
    );

    let mut non_object_activity = valid.clone();
    non_object_activity["activities"] = json!(["not-an-object"]);
    assert!(
        decode_project(&dir, 1, &non_object_activity.to_string()).is_err(),
        "non-object activities entry must be rejected"
    );

    // Root directory mismatch is rejected.
    let other_dir = temp_project_dir("other-root");
    assert!(decode(&other_dir, 1, &valid_str).is_err());
}

#[test]
fn project_and_ancestor_deletion_fences_block_open_commit_and_legacy_cleanup() {
    for ancestor in [false, true] {
        let dir = temp_project_dir("deletion-fence");
        let (store, _) = register_standard_project(&dir, "proj-fence", "删除围栏项目");
        drop(store);

        let fence_root = if ancestor {
            dir.parent().unwrap()
        } else {
            dir.path()
        };
        let marker = fence_root.join(".mixcat/state/project-deletion.lock");
        fs::create_dir_all(marker.parent().unwrap()).unwrap();
        fs::write(&marker, "confirmed-deletion-key").unwrap();

        assert!(matches!(
            ProjectStore::open(&dir),
            Err(StoreError::Invalid(ref msg)) if msg == "此目录或其上级目录已有确认的永久删除操作。"
        ));
        assert!(cleanup_legacy_if_needed(&dir).is_err());

        fs::remove_file(&marker).unwrap();
        let mut store = ProjectStore::open(&dir).unwrap();
        fs::write(&marker, "confirmed-deletion-key").unwrap();
        let mut candidate = store.candidate();
        candidate["project"]["name"] = json!("围栏期间禁止写入");
        assert!(matches!(
            store.commit(candidate),
            Err(StoreError::Invalid(ref msg)) if msg == "此目录或其上级目录已有确认的永久删除操作。"
        ));
        fs::remove_file(&marker).unwrap();
    }
}

#[test]
fn legacy_workflow_sqlite_is_cleaned_without_touching_repo_files_or_comfy_and_canvases() {
    let dir = temp_project_dir("legacy-cleanup");
    fs::write(dir.join("README.md"), "# User Doc\nkeep me").unwrap();
    fs::create_dir_all(dir.join("docs")).unwrap();
    fs::write(dir.join("docs/architecture.md"), "## Architecture\nsafe").unwrap();
    fs::create_dir_all(dir.join(".git")).unwrap();
    fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::create_dir_all(dir.join(".mixcat/canvases")).unwrap();
    fs::write(dir.join(".mixcat/canvases/board.excalidraw"), "{}").unwrap();
    fs::create_dir_all(dir.join(".mixcat/comfy")).unwrap();
    fs::write(dir.join(".mixcat/comfy/state.sqlite"), b"comfy-bytes").unwrap();
    write_legacy_v4_workflow_sqlite(&dir, "proj-comfy-1", "旧生图项目", Some("comfyui"));

    let seed = cleanup_legacy_if_needed(&dir)
        .unwrap()
        .expect("detected legacy state");
    assert_eq!(seed.id.as_deref(), Some("proj-comfy-1"));
    assert_eq!(seed.name, "旧生图项目");
    assert_eq!(seed.template.as_deref(), Some("comfyui"));

    assert!(!dir.join(".mixcat/state/workflow.sqlite").exists());
    assert!(!dir.join(".mixcat/state/workflow.sqlite-wal").exists());
    assert!(!dir.join(".mixcat/state/workflow.sqlite-shm").exists());
    assert!(!dir.join(".mixcat/state/writer.sqlite").exists());
    assert!(!dir.join(".mixcat/state/writer.sqlite-wal").exists());
    assert!(!dir.join(".mixcat/items").exists());
    assert!(!dir.join(".mixcat/attachments").exists());
    assert!(!dir.join(".mixcat/read-snapshots").exists());

    assert_eq!(
        fs::read_to_string(dir.join("README.md")).unwrap(),
        "# User Doc\nkeep me"
    );
    assert_eq!(
        fs::read_to_string(dir.join("docs/architecture.md")).unwrap(),
        "## Architecture\nsafe"
    );
    assert_eq!(
        fs::read_to_string(dir.join(".git/HEAD")).unwrap(),
        "ref: refs/heads/main\n"
    );
    assert_eq!(
        fs::read(dir.join(".mixcat/comfy/state.sqlite")).unwrap(),
        b"comfy-bytes"
    );
    assert!(dir.join(".mixcat/canvases/board.excalidraw").exists());
}

#[test]
fn legacy_comfy_state_sqlite_preserves_comfy_project_id_even_if_workflow_sqlite_is_corrupted() {
    let dir = temp_project_dir("legacy-comfy-corrupt");
    fs::create_dir_all(dir.join(".mixcat/state")).unwrap();
    fs::write(dir.join(".mixcat/state/workflow.sqlite"), b"corrupt-sqlite").unwrap();
    fs::create_dir_all(dir.join(".mixcat/comfy")).unwrap();
    let comfy_db = Connection::open(dir.join(".mixcat/comfy/state.sqlite")).unwrap();
    comfy_db
        .execute_batch(
            "CREATE TABLE metadata (id INTEGER PRIMARY KEY CHECK(id=1), project_id TEXT NOT NULL);
             INSERT INTO metadata(id, project_id) VALUES (1, 'proj-comfy-metadata-id');",
        )
        .unwrap();
    drop(comfy_db);

    let seed = cleanup_legacy_if_needed(&dir)
        .unwrap()
        .expect("detected legacy comfy state");
    assert_eq!(seed.id.as_deref(), Some("proj-comfy-metadata-id"));
    assert_eq!(seed.template.as_deref(), Some("comfyui"));
    assert_eq!(seed.name, "项目 空间");
    assert!(!dir.join(".mixcat/state/workflow.sqlite").exists());
    assert!(dir.join(".mixcat/comfy/state.sqlite").is_file());

    // Crash-idempotent retry: if cleanup succeeded before caller created project.sqlite,
    // a subsequent call still recovers project_id and template == "comfyui" from comfy/state.sqlite.
    let retry_seed = cleanup_legacy_if_needed(&dir)
        .unwrap()
        .expect("crash retry still recovers comfy seed before project.sqlite is written");
    assert_eq!(retry_seed.id.as_deref(), Some("proj-comfy-metadata-id"));
    assert_eq!(retry_seed.template.as_deref(), Some("comfyui"));
    assert_eq!(retry_seed.name, "项目 空间");
    assert!(!dir.join(".mixcat/read-snapshots").exists());

    // Once project.sqlite v1 is initialized, cleanup_legacy_if_needed returns Ok(None).
    let (comfy_store, created) = ProjectStore::register(&dir, || {
        Ok(initial_project_state(
            &dir,
            retry_seed.id.clone().unwrap(),
            retry_seed.name.clone(),
            "codex",
            true,
            "2026-12-31T00:00:00.000Z",
        ))
    })
    .unwrap();
    assert!(created);
    drop(comfy_store);
    assert!(cleanup_legacy_if_needed(&dir).unwrap().is_none());
}

#[test]
fn legacy_ordinary_project_strips_retired_template_and_skips_when_project_sqlite_exists() {
    let dir = temp_project_dir("legacy-ordinary");
    write_legacy_v4_workflow_sqlite(&dir, "proj-old-web", "旧网页模板项目", Some("web-product"));

    let seed = cleanup_legacy_if_needed(&dir)
        .unwrap()
        .expect("detected legacy ordinary project");
    assert_eq!(seed.name, "旧网页模板项目");
    assert_eq!(seed.id, None);
    assert_eq!(seed.template, None);
    assert!(!dir.join(".mixcat/state/workflow.sqlite").exists());

    // Subsequent call on cleaned directory without legacy markers returns Ok(None).
    assert!(cleanup_legacy_if_needed(&dir).unwrap().is_none());

    // Once project.sqlite v1 is initialized, cleanup_legacy_if_needed is a no-op.
    let (store, created) = register_standard_project(&dir, "proj-new-v1", &seed.name);
    assert!(created);
    drop(store);
    assert!(cleanup_legacy_if_needed(&dir).unwrap().is_none());
    assert!(dir.join(PROJECT_STATE_FILE).is_file());
}
