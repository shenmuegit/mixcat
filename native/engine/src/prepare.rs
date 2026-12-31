//! The preparation CLI shares the runtime installer and its project lifecycle lease.
use crate::comfy_runtime::PreparationIo;
use serde_json::Value;
use std::{ffi::OsString, path::Path};
pub fn handle(args: &[OsString]) -> Option<Result<Value, String>> {
    if args
        .first()
        .is_some_and(|arg| arg == "--check-comfy-provider")
    {
        return Some(match args {
            [_, root, id] => check_provider(Path::new(root), &id.to_string_lossy()),
            _ => {
                Err("Usage: mixcat-engine --check-comfy-provider <project> <connection-id>".into())
            }
        });
    }
    if !args.first().is_some_and(|a| a == "--prepare-comfy") {
        return None;
    }
    Some((|| {
        if args.len() != 2 {
            return Err("Usage: mixcat-engine --prepare-comfy <existing-project-root>".into());
        }
        let binary = std::env::current_exe().map_err(|e| e.to_string())?;
        let folder = binary.parent().ok_or("无法定位引擎资源。")?;
        let assets = [
            folder.join("resources/comfy"),
            folder.join("../Resources/comfy"),
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources/comfy"),
        ]
        .into_iter()
        .find(|p| p.join("runtime-manifest.json").is_file())
        .ok_or("找不到 Comfy 运行环境资源。")?;
        prepare(Path::new(&args[1]), &assets, None)
    })())
}
// Use the same profile decoder as the workbench. No host, key access or model requests.
fn check_provider(root: &Path, id: &str) -> Result<Value, String> {
    let project = crate::project::Project::open_readonly(root)?;
    if project.state()["project"]["template"] != "comfyui" {
        return Err("Comfy 项目身份不匹配。".into());
    }
    let profiles = crate::comfy_vault::Vault::new(root).profiles()?;
    let profile = profiles
        .as_array()
        .and_then(|entries| entries.iter().find(|p| p["id"] == id))
        .ok_or("连接不存在，请在供应商设置中配置。")?;
    let status = if profile["configured"] != true {
        "needs_restore"
    } else if profile["models"]
        .as_object()
        .is_none_or(|models| models.is_empty())
    {
        "missing_models"
    } else {
        "configured_only"
    };
    let mut result = serde_json::json!({
        "status": status, "projectId": project.id(), "connectionId": id, "liveValidated": false
    });
    for key in ["revision", "protocol", "configured", "models", "videoApi"] {
        if let Some(value) = profile.get(key) {
            result[key] = value.clone();
        }
    }
    Ok(result)
}

fn prepare(root: &Path, assets: &Path, io: Option<&dyn PreparationIo>) -> Result<Value, String> {
    crate::paths::check_path(assets)?;
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(assets.join("runtime-manifest.json")).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    crate::paths::check_path(&assets.join("requirements-win-x64.lock"))?;
    use sha2::{Digest, Sha256};
    let lock =
        std::fs::read(assets.join("requirements-win-x64.lock")).map_err(|e| e.to_string())?;
    if manifest["lockSha256"] != format!("{:x}", Sha256::digest(&lock)) {
        return Err("Comfy 发行依赖锁校验失败。".into());
    }
    let prepared = crate::comfy_runtime::prepare_runtime(root, &manifest, io, false)?;
    Ok(
        serde_json::json!({"version":prepared.version,"directory":prepared.directory,"python":prepared.python,"backend":prepared.backend,"data":prepared.data}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::comfy_runtime::process::tests::{manifest, FixtureIo};
    use std::{fs, path::PathBuf};
    fn fixture() -> (PathBuf, PathBuf) {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/prepare-cli")
            .join(crate::registration::id().unwrap());
        crate::paths::check_path(&root).unwrap();
        fs::create_dir_all(root.join("resources")).unwrap();
        let assets = root.join("resources");
        let manifest = manifest();
        fs::write(
            assets.join("runtime-manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        fs::write(
            assets.join("requirements-win-x64.lock"),
            crate::comfy_runtime::preparation::requirements_lock(&manifest).unwrap(),
        )
        .unwrap();
        (root, assets)
    }
    #[test]
    fn native_prepare_cli_retains_the_original_result_and_reopens_the_verified_runtime() {
        let (root, assets) = fixture();
        let first = prepare(&root, &assets, Some(&FixtureIo)).unwrap();
        assert_eq!(first["version"], manifest()["id"]);
        for key in ["directory", "python", "backend", "data"] {
            assert!(Path::new(first[key].as_str().unwrap()).starts_with(
                root.canonicalize()
                    .unwrap()
                    .to_string_lossy()
                    .trim_start_matches(r"\\?\")
            ));
        }
        assert_eq!(prepare(&root, &assets, Some(&FixtureIo)).unwrap(), first);
        fs::write(assets.join("requirements-win-x64.lock"), "corrupt").unwrap();
        assert!(prepare(&root, &assets, Some(&FixtureIo))
            .unwrap_err()
            .contains("发行依赖锁"));
    }
    #[test]
    fn preparation_arguments_cannot_fall_through_to_start_an_engine() {
        assert!(handle(&["--workbench".into(), "x".into()]).is_none());
        assert!(handle(&["--prepare-comfy".into()]).unwrap().is_err());
        assert!(
            handle(&["--prepare-comfy".into(), "x".into(), "extra".into()])
                .unwrap()
                .is_err()
        );
    }
}
