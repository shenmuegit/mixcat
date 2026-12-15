use serde_json::Value;
use std::{path::Path, process::Command};

pub fn run(suite: &str, mode: &str, root: &Path) -> Value {
    let output =
        Command::new(std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .env("TSX_DISABLE_CACHE", "1")
            .env("NODE_DISABLE_COMPILE_CACHE", "1")
            .args(["native/engine/tests/load-record.mjs", suite, mode])
            .arg(root)
            .output()
            .unwrap();
    assert!(
        output.status.success(),
        "{suite} {mode}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("{suite} {mode} produced invalid JSON: {error}"))
}
