#[path = "../../desktop/src/maintenance/protocol.rs"]
mod protocol;
use serde_json::json;
use std::{fs, path::PathBuf};
fn fixture() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification/maintenance-cli")
        .join(format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
    fs::create_dir_all(root.join(".mixcat/state")).unwrap();
    fs::write(root.join(".mixcat/state/workflow.sqlite"), []).unwrap();
    protocol::canonical(&root).unwrap()
}
#[test]
fn cli_binds_only_the_registered_comfy_project_and_retains_exact_maintenance_targets() {
    let root = fixture();
    let parsed = protocol::parse_args(&[
        "--comfy-maintenance".into(),
        root.as_os_str().into(),
        "rollback".into(),
        "a".repeat(64).into(),
    ])
    .unwrap()
    .unwrap();
    assert!(!parsed.verification());
    assert_eq!(parsed.root(), root);
    match parsed {
        protocol::Request::Maintenance { input, .. } => assert_eq!(
            input,
            json!({"operation":"rollback","versionId":"a".repeat(64)})
        ),
        _ => panic!(),
    };
    assert!(protocol::project(&json!({"projects":[]}), &root).is_err());
    assert!(protocol::project(
        &json!({"projects":[{"id":"p","root":root,"template":"plain"}]}),
        &root
    )
    .is_err());
    assert_eq!(
        protocol::project(
            &json!({"projects":[{"id":"p","root":root,"template":"comfyui"}]}),
            &root
        )
        .unwrap()["id"],
        "p"
    );
}
#[test]
fn cli_rejects_truncated_or_ambiguous_operations_before_connecting() {
    let root = fixture();
    assert!(protocol::parse_args(&["normal".into()]).unwrap().is_none());
    assert!(protocol::parse_args(&["--comfy-maintenance".into()]).is_err());
    assert!(protocol::parse_args(&[
        "--comfy-maintenance".into(),
        root.as_os_str().into(),
        "activate".into(),
        "a".into()
    ])
    .is_err());
    let request = protocol::parse_args(&[
        "--verify-comfy-native-live".into(),
        root.as_os_str().into(),
        "--native-only".into(),
    ])
    .unwrap()
    .unwrap();
    match request {
        protocol::Request::Verify {
            native_only,
            early_exit,
            ..
        } => {
            assert!(native_only);
            assert!(!early_exit)
        }
        _ => panic!(),
    }
}
