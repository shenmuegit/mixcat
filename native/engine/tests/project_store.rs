use mixcat_engine::store::{ProjectStore, StoreError};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}
fn node() -> Command {
    let mut command = Command::new("node");
    command
        .args(["--import", "tsx"])
        .current_dir(repo())
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1");
    command
}
fn fixture() -> PathBuf {
    fixture_variant("current")
}
fn fixture_variant(variant: &str) -> PathBuf {
    let base = repo().join(".runtime/project-store-tests");
    fs::create_dir_all(&base).unwrap();
    let folder = loop {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).unwrap();
        let folder = base.join(
            bytes
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
        );
        match fs::create_dir(&folder) {
            Ok(()) => break folder,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => panic!("{error}"),
        }
    };
    let status = node()
        .arg("native/engine/tests/generate-project.ts")
        .arg(&folder)
        .arg(variant)
        .status()
        .unwrap();
    assert!(status.success());
    folder.join("项目 空间")
}
fn legacy(root: &Path, operation: &str, value: Option<&str>) -> std::process::Output {
    let mut command = node();
    command
        .arg("native/engine/tests/store-interop.ts")
        .arg(operation)
        .arg(root);
    if let Some(value) = value {
        command.arg(value);
    }
    command.output().unwrap()
}
fn old_read(root: &Path) -> Value {
    let result = legacy(root, "read", None);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}
struct LegacyOwner {
    child: Child,
}
impl LegacyOwner {
    fn start(root: &Path) -> Self {
        let mut child = node()
            .args(["native/engine/tests/store-interop.ts", "hold"])
            .arg(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let owner = Self { child };
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            let result = BufReader::new(stdout).read_line(&mut line).map(|_| line);
            let _ = tx.send(result);
        });
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap(),
            "owned\n"
        );
        owner
    }
}
impl Drop for LegacyOwner {
    fn drop(&mut self) {
        self.child.stdin.take();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while self.child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() > deadline {
                let _ = self.child.kill();
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _ = self.child.wait();
    }
}

#[test]
fn sqlite_write_ownership_is_interoperable_with_the_existing_typescript_store() {
    let root = fixture();
    let owner = LegacyOwner::start(&root);
    assert!(matches!(ProjectStore::open(&root), Err(StoreError::Busy)));
    drop(owner);
    let writer = ProjectStore::open(&root).expect("Rust acquires released TS ownership");
    let result = legacy(&root, "claim", None);
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("项目已由其他 Mixcat 工作台打开"));
    drop(writer);
    assert!(legacy(&root, "claim", None).status.success());
}

#[test]
fn a_persisted_commit_updates_trusted_state_and_the_existing_reader_reopens_it() {
    let root = fixture();
    let mut store = ProjectStore::open(&root).unwrap();
    let old = store.current().clone();
    let mut candidate = store.candidate();
    candidate["project"]["name"] = json!("Rust 提交后的项目");
    assert_eq!(
        store.current(),
        &old,
        "draft construction does not publish state"
    );
    store.commit(candidate).unwrap();
    assert_eq!(store.current()["project"]["name"], "Rust 提交后的项目");
    let saved = old_read(&root);
    assert_eq!(saved["project"]["name"], "Rust 提交后的项目");
    assert_eq!(saved["tasks"][0]["id"], "task-existing");
    assert_eq!(saved["conversation"][0]["text"], "原始会话正文");
    drop(store);
    let reopened = legacy(&root, "claim-read", None);
    assert!(
        reopened.status.success(),
        "{}",
        String::from_utf8_lossy(&reopened.stderr)
    );
    let reopened: Value = serde_json::from_slice(&reopened.stdout).unwrap();
    assert_eq!(reopened["project"]["id"], "project-fixture");
    assert_eq!(reopened["project"]["name"], "Rust 提交后的项目");
    assert_eq!(reopened["tasks"][0]["id"], "task-existing");
    assert_eq!(reopened["conversation"][0]["text"], "原始会话正文");
    assert_eq!(
        ProjectStore::open(&root).unwrap().current()["project"]["name"],
        "Rust 提交后的项目"
    );
}

#[test]
fn rejected_sqlite_transaction_retains_both_visible_and_trusted_state() {
    let root = fixture();
    let mut store = ProjectStore::open(&root).unwrap();
    let before = store.current().clone();
    let database = rusqlite::Connection::open(root.join(".mixcat/state/workflow.sqlite")).unwrap();
    database.execute_batch("CREATE TRIGGER fixture_reject_save BEFORE UPDATE ON project_state BEGIN SELECT RAISE(ABORT,'fixture rejected write'); END;").unwrap();
    let mut candidate = store.candidate();
    candidate["project"]["name"] = json!("应回滚的候选");
    assert!(store.commit(candidate).is_err());
    assert_eq!(store.current(), &before);
    assert_eq!(
        old_read(&root)["project"]["name"],
        before["project"]["name"]
    );
    database
        .execute_batch("DROP TRIGGER fixture_reject_save")
        .unwrap();
    let mut retried = store.candidate();
    retried["project"]["name"] = json!("修复存储后提交");
    store.commit(retried).unwrap();
    assert_eq!(old_read(&root)["project"]["name"], "修复存储后提交");
}

