use mixcat_engine::feed_store::FeedStore;
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}
fn node(operation: &str, root: &Path, at: Option<&str>) -> Value {
    let mut command = Command::new("node");
    command
        .args([
            "--import",
            "tsx",
            "native/engine/tests/feed-store-fixture.ts",
            operation,
        ])
        .arg(root)
        .current_dir(repo())
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1");
    if let Some(at) = at {
        command.arg(at);
    }
    let result = command.output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}
fn fixture() -> PathBuf {
    let parent = repo().join(".runtime/feed-store-tests");
    fs::create_dir_all(&parent).unwrap();
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let root = parent.join(bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
    fs::create_dir(&root).unwrap();
    node("create", &root, None);
    root
}

fn normalize(mut value: Value) -> Value {
    let automatic = value["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|run| !run["scheduleRevision"].is_null())
        .map(|run| run["id"].as_str().unwrap().to_owned());
    fn scrub(value: &mut Value, automatic: Option<&str>) {
        match value {
            Value::String(text) => {
                if let Some(id) = automatic {
                    *text = text.replace(id, "scheduled-run");
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|item| scrub(item, automatic)),
            Value::Object(fields) => {
                for (key, item) in fields {
                    if key == "createdAt" {
                        *item = json!("created");
                    } else {
                        scrub(item, automatic);
                    }
                }
            }
            _ => {}
        }
    }
    value.as_object_mut().unwrap().remove("generation");
    scrub(&mut value, automatic.as_deref());
    value
}

#[test]
fn rust_admission_and_receipts_match_the_recorded_schedule() {
    let root = fixture();
    let expected = serde_json::from_str(include_str!("records/scheduled.json")).unwrap();
    let mut store = FeedStore::open(&root).unwrap();
    store.reconcile("2026-10-29T01:00:30Z").unwrap();
    drop(store);
    let mut reopened = node("snapshot", &root, None);
    let store = FeedStore::open(&root).unwrap();
    let list = mixcat_engine::feed_reads::command(
        store.db(),
        &json!({"type":"list_feed_runs","collectionId":reopened["collections"][0]["id"]}),
    )
    .unwrap();
    let mut runs = list["runs"]["items"].as_array().unwrap().clone();
    runs.reverse();
    reopened["runs"] = json!(runs);
    assert_eq!(normalize(reopened), normalize(expected));
}

#[test]
fn each_schedule_write_failure_rolls_back_the_run_receipts_history_and_cursor() {
    for stage in ["receipt", "cursor", "merge"] {
        let root = fixture();
        let mut store = FeedStore::open(&root).unwrap();
        if stage == "merge" {
            store.reconcile("2026-10-27T01:00:00Z").unwrap();
        }
        let before = node_snapshot(store.db());
        let revision = store.revision().unwrap();
        let trigger=match stage{
            "receipt"=>"CREATE TEMP TRIGGER fail_schedule BEFORE INSERT ON feed_receipts WHEN NEW.key LIKE 'schedule:%' BEGIN SELECT RAISE(ABORT,'schedule receipt failure'); END;",
            "cursor"=>"CREATE TEMP TRIGGER fail_schedule BEFORE UPDATE ON feed_collections BEGIN SELECT RAISE(ABORT,'schedule cursor failure'); END;",
            _=>"CREATE TEMP TRIGGER fail_schedule BEFORE UPDATE ON feed_runs BEGIN SELECT RAISE(ABORT,'schedule merge failure'); END;",
        };
        store.db().execute_batch(trigger).unwrap();
        assert!(store
            .reconcile("2026-10-29T01:00:30Z")
            .unwrap_err()
            .contains("schedule"));
        assert_eq!(node_snapshot(store.db()), before, "{stage}");
        assert_eq!(revision, store.revision().unwrap());
        store
            .db()
            .execute_batch("DROP TRIGGER fail_schedule")
            .unwrap();
        assert!(store.reconcile("2026-10-29T01:00:30Z").unwrap());
    }
}

fn node_snapshot(db: &rusqlite::Connection) -> Vec<Vec<String>> {
    [
        "SELECT body FROM feed_collections ORDER BY rowid",
        "SELECT body FROM feed_runs ORDER BY seq",
        "SELECT body FROM feed_history ORDER BY seq",
        "SELECT key||input||response FROM feed_receipts ORDER BY rowid",
    ]
    .into_iter()
    .map(|sql| {
        let mut query = db.prepare(sql).unwrap();
        query
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    })
    .collect()
}

#[test]
fn schema_and_writer_ownership_are_shared_with_the_existing_typescript_store() {
    let root = fixture();
    let mut holder = Command::new("node")
        .args([
            "--import",
            "tsx",
            "native/engine/tests/feed-store-fixture.ts",
            "hold",
        ])
        .arg(&root)
        .current_dir(repo())
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut text = String::new();
    BufReader::new(holder.stdout.take().unwrap())
        .read_line(&mut text)
        .unwrap();
    assert_eq!(text.trim(), "owned");
    assert!(FeedStore::open(&root).err().unwrap().contains("其他工作台"));
    drop(holder.stdin.take());
    assert!(holder.wait().unwrap().success());
    let store = FeedStore::open(&root).unwrap();
    let denied = Command::new("node")
        .args([
            "--import",
            "tsx",
            "native/engine/tests/feed-store-fixture.ts",
            "snapshot",
        ])
        .arg(&root)
        .current_dir(repo())
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .output()
        .unwrap();
    assert!(!denied.status.success());
    assert!(String::from_utf8_lossy(&denied.stderr).contains("其他工作台"));
    assert_eq!(store.generation().unwrap(), 0);
    assert_eq!(store.next_generation().unwrap(), 1);
    drop(store);
    assert_eq!(node("snapshot", &root, None)["generation"], 1);
}

#[test]
fn manual_paused_and_deleted_collections_do_not_admit_automatic_runs() {
    for variant in ["manual", "paused", "deleted"] {
        let root = fixture();
        let mut store = FeedStore::open(&root).unwrap();
        let mut collection: Value = serde_json::from_str(
            &store
                .db()
                .query_row("SELECT body FROM feed_collections", [], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap(),
        )
        .unwrap();
        match variant {
            "manual" => collection["schedule"] = json!({"frequency":"manual"}),
            "paused" => collection["schedule"]["enabled"] = json!(false),
            _ => collection["deletedAt"] = json!("2026-10-26T00:00:00Z"),
        };
        store
            .db()
            .execute(
                "UPDATE feed_collections SET body=?",
                [collection.to_string()],
            )
            .unwrap();
        let before = node_snapshot(store.db());
        assert!(!store.reconcile("2026-10-29T01:00:30Z").unwrap());
        assert_eq!(before, node_snapshot(store.db()));
    }
}

#[test]
fn new_and_historical_schemas_open_in_both_implementations_and_future_versions_are_rejected() {
    for version in [0, 1, 2, 3] {
        let root = fixture();
        let path = root.join(".runtime/client/feed/feed.sqlite");
        let db = rusqlite::Connection::open(&path).unwrap();
        if version < 3 {
            db.execute_batch("DROP TABLE feed_collection_cleanup")
                .unwrap();
        }
        if version < 2 {
            db.execute_batch("DROP TABLE feed_source_failures;DROP TABLE feed_history;DROP TABLE feed_runs;DROP TABLE feed_collections").unwrap();
        }
        if version == 0 {
            db.execute_batch("DROP TABLE feed_discoveries;DROP TABLE feed_entries;DROP TABLE feed_receipts;DROP TABLE feed_meta").unwrap();
        }
        db.execute_batch(&format!("PRAGMA user_version={version}"))
            .unwrap();
        drop(db);
        let store = FeedStore::open(&root).unwrap();
        assert_eq!(
            store
                .db()
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            3
        );
        drop(store);
        node("snapshot", &root, None);
    }
    let root = fixture();
    let db = rusqlite::Connection::open(root.join(".runtime/client/feed/feed.sqlite")).unwrap();
    db.execute_batch("PRAGMA user_version=4").unwrap();
    drop(db);
    assert!(FeedStore::open(&root).err().unwrap().contains("版本不受"));
}

#[test]
fn a_fence_created_during_a_native_callback_rolls_back_the_running_transaction() {
    let root = fixture();
    let store = FeedStore::open(&root).unwrap();
    let before = store.revision().unwrap();
    let fence = root.join(".mixcat/state/project-deletion.lock");
    fs::create_dir_all(fence.parent().unwrap()).unwrap();
    let saved = store.transaction(|tx| {
        tx.execute_batch("UPDATE feed_meta SET revision=revision+1")
            .unwrap();
        fs::write(&fence, "owned").unwrap();
        Ok(())
    });
    assert!(saved.is_err());
    assert_eq!(store.revision().unwrap(), before);
    assert!(store
        .transaction(|_| -> Result<(), String> { panic!("blocked writer was invoked") })
        .is_err());
}

#[test]
fn database_hard_links_and_deletion_fences_are_rejected_before_schedule_writes() {
    let root = fixture();
    let mut store = FeedStore::open(&root).unwrap();
    let before = node_snapshot(store.db());
    let link = root.join("linked.sqlite");
    fs::hard_link(root.join(".runtime/client/feed/feed.sqlite"), &link).unwrap();
    assert!(store.reconcile("2026-10-29T01:00:30Z").is_err());
    assert_eq!(node_snapshot(store.db()), before);
    fs::remove_file(link).unwrap();
    fs::create_dir_all(root.join(".mixcat/state")).unwrap();
    fs::write(root.join(".mixcat/state/project-deletion.lock"), "owned").unwrap();
    assert!(store
        .reconcile("2026-10-29T01:00:30Z")
        .unwrap_err()
        .contains("删除操作"));
    assert_eq!(node_snapshot(store.db()), before);
    drop(store);
    assert!(FeedStore::open(&root).err().unwrap().contains("删除操作"));
}

#[test]
fn resetting_a_saved_cursor_or_rewinding_the_clock_cannot_repeat_committed_receipts() {
    let root = fixture();
    let mut store = FeedStore::open(&root).unwrap();
    store.reconcile("2026-10-29T01:00:30Z").unwrap();
    store.db().execute("UPDATE feed_collections SET body=json_set(body,'$.nextDueAt','2026-10-27T01:00:00.000Z')",[]).unwrap();
    assert!(store.reconcile("2026-10-29T01:00:30Z").unwrap());
    assert!(!store.reconcile("2026-10-28T00:00:00Z").unwrap());
    assert_eq!(
        store
            .db()
            .query_row("SELECT count(*) FROM feed_runs", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        store
            .db()
            .query_row(
                "SELECT count(*) FROM feed_receipts WHERE key LIKE 'schedule:%'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        3
    );
}

#[test]
fn existing_plan_catches_up_without_a_desktop_and_reopening_does_not_repeat_occurrences() {
    let root = fixture();
    let mut store = FeedStore::open(&root).unwrap();
    assert!(store.reconcile("2026-10-29T01:00:30Z").unwrap());
    let revision = store.revision().unwrap();
    assert!(!store.reconcile("2026-10-29T01:00:30Z").unwrap());
    assert_eq!(revision, store.revision().unwrap());
    drop(store);
    let saved = node("snapshot", &root, None);
    let runs = saved["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[1]["trigger"], "catchup");
    assert_eq!(runs[1]["status"], "queued");
    assert_eq!(
        runs[1]["coverageWindow"],
        json!({"start":"2026-10-26T02:00:00.000Z","end":"2026-10-29T01:00:00.000Z"})
    );
    assert_eq!(
        saved["collections"][0]["nextDueAt"],
        "2026-10-30T01:00:00.000Z"
    );
    assert_eq!(
        saved["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["key"]
                .as_str()
                .is_some_and(|k| k.starts_with("schedule:")))
            .count(),
        3
    );
    let mut reopened = FeedStore::open(&root).unwrap();
    assert!(!reopened.reconcile("2026-10-28T00:00:00Z").unwrap());
    assert!(reopened.reconcile("2026-10-30T01:00:30Z").unwrap());
    drop(reopened);
    let next = node("snapshot", &root, None);
    assert_eq!(next["runs"].as_array().unwrap().len(), 2);
    assert_eq!(next["runs"][1]["id"], runs[1]["id"]);
    assert_eq!(
        next["runs"][1]["coverageWindow"]["end"],
        "2026-10-30T01:00:00.000Z"
    );
}
