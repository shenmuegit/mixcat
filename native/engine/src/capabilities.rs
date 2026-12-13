use crate::native_session::NativeSession;
use mixcat_engine::codex::CodexError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub fn trust_hooks(session: &NativeSession, root: &Path, command: &Value) -> Result<Value, String> {
    session.ensure_account()?;
    trust_hooks_with(
        root,
        command,
        |method, params| session.rpc(method, params),
        || crate::session_queries::catalog(session, root),
    )
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn path_text(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.replace('/', "\\").to_lowercase()
    } else {
        text.into_owned()
    }
}

fn project_path(root: &Path, value: &Value) -> Result<PathBuf, String> {
    crate::paths::check_root(root)?;
    let path = PathBuf::from(
        value
            .as_str()
            .filter(|path| !path.contains('\0'))
            .ok_or("Hook 来源路径无效。")?,
    );
    crate::paths::check_root(&path)?;
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
        || !path_text(&path).starts_with(&format!(
            "{}{}",
            path_text(root).trim_end_matches(std::path::MAIN_SEPARATOR),
            std::path::MAIN_SEPARATOR
        ))
    {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    Ok(path)
}

fn trust_hooks_with(
    root: &Path,
    command: &Value,
    mut rpc: impl FnMut(&str, Value) -> Result<Value, CodexError>,
    mut catalog: impl FnMut() -> Result<Value, String>,
) -> Result<Value, String> {
    crate::paths::check_root(root)?;
    let reviewed = command["hooks"]
        .as_array()
        .filter(|hooks| !hooks.is_empty() && hooks.len() <= 100)
        .ok_or("请先审核并选择要信任的 hooks。")?;
    if reviewed.iter().any(|hook| {
        ["key", "currentHash"].iter().any(|key| {
            !hook[*key]
                .as_str()
                .is_some_and(|text| !text.is_empty() && !text.contains('\0'))
        })
    }) {
        return Err("请先审核并选择要信任的 hooks。".into());
    }
    let available = rpc("hooks/list", json!({"cwds":[root]})).map_err(|error| error.message)?;
    let groups = available["data"]
        .as_array()
        .ok_or("原生 hooks 目录响应无效。")?;
    let mut hooks = Vec::new();
    for group in groups {
        hooks.extend(group["hooks"].as_array().ok_or("原生 hooks 条目无效。")?);
    }
    let mut trusted = serde_json::Map::new();
    for selection in reviewed {
        let hook = hooks
            .iter()
            .find(|hook| hook["key"] == selection["key"])
            .ok_or("Hook 内容已变化，请重新查看来源和命令后确认。")?;
        if hook["currentHash"] != selection["currentHash"] {
            return Err("Hook 内容已变化，请重新查看来源和命令后确认。".into());
        }
        if !hook["command"]
            .as_str()
            .is_some_and(|command| !command.trim().is_empty())
        {
            return Err("原生宿主尚未提供可审核的 Hook 命令。".into());
        }
        project_path(root, &hook["sourcePath"])?;
        trusted.insert(
            selection["key"].as_str().unwrap().to_owned(),
            json!({"trusted_hash":selection["currentHash"]}),
        );
    }
    // This is only reachable with explicit user selections whose current native
    // content hash and reviewable command have just been checked.
    let result=rpc("config/batchWrite",json!({"edits":[{"keyPath":"hooks.state","value":trusted,"mergeStrategy":"upsert"}],"filePath":null,"expectedVersion":null,"reloadUserConfig":true})).map_err(|error|error.message)?;
    let expected = root.join(".mixcat").join("codex").join("config.toml");
    if !result["filePath"]
        .as_str()
        .is_some_and(|path| path_text(Path::new(path)) == path_text(&expected))
    {
        return Err("原生 hooks 配置写入位置不符，请核对原生宿主状态。".into());
    }
    project_path(root, &result["filePath"])?;
    let observed = catalog()?;
    if reviewed.iter().any(|selection| {
        !list(&observed, "hooks").iter().any(|hook| {
            hook["key"] == selection["key"]
                && hook["currentHash"] == selection["currentHash"]
                && matches!(hook["trustStatus"].as_str(), Some("trusted" | "managed"))
        })
    }) {
        return Err("原生信任尚未生效或 Hook 内容再次变化，请重新审核。".into());
    }
    Ok(json!({"catalog":observed}))
}

pub fn inputs(session: &NativeSession, root: &Path, node: &Value) -> Result<Vec<Value>, String> {
    session.ensure_account()?;
    inputs_with(root, node, |method, params| session.rpc(method, params))
}

pub(crate) fn selections<'a>(
    node: &'a Value,
    field: &str,
    key: &str,
) -> Result<&'a [Value], String> {
    if node[field].is_null() {
        return Ok(&[]);
    }
    let selections = node[field].as_array().ok_or("节点能力选择不正确。")?;
    if selections.iter().any(|selection| {
        ["name", key].iter().any(|field| {
            !selection[*field]
                .as_str()
                .is_some_and(|value| !value.trim().is_empty() && !value.contains('\0'))
        })
    }) {
        return Err("节点能力选择不正确。".into());
    }
    Ok(selections)
}

