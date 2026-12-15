use base64::{
    alphabet,
    engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD},
    Engine,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAXIMUM_BYTES: usize = 20 * 1024 * 1024;
const FORMATS: &[(&str, &str)] = &[
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/gif", "gif"),
    ("image/webp", "webp"),
    ("audio/mpeg", "mp3"),
    ("audio/wav", "wav"),
    ("audio/ogg", "ogg"),
    ("audio/mp4", "m4a"),
    ("video/mp4", "mp4"),
    ("video/webm", "webm"),
];

fn matches(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "image/jpeg" => bytes.starts_with(&[255, 216, 255]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "audio/mpeg" => {
            bytes.starts_with(b"ID3")
                || bytes.first() == Some(&255) && bytes.get(1).is_some_and(|byte| byte & 224 == 224)
        }
        "audio/wav" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WAVE"),
        "audio/ogg" => bytes.starts_with(b"OggS"),
        "audio/mp4" | "video/mp4" => bytes.get(4..8) == Some(b"ftyp"),
        "video/webm" => bytes.starts_with(&[26, 69, 223, 163]),
        _ => false,
    }
}

fn ensure_root(root: &Path) -> Result<(), String> {
    crate::paths::check_root(root)?;
    if !root.is_dir() {
        return Err("项目目录不可用。".into());
    }
    Ok(())
}

fn directory(root: &Path, path: &Path) -> Result<(), String> {
    if !path.starts_with(root) || path == root {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    crate::paths::check_path(path)?;
    fs::create_dir_all(path).map_err(|error| error.to_string())?;
    crate::paths::check_path(path)
}

fn scope(
    workbench: &Path,
    project: Option<&Path>,
    source: &Value,
) -> Result<(PathBuf, PathBuf), String> {
    if !source.is_object() {
        return Err("媒体内容来源不正确。".into());
    }
    if source["kind"] == "notes" {
        let root = workbench.join(".mixcat/notes");
        directory(workbench, &root)?;
        return Ok((root.clone(), root));
    }
    if source["kind"] != "project"
        || !source["projectId"].as_str().is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        })
    {
        return Err("媒体必须属于笔记或已打开的项目文档。".into());
    }
    let project = project.ok_or("项目不在当前工作台中。")?;
    ensure_root(project)?;
    let path = source["path"]
        .as_str()
        .ok_or("文档必须使用项目内部的相对路径。")?;
    let document = crate::documents::document_path(project, path)?;
    let parent = document
        .parent()
        .ok_or("文档必须使用项目内部的相对路径。")?;
    Ok((project.to_path_buf(), parent.to_path_buf()))
}

fn decoded(href: &str) -> Result<String, String> {
    let mut bytes = Vec::with_capacity(href.len());
    let mut input = href.bytes();
    while let Some(byte) = input.next() {
        if byte == b'%' {
            let high = input
                .next()
                .and_then(|c| (c as char).to_digit(16))
                .ok_or("媒体路径编码不正确。")?;
            let low = input
                .next()
                .and_then(|c| (c as char).to_digit(16))
                .ok_or("媒体路径编码不正确。")?;
            bytes.push((high * 16 + low) as u8);
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes)
        .map(|text| text.replace('\\', "/"))
        .map_err(|_| "媒体路径编码不正确。".into())
}

fn asset_name(href: &str) -> Option<&str> {
    let name = href.strip_prefix("mixcat-asset:")?;
    let (hash, extension) = name.split_once('.')?;
    (hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        && !extension.is_empty()
        && extension
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
    .then_some(name)
}

fn target(root: &Path, directory: &Path, href: &str) -> Result<PathBuf, String> {
    let invalid = "媒体路径必须在内容所属目录内。";
    let scheme = href.split_once(':').is_some_and(|(scheme, _)| {
        scheme
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
            && scheme
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))
    });
    if href.is_empty()
        || href.starts_with('/')
        || Path::new(href).is_absolute()
        || scheme
        || href.split('/').any(|part| {
            [".git", ".mixcat", ".runtime", "node_modules"]
                .contains(&part.to_ascii_lowercase().as_str())
                || part.chars().any(|c| c < '\u{20}' || "<>:\"|?*".contains(c))
                || ![".", ".."].contains(&part) && (part.ends_with('.') || part.ends_with(' '))
        })
    {
        return Err(invalid.into());
    }
    let mut parts = directory
        .strip_prefix(root)
        .map_err(|_| invalid)?
        .components()
        .map(|part| part.as_os_str().to_os_string())
        .collect::<Vec<_>>();
    for part in href.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err("工作数据必须放在所属项目内部。".into());
                }
            }
            part => parts.push(part.into()),
        }
    }
    if parts.is_empty() {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    let mut path = root.to_path_buf();
    for part in parts {
        path.push(part);
    }
    crate::paths::check_path(&path)?;
    Ok(path)
}