#[test]
fn stale_body_fails_without_overwriting_the_newer_persisted_state() {
    let root = fixture();
    let mut store = ProjectStore::open(&root).unwrap();
    let trusted = store.current().clone();
    let external = legacy(&root, "save", Some("已保存的新状态"));
    assert!(external.status.success());
    let mut candidate = store.candidate();
    candidate["project"]["name"] = json!("旧候选");
    assert!(matches!(store.commit(candidate), Err(StoreError::Stale)));
    assert_eq!(store.current(), &trusted);
    assert_eq!(old_read(&root)["project"]["name"], "已保存的新状态");
}

#[test]
fn a_failed_commit_keeps_the_existing_sqlite_writer_lock_and_later_publication_visible() {
    let root = fixture();
    let mut store = ProjectStore::open(&root).unwrap();
    let blocker = rusqlite::Connection::open(root.join(".mixcat/state/workflow.sqlite")).unwrap();
    blocker.execute_batch("BEGIN IMMEDIATE").unwrap();
    let before = store.current().clone();
    let mut candidate = store.candidate();
    candidate["project"]["name"] = json!("锁释放后的提交");
    assert!(
        matches!(store.commit(candidate.clone()),Err(StoreError::Database(error)) if error.sqlite_error_code()==Some(rusqlite::ErrorCode::DatabaseBusy))
    );
    assert_eq!(store.current(), &before);
    let blocked = legacy(&root, "save", Some("仍应被阻止的写入"));
    assert!(
        !blocked.status.success(),
        "commit validation must leave the held SQLite write lock in force"
    );
    blocker.execute_batch("ROLLBACK").unwrap();
    store.commit(candidate).unwrap();
    let visible = old_read(&root);
    assert_eq!(visible["project"], store.current()["project"]);
    assert_eq!(visible["project"]["name"], "锁释放后的提交");
}

#[test]
fn older_project_versions_upgrade_with_the_existing_state_and_history_intact() {
    for schema in [1, 2, 3] {
        let root = fixture_variant(&format!("legacy-{schema}"));
        let store = ProjectStore::open(&root).unwrap();
        assert_eq!(store.current()["project"]["id"], "project-fixture");
        assert_eq!(store.current()["tasks"][0]["id"], "task-existing");
        assert_eq!(
            store.current()["conversation"][0]["text"],
            "existing-image.png"
        );
        let persisted = old_read(&root);
        assert_eq!(persisted["conversation"], store.current()["conversation"]);
        assert_eq!(
            persisted["reviewPolicy"],
            json!({"revision":0,"checkpoints":[]})
        );
    }
}

#[test]
fn an_invalid_candidate_leaves_the_trusted_and_persisted_state_unchanged() {
    let root = fixture();
    let mut store = ProjectStore::open(&root).unwrap();
    let before = store.current().clone();
    let mut candidate = store.candidate();
    candidate["reviewPolicy"] = json!(null);
    assert!(matches!(
        store.commit(candidate),
        Err(StoreError::Invalid(_))
    ));
    assert_eq!(store.current(), &before);
    assert_eq!(old_read(&root)["project"], before["project"]);
}

#[test]
fn project_and_ancestor_deletion_fences_block_open_and_commit() {
    for ancestor in [false, true] {
        let root = fixture();
        let directory = if ancestor {
            root.parent().unwrap()
        } else {
            root.as_path()
        };
        let marker = directory.join(".mixcat/state/project-deletion.lock");
        fs::create_dir_all(marker.parent().unwrap()).unwrap();
        fs::write(&marker, "fixture-deletion").unwrap();
        assert!(
            matches!(ProjectStore::open(&root),Err(StoreError::Invalid(error)) if error=="此目录或其上级目录已有确认的永久删除操作。")
        );
        let blocked = legacy(&root, "claim", None);
        assert!(!blocked.status.success());
        assert!(String::from_utf8_lossy(&blocked.stderr)
            .contains("此目录或其上级目录已有确认的永久删除操作。"));
        fs::remove_file(&marker).unwrap();
        let mut store = ProjectStore::open(&root).unwrap();
        let before = store.current().clone();
        fs::write(&marker, "fixture-deletion").unwrap();
        let mut candidate = store.candidate();
        candidate["project"]["name"] = json!("删除期间的候选");
        assert!(
            matches!(store.commit(candidate),Err(StoreError::Invalid(error)) if error=="此目录或其上级目录已有确认的永久删除操作。")
        );
        assert_eq!(store.current(), &before);
        fs::remove_file(&marker).unwrap();
        assert_eq!(old_read(&root)["project"], before["project"]);
    }
}
