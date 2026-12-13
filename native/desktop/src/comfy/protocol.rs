use serde_json::{json, Value};
use std::collections::HashSet;
pub const UNTRUSTED: &str = "Comfy 请求来源不受信任。";
pub use mixcat_connection::is_workflow_key;
fn workflow_path(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|path| path.starts_with("workflows/") && path.encode_utf16().count() <= 1024)
}
pub fn saved_paths(storage: &Value) -> Option<Value> {
    let entries = ["session", "local"]
        .iter()
        .flat_map(|key| {
            storage[*key]
                .as_object()
                .into_iter()
                .flat_map(|fields| fields.iter())
        })
        .collect::<Vec<_>>();
    for (key, body) in &entries {
        if !(key.starts_with("Comfy.Workflow.OpenPaths:")
            || key.starts_with("Comfy.Workflow.LastOpenPaths:")
            || *key == "Comfy.OpenWorkflowsPaths"
            || key.starts_with("Comfy.OpenWorkflowsPaths:"))
        {
            continue;
        }
        let Ok(pointer) = serde_json::from_str::<Value>(body.as_str().unwrap_or_default()) else {
            continue;
        };
        let Some(paths) = pointer.as_array().or_else(|| pointer["paths"].as_array()) else {
            continue;
        };
        let index = pointer.get("activeIndex").and_then(|index| {
            if let Some(number) = index.as_f64() {
                if number >= 0.0 && number.fract() == 0.0 && number < paths.len() as f64 {
                    return Some(number as usize);
                }
            }
            if let Some(text) = index.as_str() {
                return text
                    .parse::<usize>()
                    .ok()
                    .filter(|index| index.to_string() == text);
            }
            None
        });
        let active = index
            .and_then(|index| paths.get(index))
            .and_then(workflow_path);
        let mut seen = HashSet::new();
        let names = paths
            .iter()
            .filter_map(workflow_path)
            .filter(|path| seen.insert((*path).to_string()))
            .take(1000)
            .collect::<Vec<_>>();
        if !names.is_empty() {
            return Some(json!({"paths":names,"activePath":active.unwrap_or(names[0])}));
        }
    }
    for (key, body) in entries {
        if !key.starts_with("Comfy.Workflow.ActivePath:")
            && !key.starts_with("Comfy.Workflow.LastActivePath:")
        {
            continue;
        }
        if let Ok(pointer) = serde_json::from_str::<Value>(body.as_str().unwrap_or_default()) {
            if let Some(path) = workflow_path(&pointer["path"]) {
                return Some(json!({"paths":[path],"activePath":path}));
            }
        }
    }
    None
}
pub fn canonical_origin(origin: &str) -> Result<String, String> {
    let url = url::Url::parse(origin).map_err(|_| UNTRUSTED)?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none_or(|port| port == 0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(UNTRUSTED.into());
    }
    Ok(url.origin().ascii_serialization())
}
pub fn child_label(label: &str) -> bool {
    label.starts_with("comfy-")
        && label.len() > 6
        && label.len() <= 128
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}
pub fn remote_capability(label: &str, origin: &str) -> Result<Value, String> {
    if !child_label(label) {
        return Err(UNTRUSTED.into());
    }
    let origin = canonical_origin(origin)?;
    Ok(
        json!({"identifier":format!("{label}-bridge"),"description":"Comfy native page bridge","local":false,"windows":[],"webviews":[label],"remote":{"urls":[format!("{origin}/*")]},"permissions":["allow-comfy-guest"]}),
    )
}
pub fn trusted_guest(
    label: &str,
    url: &str,
    expected_label: &str,
    origin: &str,
    nonce: &str,
    expected_nonce: &str,
) -> Result<(), String> {
    let expected = canonical_origin(origin)?;
    let actual = url::Url::parse(url).map_err(|_| UNTRUSTED)?;
    let equal = !expected_nonce.is_empty()
        && nonce.len() == expected_nonce.len()
        && nonce
            .bytes()
            .zip(expected_nonce.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0;
    if !child_label(label)
        || label != expected_label
        || actual.origin().ascii_serialization() != expected
        || !actual.username().is_empty()
        || actual.password().is_some()
        || !equal
    {
        return Err(UNTRUSTED.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{path::Path, process::Command};
    #[test]
    fn legacy_cache_keys_and_saved_workflow_paths_match_the_original_public_helpers() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output =
            Command::new(std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
                .current_dir(root)
                .args([
                    "--import",
                    "tsx",
                    "native/desktop/src/comfy/tests/storage-oracle.ts",
                ])
                .env("TSX_DISABLE_CACHE", "1")
                .env("NODE_DISABLE_COMPILE_CACHE", "1")
                .output()
                .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let samples: Value = serde_json::from_slice(&output.stdout).unwrap();
        for sample in samples["keys"].as_array().unwrap() {
            assert_eq!(
                is_workflow_key(sample["key"].as_str().unwrap()),
                sample["reply"].as_bool().unwrap()
            );
        }
        for sample in samples["storage"].as_array().unwrap() {
            assert_eq!(
                json!(saved_paths(&sample["input"])),
                sample["reply"],
                "{sample}"
            );
        }
    }
    #[test]
    fn only_the_registered_child_origin_and_private_page_nonce_receive_the_guest_capability() {
        let label = "comfy-registered";
        let origin = "http://127.0.0.1:8188";
        trusted_guest(label, origin, label, origin, "nonce", "nonce").unwrap();
        for (label, url, nonce) in [
            ("main", origin, "nonce"),
            ("panel-other", origin, "nonce"),
            (label, "http://127.0.0.1:8189", "nonce"),
            (label, "https://tauri.localhost", "nonce"),
            (label, origin, "stale"),
        ] {
            assert!(trusted_guest(label, url, "comfy-registered", origin, nonce, "nonce").is_err());
        }
        assert_eq!(
            remote_capability("comfy-registered", origin).unwrap(),
            json!({"identifier":"comfy-registered-bridge","description":"Comfy native page bridge","local":false,"windows":[],"webviews":["comfy-registered"],"remote":{"urls":["http://127.0.0.1:8188/*"]},"permissions":["allow-comfy-guest"]})
        );
        for (label, origin) in [
            ("main", origin),
            ("comfy-*", origin),
            ("comfy-registered", "https://example.com"),
            ("comfy-registered", "http://127.0.0.1:8188/other"),
        ] {
            assert!(remote_capability(label, origin).is_err());
        }
    }
}