fn import(root: &Path, source: &Value, input: &Value) -> Result<Value, String> {
    let (mime, extension) = FORMATS
        .iter()
        .find(|(mime, _)| input["mime"] == *mime)
        .ok_or("支持 PNG、JPEG、GIF、WebP 图片及 MP3、WAV、OGG、M4A、MP4、WebM 媒体。")?;
    let data = input["base64"]
        .as_str()
        .ok_or("媒体数据无效或超过 20 MiB。")?;
    let unpadded = data.trim_end_matches('=');
    if data.len() > MAXIMUM_BYTES.div_ceil(3) * 4
        || data.len() % 4 != 0
        || unpadded.is_empty()
        || data.len() - unpadded.len() > 2
        || !unpadded
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/')
    {
        return Err("媒体数据无效或超过 20 MiB。".into());
    }
    // Node's Buffer accepts unused nonzero trailing bits in otherwise valid base64.
    let decoder = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
    );
    let bytes = decoder
        .decode(data)
        .map_err(|_| "媒体内容与声明的文件类型不一致，或超过 20 MiB。")?;
    if bytes.is_empty() || bytes.len() > MAXIMUM_BYTES || !matches(mime, &bytes) {
        return Err("媒体内容与声明的文件类型不一致，或超过 20 MiB。".into());
    }
    let name = format!("{:x}.{extension}", Sha256::digest(&bytes));
    let project = source["kind"] == "project";
    let assets = root.join(if project { "assets/mixcat" } else { "assets" });
    directory(root, &assets)?;
    let path = assets.join(&name);
    if fs::symlink_metadata(&path).is_ok() {
        let mut file = crate::files::checked_file(&path, true)
            .map_err(|_| "媒体目标已存在且内容冲突或是链接。")?
            .unwrap();
        if file.metadata().map_err(|error| error.to_string())?.len() != bytes.len() as u64 {
            return Err("媒体目标已存在且内容冲突或是链接。".into());
        }
        let mut previous = Vec::new();
        file.read_to_end(&mut previous)
            .map_err(|error| error.to_string())?;
        if previous != bytes {
            return Err("媒体目标已存在且内容冲突或是链接。".into());
        }
    } else {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
    }
    Ok(
        json!({"href":if project { format!("mixcat-asset:{name}") } else { format!("assets/{name}") }}),
    )
}

