//! Read-only CLI used by the Comfy configuration check.
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::Connection;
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
    fs::create_dir_all(root.join(".mixcat/state")).unwrap();
    fs::create_dir_all(root.join(".mixcat/comfy")).unwrap();
    let db = Connection::open(root.join(".mixcat/state/workflow.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE project_state (id INTEGER PRIMARY KEY,schema_version INTEGER,body TEXT)",
    )
    .unwrap();
    let state = json!({"project":{"root":root,"name":"Comfy","id":"p","template":"comfyui","status":"idle","mode":"codex","updatedAt":"2026-12-01T00:00:00Z"},
    "nodes":[],"tasks":[],"handoffs":[],"activities":[],"conversation":[],"messages":[],"humanReviews":[],"reviewPolicy":{"revision":0,"checkpoints":[]}});
    db.execute(
        "INSERT INTO project_state VALUES(1,4,?)",
        [state.to_string()],
    )
    .unwrap();
    drop(db);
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
