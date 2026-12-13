use crate::paths::{check_path, check_root};
use std::path::Path;
pub(crate) fn project_root(root: &Path) -> Result<std::path::PathBuf, String> {
    check_root(root)?;
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let root = std::path::PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    check_root(&root)?;
    if !root.is_dir() {
        return Err("项目目录不可用。".into());
    }
    Ok(root)
}

/// Normalize an absolute candidate after its caller has resolved the base.
pub(crate) fn inside_absolute(root: &Path, path: &Path) -> Result<std::path::PathBuf, String> {
    use std::path::{Component, PathBuf};
    check_root(root)?;
    let mut absolute = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                absolute.pop();
            }
            other => absolute.push(other.as_os_str()),
        }
    }
    if absolute == root || !absolute.starts_with(root) {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    check_path(&absolute)?;
    Ok(absolute)
}
