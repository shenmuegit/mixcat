use super::*;
use base64::Engine;

#[test]
fn comfy_artifacts_registration_snapshot_and_integrity_match_typescript() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification")
        .join(format!(
            "comfy-artifacts-{}",
            crate::registration::id().unwrap()
        ));
    crate::paths::check_root(&directory).unwrap();
    std::fs::create_dir_all(&directory).unwrap();
    let oracle = crate::test_oracle::run(
        "native/engine/tests/comfy-providers-oracle.ts",
        "artifacts",
        &directory,
    );
    let root = directory.join("rust");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(
        root.join("input.png"),
        base64::engine::general_purpose::STANDARD
            .decode(oracle["png"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    for step in oracle["artifactSteps"].as_array().unwrap() {
        let args = &step["args"];
        let actual = if step["call"] == "register" {
            register(
                &root,
                Path::new(args[0].as_str().unwrap()),
                args[1].as_bool().unwrap(),
            )
            .map(|mut value| {
                let mut result = serde_json::json!({});
                if args[1] == true {
                    result["bytes"] = serde_json::json!(base64::engine::general_purpose::STANDARD
                        .encode(
                            std::fs::read(root.join(value["relativePath"].as_str().unwrap()))
                                .unwrap()
                        ));
                }
                let id = value["id"].as_str().unwrap().to_owned();
                value["id"] = serde_json::json!("$ID");
                value["relativePath"] =
                    serde_json::json!(value["relativePath"].as_str().unwrap().replace(&id, "$ID"));
                result["value"] = value;
                result
            })
        } else {
            verified_path(&root, &args[0]).map(|path| {
                let actual_root = root
                    .canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .trim_start_matches(r"\\?\")
                    .to_owned();
                serde_json::json!({"value":path.to_string_lossy().replace(&actual_root,"$ROOT")})
            })
        };
        let actual = actual.unwrap_or_else(|error| serde_json::json!({"error":error}));
        assert_eq!(actual, step["expected"], "{step}");
    }
}