fn read(root: &Path, directory: &Path, source: &Value, input: &Value) -> Result<Value, String> {
    let href = input["href"].as_str().ok_or("媒体路径不正确。")?;
    if href.encode_utf16().count() > 4096 || href.chars().any(|c| matches!(c, '\0' | '?' | '#')) {
        return Err("媒体路径不正确。".into());
    }
    let href = decoded(href)?;
    let path = if let Some(name) = asset_name(&href) {
        let path = root
            .join(if source["kind"] == "project" {
                "assets/mixcat"
            } else {
                "assets"
            })
            .join(name);
        crate::paths::check_path(&path)?;
        path
    } else {
        target(root, directory, &href)?
    };
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err("媒体文件不存在。".into())
        }
        Err(error) => return Err(error.to_string()),
        Ok(_) => {}
    }
    let file = crate::files::checked_file(&path, true)
        .map_err(|_| "媒体文件不能是目录或链接。")?
        .unwrap();
    if file.metadata().map_err(|error| error.to_string())?.len() > MAXIMUM_BYTES as u64 {
        return Err("媒体文件超过 20 MiB。".into());
    }
    let mut extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if extension == "jpeg" {
        extension = "jpg".into();
    }
    let (mime, _) = FORMATS
        .iter()
        .find(|(_, format)| *format == extension)
        .ok_or("该资源不是支持的图片或媒体文件。")?;
    let mut bytes = Vec::new();
    file.take(MAXIMUM_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > MAXIMUM_BYTES || !matches(mime, &bytes) {
        return Err("媒体内容与文件类型不一致。".into());
    }
    Ok(json!({"url":format!("data:{mime};base64,{}",STANDARD.encode(&bytes))}))
}

pub fn command(workbench: &Path, project: Option<&Path>, input: &Value) -> Result<Value, String> {
    ensure_root(workbench)?;
    if !matches!(input["operation"].as_str(), Some("import" | "read")) {
        return Err("媒体操作不正确。".into());
    }
    let (root, directory) = scope(workbench, project, &input["source"])?;
    if input["operation"] == "import" {
        import(&root, &input["source"], input)
    } else {
        read(&root, &directory, &input["source"], input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/libraries-fixtures")
            .join(format!(
                "media-{}-{}",
                std::process::id(),
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        crate::paths::check_root(&path).unwrap();
        path
    }

    fn oracle(mode: &str, root: &Path) -> Value {
        crate::test_records::run("document-media", mode, root)
    }

    #[test]
    fn document_media_matches_typescript_source_ownership_formats_rejections_and_reopen() {
        let fixture = fixture();
        let expected = oracle("seed", &fixture);
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let project = root.join("project");
        for step in expected["steps"].as_array().unwrap() {
            let result = command(root, Some(&project), &step["command"]);
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{}", step["command"]);
            } else {
                assert_eq!(result.unwrap(), step["reply"], "{}", step["command"]);
            }
        }
        let reopened = [0, 2]
            .map(|i| command(root, Some(&project), &expected["steps"][i]["command"]).unwrap());
        assert_eq!(reopened[0], reopened[1]);
        assert!(reopened[0]["url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
    }

    #[test]
    fn media_refuses_hard_links_conflicting_imports_and_oversized_files_before_loading() {
        let root = fixture();
        let input = json!({"operation":"import","source":{"kind":"notes"},"name":"image.png","mime":"image/png","base64":"iVBORw0KGgo="});
        let imported = command(&root, None, &input).unwrap();
        let path = root
            .join(".mixcat/notes")
            .join(imported["href"].as_str().unwrap());
        let assets = path.parent().unwrap();
        fs::hard_link(&path, assets.join("linked.png")).unwrap();
        assert!(command(
            &root,
            None,
            &json!({"operation":"read","source":{"kind":"notes"},"href":"assets/linked.png"})
        )
        .unwrap_err()
        .contains("链接"));
        assert!(command(&root, None, &input)
            .unwrap_err()
            .contains("冲突或是链接"));
        fs::remove_file(assets.join("linked.png")).unwrap();
        fs::write(&path, b"conflicting content").unwrap();
        assert!(command(&root, None, &input).unwrap_err().contains("冲突"));
        let large = fs::File::create(assets.join("large.png")).unwrap();
        large.set_len(MAXIMUM_BYTES as u64 + 1).unwrap();
        drop(large);
        assert_eq!(
            command(
                &root,
                None,
                &json!({"operation":"read","source":{"kind":"notes"},"href":"assets/large.png"})
            )
            .unwrap_err(),
            "媒体文件超过 20 MiB。"
        );
        assert!(command(&root, None, &json!({"operation":"read","source":{"kind":"project","projectId":"unknown","path":"docs/a.md"},"href":"a.png"})).is_err());
    }
}
