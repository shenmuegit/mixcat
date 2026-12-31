//! Read-only CLI used by the Comfy configuration check.
use base64::{engine::general_purpose::STANDARD, Engine};
use mixcat_engine::{state::initial_project_state, store::ProjectStore};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

#[test]
fn provider_check_uses_the_native_format_without_decrypting_or_exposing_keys() {
    let mut random = [0; 16];
    getrandom::fill(&mut random).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap()
        .join(".runtime/verification")
        .join(format!(
            "provider-check-{:032x}",
            u128::from_ne_bytes(random)
        ));
    fs::create_dir_all(&root).unwrap();
    let root = fs::canonicalize(&root).unwrap();
    #[cfg(windows)]
    let root = std::path::PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    let (store, _) = ProjectStore::register(&root, || {
        Ok(initial_project_state(
            &root,
            "p".into(),
            "Comfy".into(),
            "codex",
            true,
            "2026-12-01T00:00:00Z",
        ))
    })
    .unwrap();
    drop(store);
    fs::create_dir_all(root.join(".mixcat/comfy")).unwrap();
    let entry = |id: &str, bytes: &[u8], models: Value| {
        json!({
            "profile":{"id":id,"name":"Fixture","protocol":"ark","revision":1,"credentialRevision":1,"baseUrl":"https://private.invalid/","models":models,"configured":true},
            "ciphertext":STANDARD.encode(bytes)
        })
    };
    let models = json!({"image":"model"});
    let data = json!({"version":1,"entries":[
        entry("old",b"v10-original",models.clone()),
        entry("current",b"Mixcat-provider-v1\0synthetic",models),
        entry("empty",b"Mixcat-provider-v1\0synthetic",json!({}))
    ]})
    .to_string();
    let file = root.join(".mixcat/comfy/providers.json");
    fs::write(&file, &data).unwrap();
    let check = |id: &str| {
        Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
            .arg("--check-comfy-provider")
            .arg(&root)
            .arg(id)
            .output()
            .unwrap()
    };
    for (id, expected, status) in [
        ("old", false, "needs_restore"),
        ("current", true, "configured_only"),
        ("empty", true, "missing_models"),
    ] {
        let out = check(id);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let result: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(result["configured"], expected);
        assert_eq!(result["status"], status);
        assert_eq!(result["liveValidated"], false);
        assert!(!result.to_string().contains("private.invalid"));
        assert!(result.get("ciphertext").is_none());
    }
    assert!(!check("unknown").status.success());
    assert!(!Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
        .arg("--check-comfy-provider")
        .arg(&root)
        .args(["current", "--accept-live"])
        .output()
        .unwrap()
        .status
        .success());
    assert_eq!(fs::read_to_string(file).unwrap(), data);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn provider_check_does_not_mutate_legacy_workflow_sqlite_or_create_project_sqlite() {
    let mut random = [0; 16];
    getrandom::fill(&mut random).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap()
        .join(".runtime/verification")
        .join(format!(
            "provider-check-legacy-{:032x}",
            u128::from_ne_bytes(random)
        ));
    fs::create_dir_all(root.join(".mixcat/state")).unwrap();
    fs::create_dir_all(root.join(".mixcat/items")).unwrap();
    fs::create_dir_all(root.join(".mixcat/comfy")).unwrap();
    let root = fs::canonicalize(&root).unwrap();
    #[cfg(windows)]
    let root = std::path::PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));

    let legacy_workflow_db = root.join(".mixcat/state/workflow.sqlite");
    let legacy_item_file = root.join(".mixcat/items/legacy-item.json");
    let providers_file = root.join(".mixcat/comfy/providers.json");
    let legacy_db_bytes = b"legacy-workflow-sqlite-fixture-bytes";
    fs::write(&legacy_workflow_db, legacy_db_bytes).unwrap();
    fs::write(&legacy_item_file, r#"{"id":"legacy-1"}"#).unwrap();
    fs::write(
        &providers_file,
        json!({
            "version": 1,
            "entries": [{
                "profile": {
                    "id": "current",
                    "name": "Fixture",
                    "protocol": "ark",
                    "revision": 1,
                    "credentialRevision": 1,
                    "baseUrl": "https://private.invalid/",
                    "models": {"image": "model"},
                    "configured": true
                },
                "ciphertext": STANDARD.encode(b"Mixcat-provider-v1\0synthetic")
            }]
        })
        .to_string(),
    )
    .unwrap();

    let out = Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
        .arg("--check-comfy-provider")
        .arg(&root)
        .arg("current")
        .output()
        .unwrap();
    assert!(
        !out.status.success(),
        "Read-only provider check must fail cleanly when project.sqlite is absent"
    );
    assert!(
        legacy_workflow_db.is_file(),
        "Read-only provider check must leave legacy workflow.sqlite untouched"
    );
    assert_eq!(fs::read(&legacy_workflow_db).unwrap(), legacy_db_bytes);
    assert!(
        legacy_item_file.is_file(),
        "Read-only provider check must leave legacy .mixcat/items untouched"
    );
    assert!(
        !root.join(".mixcat/state/project.sqlite").exists(),
        "Read-only provider check must not create project.sqlite"
    );

    fs::remove_dir_all(root).unwrap();
}
