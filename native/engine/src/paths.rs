use std::{fs, path::Path};

pub(crate) fn check_path(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(ancestor) {
            #[cfg(windows)]
            let linked = {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let linked = meta.is_symlink();
            if linked {
                return Err(format!(
                    "Directory links are not supported: {}",
                    ancestor.display()
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn check_root(root: &Path) -> Result<(), String> {
    let text = root.to_string_lossy();
    if !root.is_absolute()
        || text.to_ascii_lowercase().starts_with("c:")
        || text.starts_with("\\\\")
    {
        return Err("请选择非 C 盘的本地项目绝对路径。".into());
    }
    check_path(root)
}