fn inputs_with(
    root: &Path,
    node: &Value,
    mut rpc: impl FnMut(&str, Value) -> Result<Value, CodexError>,
) -> Result<Vec<Value>, String> {
    crate::paths::check_root(root)?;
    let skills = selections(node, "skills", "path")?;
    let plugins = selections(node, "plugins", "id")?;
    if !plugins.is_empty() {
        let catalog =
            rpc("plugin/installed", json!({"cwds":[root]})).map_err(|error| error.message)?;
        let marketplaces = catalog["marketplaces"]
            .as_array()
            .ok_or("无法确认项目内已安装的插件。")?;
        let mut installed = Vec::new();
        for marketplace in marketplaces {
            for plugin in marketplace["plugins"]
                .as_array()
                .ok_or("无法确认项目内已安装的插件。")?
            {
                if plugin["installed"] == true && plugin["enabled"] == true {
                    installed.push(&plugin["id"]);
                }
            }
        }
        for selection in plugins {
            if !installed.contains(&&selection["id"]) {
                return Err(format!(
                    "插件尚未在当前项目原生安装，请先准备模板能力或通过官方 Codex 管理安装：{}",
                    selection["name"].as_str().unwrap()
                ));
            }
        }
    }
    let mut input = Vec::new();
    for skill in skills {
        if !input
            .iter()
            .any(|part: &Value| part["type"] == "skill" && part["path"] == skill["path"])
        {
            input.push(json!({"type":"skill","name":skill["name"],"path":skill["path"]}));
        }
    }
    for plugin in plugins {
        let path = format!("plugin://{}", plugin["id"].as_str().unwrap());
        if !input
            .iter()
            .any(|part| part["type"] == "mention" && part["path"] == path)
        {
            input.push(json!({"type":"mention","name":plugin["name"],"path":path}));
        }
    }
    Ok(input)
}

fn skill_hash(path: &Value) -> Option<String> {
    let path = Path::new(path.as_str()?);
    if !path.is_absolute() || path.file_name()? != "SKILL.md" {
        return None;
    }
    let components: Vec<_> = path
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    if components.iter().any(|part| {
        part == "auth.json" || part == ".git" || part == ".env" || part.starts_with(".env.")
    }) || components
        .windows(2)
        .any(|parts| parts[0] == ".mixcat" && parts[1] == "codex")
    {
        return None;
    }
    crate::paths::check_path(path).ok()?;
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    Some(format!("{:x}", Sha256::digest(fs::read(path).ok()?)))
}

