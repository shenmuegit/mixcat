use super::policy;
use base64::Engine;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};
pub const UNAVAILABLE: &str = "附件没有可读取的预览，请重新选择文件。";
pub fn id() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| "无法生成文件编号。")?;
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}
pub fn normalized(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    let path = Path::new(text.strip_prefix(r"\\?\").unwrap_or(&text));
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let mut clean = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                clean.pop();
            }
            part => clean.push(part.as_os_str()),
        }
    }
    clean
}
pub fn check_links(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                #[cfg(windows)]
                let linked = {
                    use std::os::windows::fs::MetadataExt;
                    metadata.file_attributes() & 0x400 != 0
                };
                #[cfg(not(windows))]
                let linked = metadata.is_symlink();
                if linked {
                    return Err("附件不能经过符号链接或目录联接。".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}
fn equal_component(a: Component<'_>, b: Component<'_>) -> bool {
    #[cfg(windows)]
    {
        a.as_os_str().to_string_lossy().to_lowercase()
            == b.as_os_str().to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}
pub fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute()
        || root.to_string_lossy().starts_with(r"\\")
        || root
            .to_string_lossy()
            .to_ascii_lowercase()
            .starts_with("c:")
    {
        return Err("请选择非 C 盘的本地项目绝对路径。".into());
    }
    let root = normalized(root);
    check_links(&root)?;
    if !fs::metadata(&root).is_ok_and(|metadata| metadata.is_dir()) {
        return Err("项目目录不可用。".into());
    }
    let path = normalized(path);
    let roots: Vec<_> = root.components().collect();
    let parts: Vec<_> = path.components().collect();
    if parts.len() <= roots.len()
        || !roots
            .iter()
            .zip(&parts)
            .all(|(a, b)| equal_component(*a, *b))
    {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    check_links(&root)?;
    check_links(&path)?;
    Ok(path)
}
pub fn directory(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = inside(root, &root.join(relative))?;
    fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    inside(root, &path)
}
fn sensitive(parts: &[String]) -> bool {
    parts
        .iter()
        .any(|part| part == ".git" || part == "auth.json")
        || parts
            .windows(2)
            .any(|parts| parts[0] == ".mixcat" && parts[1] == "codex")
}
fn private_path(path: &Path) -> bool {
    sensitive(
        &path
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
            .collect::<Vec<_>>(),
    )
}
fn syntax(value: &str) -> bool {
    if value.is_empty() || value.contains('\0') || value.starts_with(r"\\") {
        return false;
    }
    if let Some((scheme, _)) = value.split_once("://") {
        if !scheme.is_empty() && scheme.chars().all(|ch| ch.is_ascii_alphabetic()) {
            return false;
        }
    }
    let rest =
        if value.as_bytes().get(1) == Some(&b':') && value.as_bytes()[0].is_ascii_alphabetic() {
            &value[2..]
        } else {
            value
        };
    !rest.contains(':')
}
pub fn panel_file_path(root: &Path, value: &str) -> Result<PathBuf, String> {
    if !syntax(value) {
        return Err("文件路径不正确。".into());
    }
    let file = inside(root, &root.join(value))?;
    let root = normalized(root);
    let relative: Vec<_> = file
        .components()
        .skip(root.components().count())
        .map(|part| part.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    if sensitive(&relative) {
        return Err("运行凭据和私密配置不能作为面板资源打开。".into());
    }
    if !fs::symlink_metadata(&file)
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("请选择项目内的文件。".into());
    }
    Ok(file)
}
#[derive(Clone, Debug)]
pub struct Record {
    pub identity: String,
    pub size: u64,
    pub links: u64,
    pub modified: std::time::SystemTime,
}
fn record(file: &File) -> Result<Record, String> {
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err(UNAVAILABLE.into());
    }
    #[cfg(windows)]
    let (identity, links) = {
        use std::os::windows::io::AsRawHandle;
        let mut info: windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION =
            unsafe { std::mem::zeroed() };
        if unsafe {
            windows_sys::Win32::Storage::FileSystem::GetFileInformationByHandle(
                file.as_raw_handle(),
                &mut info,
            )
        } == 0
            || info.dwFileAttributes & 0x400 != 0
        {
            return Err(UNAVAILABLE.into());
        }
        let index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
        if index == 0 {
            return Err(UNAVAILABLE.into());
        }
        (
            format!("{}:{index}", info.dwVolumeSerialNumber),
            info.nNumberOfLinks as u64,
        )
    };
    #[cfg(not(windows))]
    let (identity, links) = {
        use std::os::unix::fs::MetadataExt;
        if metadata.ino() == 0 {
            return Err(UNAVAILABLE.into());
        }
        (
            format!("{}:{}", metadata.dev(), metadata.ino()),
            metadata.nlink(),
        )
    };
    Ok(Record {
        identity,
        size: metadata.len(),
        links,
        modified: metadata.modified().map_err(|_| UNAVAILABLE)?,
    })
}
fn open_plain(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    check_links(path)?;
    let file = options.open(path).map_err(|error| error.to_string())?;
    record(&file)?;
    check_links(path)?;
    Ok(file)
}
pub fn open_checked(root: &Path, value: &str) -> Result<(File, Record), String> {
    let path = panel_file_path(root, value)?;
    let file = open_plain(&path)?;
    let opened = record(&file)?;
    let checked = open_plain(&panel_file_path(root, value)?)?;
    if record(&checked)?.identity != opened.identity {
        return Err(UNAVAILABLE.into());
    }
    Ok((file, opened))
}
fn read_preview(
    root: &Path,
    path: &Path,
    max: u64,
    identity: Option<&str>,
) -> Result<Vec<u8>, String> {
    let (mut file, opened) = open_checked(root, &path.to_string_lossy())?;
    if opened.links != 1
        || opened.size < 1
        || opened.size > max
        || identity.is_some_and(|identity| identity != opened.identity)
    {
        return Err(UNAVAILABLE.into());
    }
    let mut bytes = vec![0; opened.size as usize];
    file.read_exact(&mut bytes).map_err(|_| UNAVAILABLE)?;
    let end = record(&file)?;
    if opened.size != end.size || opened.modified != end.modified {
        return Err(UNAVAILABLE.into());
    }
    Ok(bytes)
}
pub fn download_target(root: &Path, folder: &str, proposed: &Path) -> Result<PathBuf, String> {
    let root = normalized(root);
    let name = proposed.file_name().unwrap_or_default().to_string_lossy();
    let destination = directory(&root, folder)?.join(safe_download_name(&name)?);
    inside(&root, &destination)
}
pub fn safe_download_name(name: &str) -> Result<String, String> {
    let name = Path::new(name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let sanitized: String = name
        .chars()
        .map(|ch| {
            if ch <= '\u{1f}' || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let sanitized = sanitized.trim_end_matches(['.', ' ']);
    Ok(format!(
        "{}-{}",
        id()?,
        if sanitized.is_empty() {
            "download"
        } else {
            sanitized
        }
    ))
}
pub fn import_attachment(root: &Path, source: &Path, session: &str) -> Result<Value, String> {
    let source = normalized(source);
    if !syntax(&source.to_string_lossy()) || private_path(&source) {
        return Err("运行登录凭据不能作为附件导入。".into());
    }
    check_links(&source)?;
    let mut input = open_plain(&source)?;
    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("附件必须是普通文件。")?;
    let filename = safe_download_name(name)?;
    let artifact = &filename[..36];
    let target = inside(
        root,
        &directory(root, ".mixcat/attachments")?.join(&filename),
    )?;
    let mut destination = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|error| error.to_string())?;
    if let Err(error) = std::io::copy(&mut input, &mut destination) {
        drop(destination);
        let _ = fs::remove_file(&target);
        return Err(error.to_string());
    }
    destination.sync_all().map_err(|error| error.to_string())?;
    drop(destination);
    if !session.is_empty() && policy::attachment_mime(name).is_some() {
        let registration = inside(
            root,
            &directory(root, ".mixcat/attachment-previews")?.join(format!("{artifact}.json")),
        )?;
        let imported = record(&open_plain(&target)?)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(registration)
            .map_err(|error| error.to_string())?;
        output.write_all(&serde_json::to_vec(&json!({"sessionId":session,"filename":filename,"size":imported.size,"identity":imported.identity})).unwrap()).map_err(|error|error.to_string())?;
        output.sync_all().map_err(|error| error.to_string())?;
    }
    let attachment = json!({"artifact_id":artifact,"name":name,"path":target});
    let ext = source
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    Ok(
        if ["png", "jpg", "jpeg", "webp", "gif"].contains(&ext.as_str()) {
            json!({"type":"localImage","path":target,"mixcatAttachment":attachment})
        } else if ["wav", "mp3", "m4a", "ogg", "flac", "webm"].contains(&ext.as_str()) {
            json!({"type":"localAudio","path":target,"mixcatAttachment":attachment})
        } else {
            json!({"type":"text","text":format!("附件：{name}\n项目内文件：{}",target.display()),"text_elements":[],"mixcatAttachment":attachment})
        },
    )
}
pub fn attachment_preview(
    root: &Path,
    session: &str,
    artifact: &Value,
    thumbnail: bool,
) -> Result<Value, String> {
    let id = artifact
        .as_str()
        .filter(|value| {
            value.len() == 36
                && value.bytes().enumerate().all(|(index, byte)| {
                    if [8, 13, 18, 23].contains(&index) {
                        byte == b'-'
                    } else {
                        byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
                    }
                })
        })
        .ok_or("附件预览编号不正确。")?;
    let result = (|| {
        let registration = root.join(format!(".mixcat/attachment-previews/{id}.json"));
        let registration: Value =
            serde_json::from_slice(&read_preview(root, &registration, 4096, None)?)
                .map_err(|_| UNAVAILABLE)?;
        let filename = registration["filename"].as_str().ok_or(UNAVAILABLE)?;
        let size = registration["size"]
            .as_f64()
            .filter(|value| {
                value.fract() == 0.0 && *value > 0.0 && *value <= 9_007_199_254_740_991.0
            })
            .ok_or(UNAVAILABLE)? as u64;
        let identity = registration["identity"].as_str().ok_or(UNAVAILABLE)?;
        let identity_ok = identity.split_once(':').is_some_and(|(a, b)| {
            !a.is_empty()
                && !b.is_empty()
                && a.bytes().chain(b.bytes()).all(|byte| byte.is_ascii_digit())
        });
        if registration["sessionId"] != session
            || !filename.starts_with(&format!("{id}-"))
            || filename
                .chars()
                .any(|ch| ch <= '\u{1f}' || "/\\:".contains(ch))
            || !identity_ok
        {
            return Err(UNAVAILABLE.to_string());
        }
        let mime = policy::attachment_mime(filename).ok_or(UNAVAILABLE)?;
        if thumbnail && (!mime.starts_with("image/") || size > 512 * 1024) {
            return Ok(Value::Null);
        }
        if size > 16 * 1024 * 1024 {
            return Err("文件超过 16 MiB，无法在此处预览。可重新选择其他文件。".into());
        }
        let bytes = read_preview(
            root,
            &root.join(".mixcat/attachments").join(filename),
            size,
            Some(identity),
        )?;
        if bytes.len() as u64 != size {
            return Err(UNAVAILABLE.into());
        }
        Ok(
            json!({"mime":mime,"url":format!("data:{mime};base64,{}",base64::engine::general_purpose::STANDARD.encode(bytes))}),
        )
    })();
    result.map_err(|error: String| {
        if error.starts_with("文件超过") {
            error
        } else {
            UNAVAILABLE.into()
        }
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn canvas_exports_are_always_allocated_inside_the_current_workspace() {
        let root = fixture("canvas-download");
        let path = download_target(
            &root,
            ".mixcat/canvases/exports",
            Path::new("../scene.excalidraw"),
        )
        .unwrap();
        assert_eq!(
            path.parent().unwrap(),
            root.join(".mixcat/canvases/exports")
        );
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with("-scene.excalidraw"));
        assert!(!path.exists());
    }
    pub fn fixture(label: &str) -> PathBuf {
        let root = normalized(
            &Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../.runtime/verification/panels-temp")
                .join(format!(
                    "{label}-{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_nanos()
                )),
        );
        for path in root.ancestors() {
            if let Ok(metadata) = std::fs::symlink_metadata(path) {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    assert_eq!(metadata.file_attributes() & 0x400, 0);
                }
                #[cfg(not(windows))]
                assert!(!metadata.is_symlink());
            }
        }
        std::fs::create_dir_all(&root).unwrap();
        root
    }
    #[test]
    fn panel_files_read_old_registrations_and_reopen_fresh_imports() {
        let folder = fixture("panel-files");
        let expected: Value =
            serde_json::from_str(include_str!("cases/panel-files-prepare.json")).unwrap();
        let root = folder.join("project");
        for dir in [
            "external",
            "project/.git",
            "project/.mixcat/codex",
            "project/.mixcat/attachments",
            "project/.mixcat/attachment-previews",
        ] {
            std::fs::create_dir_all(folder.join(dir)).unwrap();
        }
        for file in [
            ".mixcat/codex/config.toml",
            ".git/config",
            "auth.json",
            "readme.txt",
        ] {
            std::fs::write(root.join(file), "fixture").unwrap();
        }
        let png = b"\x89PNG\r\n\x1a\n";
        std::fs::write(folder.join("external/same-name.png"), png).unwrap();
        for case in expected["paths"].as_array().unwrap() {
            let value = panel_file_path(&root, case["input"].as_str().unwrap());
            if let Some(error) = case["error"].as_str() {
                assert_eq!(value.unwrap_err(), error, "{case}");
            } else {
                assert_eq!(
                    value
                        .unwrap()
                        .to_string_lossy()
                        .replace(root.to_str().unwrap(), "$ROOT")
                        .replace('\\', "/"),
                    case["value"].as_str().unwrap()
                );
            }
        }
        assert_eq!(
            &safe_download_name("../../CON.:secret").unwrap()[37..],
            expected["safeName"].as_str().unwrap()
        );
        let id = &expected["id"];
        let key = id.as_str().unwrap();
        let filename = format!("{key}-same-name.png");
        let file = root.join(".mixcat/attachments").join(&filename);
        std::fs::write(&file, png).unwrap();
        let identity = record(&open_plain(&file).unwrap()).unwrap().identity;
        std::fs::write(
            root.join(".mixcat/attachment-previews")
                .join(format!("{key}.json")),
            json!({"sessionId":"session","size":png.len(),"filename":filename,"identity":identity})
                .to_string(),
        )
        .unwrap();
        assert_eq!(
            attachment_preview(&root, "session", id, true).unwrap(),
            expected["preview"]
        );
        assert!(attachment_preview(&root, "other", id, false).is_err());
        let imported =
            import_attachment(&root, &folder.join("external/same-name.png"), "session").unwrap();
        assert_eq!(imported["type"], "localImage");
        let artifact_str = imported["mixcatAttachment"]["artifact_id"]
            .as_str()
            .unwrap();
        let reg_body: Value = serde_json::from_slice(
            &std::fs::read(
                root.join(".mixcat/attachment-previews")
                    .join(format!("{artifact_str}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(reg_body["sessionId"], "session");
        assert!(reg_body.get("nodeId").is_none());
        assert_eq!(
            attachment_preview(
                &root,
                "session",
                &imported["mixcatAttachment"]["artifact_id"],
                false
            )
            .unwrap(),
            expected["preview"]
        );
        let mut other = imported.clone();
        other["mixcatAttachment"]["artifact_id"] = json!("bad");
        assert!(attachment_preview(
            &root,
            "session",
            &other["mixcatAttachment"]["artifact_id"],
            false
        )
        .is_err());
    }
    #[test]
    fn missing_or_relative_projects_cannot_be_recreated_by_panel_data_writes() {
        let folder = fixture("missing-project");
        let missing = folder.join("missing");
        assert!(directory(&missing, ".mixcat/attachments").is_err());
        assert!(!missing.exists());
        assert!(inside(Path::new("."), &folder.join("not-written")).is_err());
        #[cfg(windows)]
        assert_eq!(
            inside(
                Path::new("C:\\forbidden-project"),
                Path::new("C:\\forbidden-project\\not-written")
            )
            .unwrap_err(),
            "请选择非 C 盘的本地项目绝对路径。"
        );
    }
    #[test]
    fn attachment_limits_identity_replacements_and_hardlinks_match_legacy_previews() {
        use sha2::{Digest, Sha256};
        let folder = fixture("attachment-security");
        let expected: Value =
            serde_json::from_str(include_str!("cases/panel-files-security.json")).unwrap();
        fs::create_dir_all(folder.join("external")).unwrap();
        fs::create_dir_all(folder.join("project")).unwrap();
        let root = folder.join("project");
        for case in expected.as_array().unwrap() {
            fs::write(
                folder.join("external").join(case["name"].as_str().unwrap()),
                vec![42; case["size"].as_u64().unwrap() as usize],
            )
            .unwrap();
            let input = import_attachment(
                &root,
                &folder.join("external").join(case["name"].as_str().unwrap()),
                "node",
            )
            .unwrap();
            let attachment = &input["mixcatAttachment"];
            let id = &attachment["artifact_id"];
            let path = PathBuf::from(attachment["path"].as_str().unwrap());
            let registration = root
                .join(".mixcat/attachment-previews")
                .join(format!("{}.json", id.as_str().unwrap()));
            let mut record: Value =
                serde_json::from_slice(&fs::read(&registration).unwrap()).unwrap();
            match case["change"].as_str().unwrap() {
                "replace" => {
                    fs::rename(&path, path.with_extension("old")).unwrap();
                    fs::write(&path, vec![42; case["size"].as_u64().unwrap() as usize]).unwrap();
                }
                "identity" => record["identity"] = json!("0:0"),
                "size" => record["size"] = json!(record["size"].as_u64().unwrap() - 1),
                "filename" => {
                    record["filename"] = json!(format!("{}-../secret.png", id.as_str().unwrap()))
                }
                "hardlink" => fs::hard_link(&path, path.with_extension("link")).unwrap(),
                "registration" => {
                    fs::hard_link(&registration, registration.with_extension("link")).unwrap()
                }
                _ => {}
            }
            if ["identity", "size", "filename"].contains(&case["change"].as_str().unwrap()) {
                fs::write(&registration, serde_json::to_vec(&record).unwrap()).unwrap();
            }
            let result = match attachment_preview(&root, "node", id, case["thumbnail"] == true) {
                Ok(value) if value.is_null() => json!({"value":null}),
                Ok(value) => {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(value["url"].as_str().unwrap().split_once(',').unwrap().1)
                        .unwrap();
                    let hash = Sha256::digest(&bytes)
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>();
                    json!({"value":{"mime":value["mime"],"bytes":bytes.len(),"sha256":hash}})
                }
                Err(error) => json!({"error":error}),
            };
            assert_eq!(result, case["expected"], "{case}");
        }
    }
}
