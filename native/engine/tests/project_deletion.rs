#[allow(dead_code)]
mod support;

use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use support::Engine;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let project = plain(
            &Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .unwrap(),
        );
        checked(&project);
        let parent = project.join(".runtime/verification/project-deletion-tests");
        checked(&parent);
        fs::create_dir_all(&parent).unwrap();
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).unwrap();
        let root = parent.join(format!("case-{:032x}", u128::from_be_bytes(bytes)));
        assert!(root.is_absolute() && root.starts_with(&project));
        checked(&root);
        fs::create_dir(&root).unwrap();
        assert_eq!(plain(&root.canonicalize().unwrap()), root);
        fs::write(root.join(".test-owner"), "mixcat project-deletion fixture").unwrap();
        Self(root)
    }
    fn directory(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        assert!(path.starts_with(&self.0));
        checked(&path);
        fs::create_dir(&path).unwrap();
        path
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let project = plain(
            &Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .unwrap(),
        );
        assert!(self
            .0
            .starts_with(project.join(".runtime/verification/project-deletion-tests")));
        checked(&self.0);
        assert_eq!(plain(&self.0.canonicalize().unwrap()), self.0);
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn plain(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"))
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}
fn checked(path: &Path) {
    assert!(path.is_absolute());
    assert!(!path
        .to_string_lossy()
        .to_ascii_lowercase()
        .starts_with("c:"));
    for ancestor in path.ancestors() {
        if let Ok(metadata) = fs::symlink_metadata(ancestor) {
            assert!(
                !metadata.is_symlink(),
                "fixture ancestor is a link: {}",
                ancestor.display()
            );
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                assert_eq!(
                    metadata.file_attributes() & 0x400,
                    0,
                    "fixture ancestor is a reparse point"
                );
            }
        }
    }
}
fn send(engine: &Engine, id: &str, command: Value) -> Value {
    engine.request(json!({"id":id,"envelope":{"id":id,"command":command}}))
}
fn ok(engine: &Engine, id: &str, command: Value) -> Value {
    let mut response = send(engine, id, command);
    assert!(response["error"].is_null(), "{id}: {}", response["error"]);
    response["result"].take()
}
fn legacy_deletion(fixture: &Fixture, mode: &str, project_id: &str) -> Value {
    let result = Command::new("node")
        .args(["--import", "tsx", "native/engine/tests/deletion-fixture.ts"])
        .arg(&fixture.0)
        .arg(mode)
        .arg(project_id)
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "legacy deletion fixture: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

#[test]
fn deleting_a_project_requires_its_confirmed_directory_and_removes_only_that_project() {
    // A dispatcher bypass of the confirmation gate would erase the selected project.
    let fixture = Fixture::new();
    let workbench = fixture.directory("workbench");
    let root = fixture.directory("project");
    let sibling = fixture.directory("independent");
    fs::write(root.join("precious.txt"), "confirmed project file").unwrap();
    fs::write(sibling.join("unrelated.txt"), "independent file").unwrap();
    let engine = Engine::start(&workbench);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","root":root,"name":"Selected project"}),
    );
    let id = created["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();
    let confirmed_root = created["snapshot"]["selected"]["project"]["root"].clone();
    for (key, confirmed) in [("missing", Value::Null), ("wrong", json!(sibling))] {
        let response = send(
            &engine,
            key,
            json!({"type":"delete_project","projectId":id,"confirmedRoot":confirmed}),
        );
        assert!(
            !response["error"].is_null(),
            "confirmation must be required"
        );
        assert_eq!(
            fs::read_to_string(root.join("precious.txt")).unwrap(),
            "confirmed project file"
        );
    }
    if json!(root) != confirmed_root {
        let alternative = send(
            &engine,
            "alternate-spelling",
            json!({"type":"delete_project","projectId":id,"confirmedRoot":root}),
        );
        assert!(
            !alternative["error"].is_null(),
            "the exact displayed directory is required"
        );
        assert_eq!(
            fs::read_to_string(root.join("precious.txt")).unwrap(),
            "confirmed project file"
        );
    }
    let removed = ok(
        &engine,
        "delete",
        json!({"type":"delete_project","projectId":id,"confirmedRoot":confirmed_root}),
    );
    assert_eq!(removed["snapshot"]["projects"], json!([]));
    assert_eq!(removed["snapshot"]["selected"], Value::Null);
    assert!(!root.exists());
    assert_eq!(
        fs::read_to_string(sibling.join("unrelated.txt")).unwrap(),
        "independent file"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(
            &fs::read(workbench.join(".runtime/client/projects.json")).unwrap()
        )
        .unwrap(),
        json!([])
    );
}

fn restart_legacy_deletion(committed: bool) {
    let fixture = Fixture::new();
    let workbench = fixture.directory("workbench");
    let root = fixture.directory("project");
    fs::write(root.join("precious.txt"), "original project content").unwrap();
    let engine = Engine::start(&workbench);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","root":root,"name":"Selected project"}),
    );
    let id = created["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();
    drop(engine);
    let record = legacy_deletion(&fixture, "stage", id);
    let staged = fixture.0.join(format!(
        ".mixcat-deleting-{}",
        record["key"].as_str().unwrap()
    ));
    assert!(staged.exists() && !root.exists());
    if committed {
        fs::write(workbench.join(".runtime/client/projects.json"), "[]").unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("replacement.txt"), "new independent root").unwrap();
    }
    let reopened = Engine::start(&workbench);
    let snapshot = ok(&reopened, "snapshot", json!({"type":"snapshot"}))["snapshot"].clone();
    assert!(!staged.exists());
    if committed {
        assert_eq!(snapshot["projects"], json!([]));
        assert_eq!(
            fs::read_to_string(root.join("replacement.txt")).unwrap(),
            "new independent root"
        );
        assert!(!root.join("precious.txt").exists());
    } else {
        assert_eq!(snapshot["projects"][0]["id"], id);
        assert_eq!(
            fs::read_to_string(root.join("precious.txt")).unwrap(),
            "original project content"
        );
        assert!(!root.join(".mixcat/state/project-deletion.lock").exists());
    }
    assert_eq!(
        fs::read_dir(workbench.join(".runtime/client/project-deletions"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn startup_rolls_back_an_uncommitted_legacy_deletion() {
    restart_legacy_deletion(false);
}

#[test]
fn startup_completes_a_committed_legacy_deletion_and_preserves_a_recreated_root() {
    restart_legacy_deletion(true);
}

#[test]
fn startup_finishes_a_legacy_deferred_deletion_after_its_directory_is_available() {
    // A different SQLite hash representation would prevent valid old pending deletions from completing.
    let fixture = Fixture::new();
    let workbench = fixture.directory("workbench");
    let root = fixture.directory("project");
    let engine = Engine::start(&workbench);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","root":root,"name":"Selected project"}),
    );
    let id = created["snapshot"]["selected"]["project"]["id"]
        .as_str()
        .unwrap();
    drop(engine);
    legacy_deletion(&fixture, "defer", id);
    fs::write(workbench.join(".runtime/client/projects.json"), "[]").unwrap();
    let reopened = Engine::start(&workbench);
    let snapshot = ok(&reopened, "snapshot", json!({"type":"snapshot"}))["snapshot"].clone();
    assert_eq!(snapshot["projects"], json!([]));
    assert!(!root.exists());
    assert_eq!(
        fs::read_dir(workbench.join(".runtime/client/project-deletions"))
            .unwrap()
            .count(),
        0
    );
}

#[cfg(windows)]
fn failed_catalog_replacement(directory_busy: bool) {
    // Removing in-memory ownership before rollback succeeds would make an IO failure lose the project.
    use std::os::windows::fs::OpenOptionsExt;
    let fixture = Fixture::new();
    let workbench = fixture.directory("workbench");
    let root = fixture.directory("project");
    fs::write(root.join("precious.txt"), "retain this content").unwrap();
    let engine = Engine::start(&workbench);
    let created = ok(
        &engine,
        "create",
        json!({"type":"create_project","root":root,"name":"Selected project"}),
    );
    let project = &created["snapshot"]["selected"]["project"];
    let catalog = workbench.join(".runtime/client/projects.json");
    let original = fs::read(&catalog).unwrap();
    let blocked_catalog = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&catalog)
        .unwrap();
    let blocked_directory = directory_busy.then(|| {
        fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .custom_flags(0x02000000)
            .open(&root)
            .unwrap()
    });
    let response = send(
        &engine,
        "delete-while-catalog-locked",
        json!({"type":"delete_project","projectId":project["id"],"confirmedRoot":project["root"]}),
    );
    assert!(
        !response["error"].is_null(),
        "locked catalog must fail the transaction"
    );
    drop(blocked_catalog);
    drop(blocked_directory);
    assert_eq!(fs::read(&catalog).unwrap(), original);
    assert_eq!(
        fs::read_to_string(root.join("precious.txt")).unwrap(),
        "retain this content"
    );
    assert!(!root.join(".mixcat/state/project-deletion.lock").exists());
    let renamed = ok(
        &engine,
        "rename-after-rollback",
        json!({"type":"rename_project","projectId":project["id"],"name":"Recovered project"}),
    );
    assert_eq!(
        renamed["snapshot"]["selected"]["project"]["name"],
        "Recovered project"
    );
    assert_eq!(
        fs::read_dir(workbench.join(".runtime/client/project-deletions"))
            .unwrap()
            .count(),
        0
    );
}

#[cfg(windows)]
#[test]
fn a_failed_catalog_replacement_restores_the_project_and_allows_future_edits() {
    failed_catalog_replacement(false);
}

#[cfg(windows)]
#[test]
fn a_busy_project_directory_and_failed_catalog_replacement_roll_back_the_deferred_record() {
    failed_catalog_replacement(true);
}

#[test]
fn deferred_legacy_deletion_protects_later_saved_work_and_a_replacement_directory_on_restart() {
    // Startup must keep the pending operation visible instead of adopting changed data.
    for replacement in [false, true] {
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let root = fixture.directory("project");
        fs::write(root.join("confirmed.txt"), "original project data").unwrap();
        let engine = Engine::start(&workbench);
        let created = ok(
            &engine,
            "create",
            json!({"type":"create_project","root":root,"name":"Selected project"}),
        );
        let id = created["snapshot"]["selected"]["project"]["id"]
            .as_str()
            .unwrap();
        drop(engine);
        let record = legacy_deletion(&fixture, "defer", id);
        fs::write(workbench.join(".runtime/client/projects.json"), "[]").unwrap();
        if replacement {
            fs::rename(&root, fixture.0.join("confirmed-original")).unwrap();
            fs::create_dir(&root).unwrap();
            fs::write(root.join("replacement.txt"), "new independent data").unwrap();
        } else {
            let db =
                rusqlite::Connection::open(root.join(".mixcat/state/workflow.sqlite")).unwrap();
            db.execute_batch("UPDATE project_state SET body = json_set(body, '$.project.name', 'Saved by an older client') WHERE id = 1;").unwrap();
        }
        let reopened = Engine::start(&workbench);
        let snapshot = ok(&reopened, "snapshot", json!({"type":"snapshot"}))["snapshot"].clone();
        assert_eq!(snapshot["projects"][0]["id"], id);
        let reason = snapshot["projects"][0]["unavailable"].as_str().unwrap();
        assert!(reason.contains("变化"), "{reason}");
        let retry = send(
            &reopened,
            "retry-delete",
            json!({"type":"delete_project","projectId":id,"confirmedRoot":record["project"]["root"]}),
        );
        assert!(
            retry["error"]
                .as_str()
                .is_some_and(|error| error.contains("变化")),
            "{retry}"
        );
        if replacement {
            assert_eq!(
                fs::read_to_string(root.join("replacement.txt")).unwrap(),
                "new independent data"
            );
            assert_eq!(
                fs::read_to_string(fixture.0.join("confirmed-original/confirmed.txt")).unwrap(),
                "original project data"
            );
        } else {
            assert_eq!(
                fs::read_to_string(root.join("confirmed.txt")).unwrap(),
                "original project data"
            );
        }
        assert!(workbench
            .join(".runtime/client/project-deletions")
            .join(format!("{}.json", record["key"].as_str().unwrap()))
            .exists());
    }
}