pub fn provenance(_root: &Path, node: &Value) -> Value {
    let skills:Vec<_>=list(node,"skills").iter().map(|skill|json!({"name":skill["name"],"path":skill["path"],"contentSha256":skill_hash(&skill["path"])})).collect();
    // Native plugin identity comes from plugin/installed. Importing or walking a
    // copied marketplace is not an installation or provenance source.
    let plugins:Vec<_>=list(node,"plugins").iter().map(|plugin|json!({"id":plugin["id"],"source":null,"originalSource":null,"manifestPath":null,"manifestVersion":null,"manifestSha256":null})).collect();
    json!({"skills":skills,"plugins":plugins})
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    };
    static NEXT: AtomicUsize = AtomicUsize::new(1);

    fn root() -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(".runtime")
            .join("verification")
            .join("capabilities")
            .join(format!(
                "{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        crate::paths::check_root(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn reviewed_hash_uses_native_configuration_and_requires_trusted_readback() {
        let root = root();
        let mut writes = Vec::new();
        let result=trust_hooks_with(&root,&json!({"hooks":[{"key":"reviewed-key","currentHash":"reviewed-hash"}]}),|method,params|{
            match method {
                "hooks/list"=>Ok(json!({"data":[{"cwd":root,"hooks":[{"key":"reviewed-key","currentHash":"reviewed-hash","command":"reviewed fixture command","sourcePath":root.join(".codex").join("hooks.json"),"enabled":true,"trustStatus":"untrusted","eventName":"userPromptSubmit"}],"errors":[],"warnings":[]}]})),
                "config/batchWrite"=>{writes.push(params);Ok(json!({"filePath":root.join(".mixcat").join("codex").join("config.toml")}))},
                _=>panic!("unexpected mutation {method}"),
            }
        },||Ok(json!({"models":[],"skills":[],"plugins":[],"hooks":[{"key":"reviewed-key","currentHash":"reviewed-hash","trustStatus":"trusted"}],"errors":[]}))).unwrap();
        assert_eq!(writes,json!([{"edits":[{"keyPath":"hooks.state","value":{"reviewed-key":{"trusted_hash":"reviewed-hash"}},"mergeStrategy":"upsert"}],"filePath":null,"expectedVersion":null,"reloadUserConfig":true}]).as_array().unwrap().clone());
        assert_eq!(result["catalog"]["hooks"][0]["trustStatus"], "trusted");
        assert!(!root.join(".mixcat").exists());
    }

    #[test]
    fn selected_skills_and_installed_plugins_append_native_inputs_without_installing() {
        let root = root();
        let mut calls = Vec::new();
        let skill = root.join("not-materialized").join("SKILL.md");
        let node = json!({"skills":[{"name":"writing","path":skill},{"name":"duplicate-writing","path":skill}],"plugins":[{"name":"ECC","id":"ecc@official"},{"name":"duplicate ECC","id":"ecc@official"}]});
        let result=inputs_with(&root,&node,|method,params|{calls.push((method.to_owned(),params));assert_eq!(method,"plugin/installed");Ok(json!({"marketplaces":[{"plugins":[{"id":"ecc@official","name":"ecc","installed":true,"enabled":true}]}],"marketplaceLoadErrors":[]}))}).unwrap();
        assert_eq!(
            result,
            vec![
                json!({"type":"skill","name":"writing","path":skill}),
                json!({"type":"mention","name":"ECC","path":"plugin://ecc@official"})
            ]
        );
        assert_eq!(
            calls,
            vec![("plugin/installed".into(), json!({"cwds":[root]}))]
        );
        assert!(!root.join("not-materialized").exists());
    }

    #[test]
    fn provenance_hashes_only_explicit_skill_files_and_reports_native_plugin_identity() {
        let root = root();
        let skill = root.join("SKILL.md");
        fs::write(&skill, "abc").unwrap();
        let value = provenance(
            &root,
            &json!({"skills":[{"name":"writing","path":skill}],"plugins":[{"name":"ECC","id":"ecc@official"}]}),
        );
        assert_eq!(
            value["skills"],
            json!([{"name":"writing","path":skill,"contentSha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}])
        );
        assert_eq!(
            value["plugins"],
            json!([{"id":"ecc@official","source":null,"originalSource":null,"manifestPath":null,"manifestVersion":null,"manifestSha256":null}])
        );
        fs::write(&skill, "changed selected skill").unwrap();
        assert_ne!(
            provenance(&root, &json!({"skills":[{"name":"writing","path":skill}]}))["skills"][0]
                ["contentSha256"],
            value["skills"][0]["contentSha256"]
        );
    }

    #[test]
    fn hooks_require_explicit_current_user_review_and_project_owned_source() {
        let root = root();
        let hook = json!({"key":"reviewed-key","currentHash":"actual-hash","command":"reviewed fixture command","sourcePath":root.join(".codex").join("hooks.json")});
        for (command, available) in [
            (json!({"hooks":[]}), hook.clone()),
            (
                json!({"hooks":[{"key":"reviewed-key","currentHash":"stale-hash"}]}),
                hook.clone(),
            ),
            (
                json!({"hooks":[{"key":"reviewed-key","currentHash":"actual-hash"}]}),
                json!({"key":"reviewed-key","currentHash":"actual-hash","command":"  ","sourcePath":root.join(".codex").join("hooks.json")}),
            ),
            (
                json!({"hooks":[{"key":"reviewed-key","currentHash":"actual-hash"}]}),
                json!({"key":"reviewed-key","currentHash":"actual-hash","command":"reviewed command","sourcePath":root.parent().unwrap().join("foreign-hooks.json")}),
            ),
        ] {
            let mut mutations = 0;
            let result = trust_hooks_with(
                &root,
                &command,
                |method, _| {
                    if method == "hooks/list" {
                        Ok(json!({"data":[{"hooks":[available]}]}))
                    } else {
                        mutations += 1;
                        Ok(json!({}))
                    }
                },
                || panic!("unreviewed hooks must not reach readback"),
            );
            assert!(result.is_err());
            assert_eq!(mutations, 0);
        }
    }

    #[test]
    fn hook_write_receipts_and_current_native_trust_must_both_confirm_success() {
        let root = root();
        let command = json!({"hooks":[{"key":"hook","currentHash":"hash"}]});
        for (path, status, hash) in [
            (
                root.parent().unwrap().join("foreign.toml"),
                "trusted",
                "hash",
            ),
            (
                root.join(".mixcat").join("codex").join("config.toml"),
                "untrusted",
                "hash",
            ),
            (
                root.join(".mixcat").join("codex").join("config.toml"),
                "trusted",
                "new-hash",
            ),
        ] {
            let mut writes = 0;
            let result = trust_hooks_with(
                &root,
                &command,
                |method, _| match method {
                    "hooks/list" => Ok(
                        json!({"data":[{"hooks":[{"key":"hook","currentHash":"hash","command":"reviewed command","sourcePath":root.join("hooks.json")}]}]}),
                    ),
                    "config/batchWrite" => {
                        writes += 1;
                        Ok(json!({"filePath":path}))
                    }
                    _ => panic!("unexpected RPC"),
                },
                || Ok(json!({"hooks":[{"key":"hook","currentHash":hash,"trustStatus":status}]})),
            );
            assert!(result.is_err());
            assert_eq!(writes, 1);
        }
    }

    #[test]
    fn missing_or_disabled_plugins_and_malformed_selections_block_native_input() {
        let root = root();
        for plugin in [
            json!({"id":"ecc@official","installed":false,"enabled":true}),
            json!({"id":"ecc@official","installed":true,"enabled":false}),
            json!({"id":"different@official","installed":true,"enabled":true}),
        ] {
            let result = inputs_with(
                &root,
                &json!({"plugins":[{"id":"ecc@official","name":"ECC"}]}),
                |method, _| {
                    assert_eq!(method, "plugin/installed");
                    Ok(json!({"marketplaces":[{"plugins":[plugin]}]}))
                },
            );
            assert!(result.unwrap_err().contains("尚未在当前项目原生安装"));
        }
        for node in [
            json!({"skills":{}}),
            json!({"skills":[{"name":"empty","path":" "}]}),
            json!({"plugins":[{"name":"invalid","id":"bad\0id"}]}),
        ] {
            assert!(inputs_with(&root, &node, |_, _| panic!(
                "invalid selections must not reach RPC"
            ))
            .is_err());
        }
        assert!(inputs_with(&root, &json!({}), |_, _| panic!(
            "empty capabilities need no RPC"
        ))
        .unwrap()
        .is_empty());
    }

    #[test]
    fn missing_or_credential_like_skill_provenance_is_unknown() {
        let root = root();
        let private = root.join(".env").join("SKILL.md");
        let native = root.join(".mixcat").join("codex").join("SKILL.md");
        for path in [&private, &native] {
            crate::paths::check_path(path).unwrap();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "controlled credential-like fixture").unwrap();
        }
        let value = provenance(
            &root,
            &json!({"skills":[{"name":"private","path":private},{"name":"native","path":native},{"name":"missing","path":root.join("missing").join("SKILL.md")}],"plugins":[{"id":"legacy@mixcat-import-fixture"}]}),
        );
        assert!(list(&value, "skills")
            .iter()
            .all(|skill| skill["contentSha256"].is_null()));
        assert!(value["plugins"][0]["manifestSha256"].is_null());
    }

    fn oracle(input: &Value) -> Value {
        use std::{
            io::Write,
            process::{Command, Stdio},
        };
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let root = Path::new(input["root"].as_str().unwrap());
        let mut process = Command::new("node")
            .current_dir(&repo)
            .env("TSX_DISABLE_CACHE", "1")
            .env("NODE_DISABLE_COMPILE_CACHE", "1")
            .env("TEMP", root.join("tmp"))
            .env("TMP", root.join("tmp"))
            .env("TMPDIR", root.join("tmp"))
            .args([
                "--import",
                "tsx",
                "native/engine/tests/capability-oracle.ts",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        process
            .stdin
            .take()
            .unwrap()
            .write_all(serde_json::to_string(input).unwrap().as_bytes())
            .unwrap();
        let output = process.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }

    #[test]
    fn plugin_validation_and_skill_provenance_match_typescript_success_and_failure() {
        let root = root();
        let skill = root.join("SKILL.md");
        fs::write(&skill, "abc").unwrap();
        let node = json!({"skills":[{"name":"writing","path":skill},{"name":"missing","path":root.join("absent").join("SKILL.md")}],"plugins":[{"id":"ecc@official","name":"ECC"}]});
        for enabled in [true, false] {
            let installed =
                json!([{"id":"ecc@official","name":"ecc","installed":true,"enabled":enabled}]);
            let expected =
                oracle(&json!({"mode":"inputs","root":root,"node":node,"installed":installed}));
            let result = inputs_with(&root, &node, |method, _| {
                assert_eq!(method, "plugin/installed");
                Ok(json!({"marketplaces":[{"plugins":installed}]}))
            });
            assert_eq!(result.is_ok(), expected["ok"].as_bool().unwrap());
            if let Err(error) = result {
                assert_eq!(json!(error), expected["error"]);
            }
            let actual = provenance(&root, &node);
            assert_eq!(actual["skills"], expected["provenance"]["skills"]);
            assert_eq!(actual["plugins"], expected["provenance"]["plugins"]);
        }
    }

    #[test]
    fn hook_trust_matches_typescript_success_stale_and_unconfirmed_readback() {
        for (selection_hash, readback_status) in [
            ("hash", "trusted"),
            ("stale", "trusted"),
            ("hash", "untrusted"),
        ] {
            let root = root();
            let hook = json!({"key":"hook","currentHash":"hash","command":"reviewed fixture command","sourcePath":root.join(".codex").join("hooks.json"),"enabled":true,"eventName":"userPromptSubmit"});
            let command = json!({"hooks":[{"key":"hook","currentHash":selection_hash}]});
            let expected = oracle(
                &json!({"mode":"trust","root":root,"hook":hook,"command":command,"readbackStatus":readback_status}),
            );
            let mut writes = Vec::new();
            let actual = trust_hooks_with(
                &root,
                &command,
                |method, params| match method {
                    "hooks/list" => Ok(json!({"data":[{"hooks":[hook]}]})),
                    "config/batchWrite" => {
                        writes.push(params);
                        Ok(
                            json!({"filePath":root.join(".mixcat").join("codex").join("config.toml")}),
                        )
                    }
                    _ => panic!("unexpected native method"),
                },
                || {
                    Ok(
                        json!({"hooks":[{"key":"hook","currentHash":"hash","trustStatus":readback_status}]}),
                    )
                },
            );
            assert_eq!(
                actual.is_ok(),
                expected["ok"].as_bool().unwrap(),
                "{expected}"
            );
            if let Err(error) = actual {
                assert_eq!(json!(error), expected["error"]);
            }
            assert_eq!(json!(writes), expected["writes"]);
        }
    }
}
