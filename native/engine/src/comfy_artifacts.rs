use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const LIMIT: u64 = 512 * 1024 * 1024;

pub(crate) use crate::comfy_paths::project_root;
pub(crate) fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = project_root(root)?;
    let target = if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    };
    crate::comfy_paths::inside_absolute(&root, &target)
}
pub(crate) fn directory(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let directory = inside(root, Path::new(relative))?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    inside(root, &directory)
}
fn mime(path: &Path) -> Option<&'static str> {
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "mp4" => "video/mp4",
            "webm" => "video/webm",
            "mkv" => "video/x-matroska",
            "txt" => "text/plain",
            "md" => "text/markdown",
            "csv" => "text/csv",
            "json" => "application/json",
            _ => return None,
        },
    )
}
pub fn register(root: &Path, path: &Path, snapshot: bool) -> Result<Value, String> {
    let root = project_root(root)?;
    let path = inside(&root, path)?;
    let mime = mime(&path).ok_or("Unsupported native artifact type.")?;
    let id = crate::registration::id()?;
    let destination = if snapshot {
        inside(
            &root,
            &directory(&root, ".mixcat/comfy/artifacts")?.join(format!(
                "{id}.{}",
                path.extension().unwrap().to_string_lossy()
            )),
        )?
    } else {
        path.clone()
    };
    let result = (|| {
        let mut source = crate::files::checked_file(&path, true)?.ok_or("项目成果文件不可用。")?;
        let mut target = if snapshot {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            Some(
                options
                    .open(&destination)
                    .map_err(|error| error.to_string())?,
            )
        } else {
            None
        };
        let mut hash = Sha256::new();
        let mut bytes = 0u64;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let count = source
                .read(&mut buffer)
                .map_err(|error| error.to_string())?;
            if count == 0 {
                break;
            }
            bytes += count as u64;
            if bytes > LIMIT {
                return Err("Native artifact too large.".into());
            }
            hash.update(&buffer[..count]);
            if let Some(target) = target.as_mut() {
                target
                    .write_all(&buffer[..count])
                    .map_err(|error| error.to_string())?;
            }
        }
        if let Some(target) = target.as_mut() {
            target.sync_all().map_err(|error| error.to_string())?;
        }
        Ok(
            json!({"id":id,"relativePath":destination.strip_prefix(&root).map_err(|error| error.to_string())?.to_string_lossy(),"bytes":bytes,"sha256":format!("{:x}",hash.finalize()),"mime":mime}),
        )
    })();
    if snapshot && result.is_err() {
        let _ = fs::remove_file(&destination);
    }
    result
}
pub fn verified_path(root: &Path, artifact: &Value) -> Result<PathBuf, String> {
    let path = inside(
        root,
        Path::new(
            artifact["relativePath"]
                .as_str()
                .ok_or("Artifact integrity check failed.")?,
        ),
    )?;
    let actual = register(root, &path, false)?;
    if actual["bytes"].as_f64() != artifact["bytes"].as_f64()
        || actual["sha256"] != artifact["sha256"]
        || actual["mime"] != artifact["mime"]
    {
        return Err("Artifact integrity check failed.".into());
    }
    Ok(path)
}

#[cfg(test)]
mod tests;
