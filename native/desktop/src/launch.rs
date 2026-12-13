use std::{
    ffi::OsString,
    path::{Component, PathBuf},
};

/// Desktop launches, installed shortcuts and maintenance use the same location.
pub fn take_root(
    args: &mut Vec<OsString>,
    environment: Option<OsString>,
) -> Result<Option<PathBuf>, String> {
    let mut explicit = None;
    let mut remaining = Vec::new();
    for arg in args.drain(..) {
        if let Some(value) = arg
            .to_str()
            .and_then(|s| s.strip_prefix("--workbench-root="))
        {
            if explicit.replace(OsString::from(value)).is_some() {
                return Err("请只指定一个工作台目录。".into());
            }
        } else {
            remaining.push(arg);
        }
    }
    *args = remaining;
    let Some(value) = explicit.or(environment) else {
        return Ok(None);
    };
    let path = PathBuf::from(value);
    let path_text = path.to_string_lossy();
    if !path.is_absolute()
        || path.components().any(|c| c == Component::ParentDir)
        || path_text.starts_with(r"\\")
        || path_text.to_ascii_lowercase().starts_with("c:")
    {
        return Err("请选择非 C 盘的本地工作台绝对路径。".into());
    }
    Ok(Some(path))
}
