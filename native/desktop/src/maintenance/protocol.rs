use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
};
pub const USAGE:&str="Usage: comfy-maintain PROJECT prepare MANIFEST TAG SHA | PROJECT activate|rollback COMBINATION_ID";
#[derive(Clone, Debug)]
pub enum Request {
    Maintenance {
        root: PathBuf,
        input: Value,
    },
    Verify {
        root: PathBuf,
        native_only: bool,
        early_exit: bool,
    },
}
impl Request {
    pub fn root(&self) -> &Path {
        match self {
            Self::Maintenance { root, .. } | Self::Verify { root, .. } => root,
        }
    }
    pub fn verification(&self) -> bool {
        matches!(self, Self::Verify { .. })
    }
}
pub fn canonical(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err("项目目录必须是现有绝对路径。".into());
    }
    for p in path.ancestors() {
        let m = fs::symlink_metadata(p).map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let linked = {
            use std::os::windows::fs::MetadataExt;
            m.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let linked = m.is_symlink();
        if linked {
            return Err("项目目录不能经过目录链接。".into());
        }
    }
    let p = path.canonicalize().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let p = PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"));
    let text = p.to_string_lossy().to_ascii_lowercase();
    if text.starts_with("c:") || text.starts_with(r"\\") {
        return Err("项目必须位于本机非 C 盘。".into());
    }
    Ok(p)
}
pub fn parse_args(args: &[OsString]) -> Result<Option<Request>, String> {
    let Some(first) = args.first().and_then(|a| a.to_str()) else {
        return Ok(None);
    };
    if !matches!(first, "--comfy-maintenance" | "--verify-comfy-native-live") {
        return Ok(None);
    }
    let strings = args
        .iter()
        .map(|a| a.to_str().ok_or("CLI 参数必须是 Unicode。".to_owned()))
        .collect::<Result<Vec<_>, _>>()?;
    if strings.len() < 3 && first == "--comfy-maintenance" || strings.len() < 2 {
        return Err(USAGE.into());
    }
    let root = canonical(Path::new(strings[1]))?;
    if (first == "--comfy-maintenance" || strings.contains(&"--native-only"))
        && !root.join(".mixcat/state/project.sqlite").is_file()
    {
        return Err("维护和原生验证只接受已存在的 Mixcat 项目。".into());
    }
    if first == "--verify-comfy-native-live" {
        if strings[2..]
            .iter()
            .any(|s| !matches!(*s, "--native-only" | "--early-exit-test"))
        {
            return Err("原生验证参数不正确。".into());
        }
        return Ok(Some(Request::Verify {
            root,
            native_only: strings.contains(&"--native-only"),
            early_exit: strings.contains(&"--early-exit-test"),
        }));
    }
    let operation = strings[2];
    let input = match operation {
        "prepare" => {
            if strings.len() != 6 {
                return Err(USAGE.into());
            }
            let manifest: Value =
                serde_json::from_slice(&fs::read(strings[3]).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            let tag = strings[4];
            let sha = strings[5];
            let version = tag.strip_prefix('v').unwrap_or_default();
            if version.split('.').count() != 3
                || version
                    .split('.')
                    .any(|part| part.is_empty() || !part.bytes().all(|c| c.is_ascii_digit()))
                || sha.len() != 40
                || !sha
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || manifest["backend"]["tag"] != tag
                || manifest["backend"]["commit"] != sha
                || manifest["backend"]["version"] != version
            {
                return Err("已审查清单与明确 tag/SHA 不匹配。".into());
            }
            json!({"operation":operation,"manifest":manifest,"tag":tag,"sha":sha})
        }
        "activate" | "rollback" => {
            if strings.len() != 4
                || strings[3].len() != 64
                || !strings[3]
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err("激活或回退必须提供精确的完整组合 SHA-256 标识。".into());
            }
            json!({"operation":operation,"versionId":strings[3]})
        }
        _ => return Err(USAGE.into()),
    };
    Ok(Some(Request::Maintenance { root, input }))
}
pub fn project(snapshot: &Value, root: &Path) -> Result<Value, String> {
    let mut found = None;
    for item in snapshot["projects"].as_array().ok_or("引擎快照不正确。")? {
        if item["root"]
            .as_str()
            .and_then(|path| canonical(Path::new(path)).ok())
            .as_deref()
            != Some(root)
        {
            continue;
        }
        if found.is_some() {
            return Err("同一路径对应多个项目，无法确认维护身份。".into());
        }
        if item["template"] != "comfyui"
            || !item["unavailable"].is_null() && item["unavailable"] != false
            || !item["id"].is_string()
        {
            return Err("维护和原生验证只接受已存在的可用 ComfyUI 项目。".into());
        }
        found = Some(item.clone());
    }
    found.ok_or_else(|| "该路径不是当前工作区中已登记的 ComfyUI 项目。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_args_requires_project_sqlite_and_rejects_legacy_workflow_sqlite() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/desktop-maintenance-protocol")
            .join(format!(
                "{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
        fs::create_dir_all(root.join(".mixcat/state")).unwrap();
        let root = canonical(&root).unwrap();

        let legacy_file = root.join(".mixcat/state/workflow.sqlite");
        fs::write(&legacy_file, []).unwrap();
        assert!(parse_args(&[
            "--comfy-maintenance".into(),
            root.as_os_str().into(),
            "rollback".into(),
            "a".repeat(64).into(),
        ])
        .is_err());
        fs::remove_file(&legacy_file).unwrap();

        fs::write(root.join(".mixcat/state/project.sqlite"), []).unwrap();
        let parsed = parse_args(&[
            "--comfy-maintenance".into(),
            root.as_os_str().into(),
            "rollback".into(),
            "a".repeat(64).into(),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(parsed.root(), root);
    }
}
