use crate::{
    documents::hash,
    files::checked_file,
    mcp::identifier,
    paths::{check_path, check_root},
    registration,
};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map(Vec::as_slice).unwrap_or_default()
}
fn root(state: &Value) -> Result<&Path, String> {
    let root = Path::new(state["project"]["root"].as_str().ok_or("项目目录缺失。")?);
    check_root(root)?;
    Ok(root)
}

pub fn inputs(request: &Value) -> Result<Vec<Value>, String> {
    let Some(attachments) = request.get("attachments") else {
        return Ok(vec![]);
    };
    let error = "附件必须只包含 path 或 artifact_id。";
    let items = attachments.as_array().ok_or(error)?;
    if items.iter().any(|e| {
        !e.as_object().is_some_and(|fields| {
            fields.len() == 1
                && ["artifact_id", "path"]
                    .iter()
                    .any(|field| e[*field].as_str().is_some_and(|s| !s.trim().is_empty()))
        })
    }) {
        return Err(error.into());
    }
    Ok(items.clone())
}

#[derive(Clone, Copy)]
enum Scope {
    Project,
    Imported,
    Snapshot,
}

fn file(root: &Path, relative: &str, scope: Scope) -> Result<PathBuf, String> {
    if relative.is_empty()
        || relative.starts_with(['/', '\\'])
        || relative.chars().any(|c| c < ' ' || c == ':')
    {
        return Err("附件必须引用项目内的相对文件路径。".into());
    }
    let portable = relative.replace('\\', "/");
    if Path::new(&portable)
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("附件路径不能离开项目。".into());
    }
    let parts = portable
        .split('/')
        .map(|v| v.to_lowercase())
        .collect::<Vec<_>>();
    let allowed = match scope {
        Scope::Project => !parts.iter().any(|s| {
            matches!(
                s.trim_end_matches(['.', ' ']),
                ".mixcat" | ".git" | "auth.json"
            )
        }),
        Scope::Imported => parts.len() == 3 && parts[0] == ".mixcat" && parts[1] == "attachments",
        Scope::Snapshot => {
            parts.len() == 4
                && parts[0] == ".mixcat"
                && parts[1] == "artifacts"
                && parts[2] == "messages"
        }
    };
    if !allowed {
        return Err("附件不能引用保留控制路径。".into());
    }
    let path = root.join(Path::new(&portable).components().collect::<PathBuf>());
    check_path(&path)?;
    if !path.is_file() {
        return Err("附件必须是项目内的普通文件。".into());
    }
    Ok(path)
}
fn bytes(path: &Path) -> Result<Vec<u8>, String> {
    let mut data = vec![];
    let mut handle = checked_file(path, true)?.ok_or("找不到项目附件。")?;
    handle.read_to_end(&mut data).map_err(|e| e.to_string())?;
    check_path(path)?;
    Ok(data)
}

fn imported(root: &Path, item: &Value) -> Result<Value, String> {
    let registration = &item["mixcatAttachment"];
    let err = "附件登记与项目文件不符。";
    if !registration.as_object().is_some_and(|m| m.len() == 3)
        || !identifier(&registration["artifact_id"], 128)
        || !registration["name"].as_str().is_some_and(|name| {
            !name.is_empty()
                && !name
                    .chars()
                    .any(|c| c < ' ' || matches!(c, '/' | '\\' | ':'))
        })
    {
        return Err(err.into());
    }
    let path = Path::new(registration["path"].as_str().ok_or(err)?);
    let relative = path.strip_prefix(root).map_err(|_| err)?;
    let path = file(root, relative.to_str().ok_or(err)?, Scope::Imported)?;
    if matches!(item["type"].as_str(), Some("localImage" | "localAudio"))
        && item["path"] != registration["path"]
    {
        return Err(err.into());
    }
    checked_file(&path, true)?;
    Ok(registration.clone())
}

pub fn task_files(state: &Value, task: &Value) -> Vec<Value> {
    let Ok(root) = root(state) else { return vec![] };
    list(task, "nativeInput")
        .iter()
        .filter_map(|part| imported(root, part).ok())
        .collect()
}

fn verify(saved: &Value, data: &[u8]) -> Result<(), String> {
    if saved["size"].as_u64() != Some(data.len() as u64) || saved["sha256"] != hash(data) {
        return Err("附件快照字节或摘要已变化。".into());
    }
    Ok(())
}

fn snapshot(root: &Path, saved: &Value) -> Result<PathBuf, String> {
    let path = file(
        root,
        saved["relativePath"]
            .as_str()
            .ok_or("固定附件路径不正确。")?,
        Scope::Snapshot,
    )?;
    verify(saved, &bytes(&path)?)?;
    Ok(path)
}
fn source(root: &Path, state: &Value, item: &Value) -> Result<(String, Vec<u8>), String> {
    if let Some(relative) = item["path"].as_str() {
        let path = file(root, relative, Scope::Project)?;
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("附件文件名不正确。")?;
        return Ok((name.into(), bytes(&path)?));
    }
    if !identifier(&item["artifact_id"], 128) {
        return Err("附件编号不正确。".into());
    }
    for saved in list(state, "messages")
        .iter()
        .chain(list(state, "humanReviews"))
        .flat_map(|record| list(record, "attachments"))
    {
        if saved["artifact_id"] == item["artifact_id"] {
            let path = file(
                root,
                saved["relativePath"]
                    .as_str()
                    .ok_or("固定附件路径不正确。")?,
                Scope::Snapshot,
            )?;
            let data = bytes(&path)?;
            verify(saved, &data)?;
            return Ok((
                saved["name"].as_str().ok_or("文件名缺失。")?.to_owned(),
                data,
            ));
        }
    }
    for task in list(state, "tasks") {
        if let Some(import) = task_files(state, task)
            .iter()
            .find(|a| a["artifact_id"] == item["artifact_id"])
        {
            let path = Path::new(import["path"].as_str().unwrap());
            return Ok((import["name"].as_str().unwrap().to_string(), bytes(path)?));
        }
    }
    Err("找不到本项目已登记的附件编号。".into())
}

pub fn prepare(state: &Value, input: &[Value]) -> Result<Vec<Value>, String> {
    if input.is_empty() {
        return Ok(vec![]);
    }
    let root = root(state)?;
    crate::deletion::require_project_directory_writable(root)?;
    let destination = root.join(".mixcat").join("artifacts").join("messages");
    check_path(&destination)?;
    fs::create_dir_all(&destination).map_err(|e| e.to_string())?;
    let mut created = vec![];
    let result=input.iter().map(|item|{
        let (name,data)=source(root,state,item)?;
        let id=registration::id()?;
        let suffix=Path::new(&name).extension().and_then(|s|s.to_str()).map(|ext|{
            let safe=ext.chars().map(|c|if c.is_ascii_alphanumeric()||matches!(c,'-'|'_'){c}else{'_'}).collect::<String>();
            format!(".{safe}")
        }).unwrap_or_default();
        let path=destination.join(format!("{id}{suffix}"));
        check_path(&path)?;
        let mut options=OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {use std::os::unix::fs::OpenOptionsExt;options.mode(0o600);}
        let mut handle=options.open(&path).map_err(|e|e.to_string())?;
        created.push(path.clone());
        handle.write_all(&data).and_then(|_|handle.sync_all()).map_err(|e|e.to_string())?;
        Ok(json!({"artifact_id":id,"name":name,"relativePath":path.strip_prefix(root).unwrap(),"sha256":hash(&data),"size":data.len()}))
    }).collect::<Result<Vec<_>,String>>();
    if result.is_err() {
        for path in created {
            if check_path(&path).is_ok() {
                let _ = fs::remove_file(path);
            }
        }
    }
    result
}

pub fn native_inputs(state: &Value, attachments: &[Value]) -> Result<Vec<Value>, String> {
    if attachments.is_empty() {
        return Ok(vec![]);
    }
    let root = root(state)?;
    let mut result = vec![];
    for attachment in attachments {
        let path = snapshot(root, attachment)?;
        let name = attachment["name"].as_str().ok_or("文件名缺失。")?;
        let text=format!("附件：{name}\nartifact_id：{}\n固定文件快照：{}\nSHA-256：{}\n请按实际可用的原生能力读取此文件引用。",attachment["artifact_id"].as_str().ok_or("附件编号缺失。")?,path.display(),attachment["sha256"].as_str().unwrap());
        result.push(json!({"type":"text","text":text,"text_elements":[]}));
        let ext = Path::new(name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        let kind = match ext.as_str() {
            "png" | "jpeg" | "jpg" | "gif" | "webp" => "localImage",
            "wav" | "mp3" | "m4a" | "ogg" | "flac" | "webm" => "localAudio",
            _ => continue,
        };
        result.push(json!({"type":kind,"path":path}));
    }
    Ok(result)
}

pub fn validate_inputs(state: &Value, parts: &[Value], fixed: &[Value]) -> Result<(), String> {
    if parts.is_empty() {
        return Err("消息必须包含原生支持的内容块。".into());
    }
    let snapshots = native_inputs(state, fixed)?;
    if !parts.ends_with(&snapshots) {
        return Err("消息内容与待派发附件不符。".into());
    }
    for part in &parts[..parts.len() - snapshots.len()] {
        if !part["mixcatAttachment"].is_null() {
            imported(root(state)?, part)?;
        }
        match part["type"].as_str() {
            Some("localImage" | "localAudio") if part["mixcatAttachment"].is_object() => {}
            Some("localImage") if state["project"]["template"] == "comfyui" => {
                crate::comfy_store::ComfyStore::verify_feedback_image(
                    root(state)?,
                    state["project"]["id"].as_str().ok_or("项目编号缺失。")?,
                    Path::new(part["path"].as_str().ok_or("图片路径缺失。")?),
                )?;
            }
            Some("text") if part["text"].is_string() => {}
            Some("image")
                if part["url"]
                    .as_str()
                    .is_some_and(|url| !url.trim().is_empty()) => {}
            Some("skill" | "mention")
                if ["path", "name"].iter().all(|key| {
                    part[*key]
                        .as_str()
                        .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0'))
                }) => {}
            _ => return Err("消息必须包含原生支持的内容块。".into()),
        }
    }
    Ok(())
}

fn difference(name: &str, before: &[u8], after: &[u8]) -> String {
    let ext = Path::new(name)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_lowercase();
    if !matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "json"
            | "csv"
            | "htm"
            | "html"
            | "css"
            | "js"
            | "mjs"
            | "cjs"
            | "ts"
            | "mts"
            | "cts"
            | "jsx"
            | "tsx"
            | "yaml"
            | "yml"
            | "xml"
            | "svg"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "sql"
            | "sh"
            | "ps1"
            | "toml"
            | "ini"
    ) {
        return "二进制或不支持的文件类型，无法提供文本比较。".into();
    }
    if before.len().max(after.len()) > 64 * 1024 {
        return "文本超过 64 KiB，无法提供有界文本比较；请查看固定材料和当前文件。".into();
    }
    let (Ok(before), Ok(after)) = (std::str::from_utf8(before), std::str::from_utf8(after)) else {
        return "非 UTF-8 或二进制内容，无法提供文本比较。".into();
    };
    if before
        .bytes()
        .chain(after.bytes())
        .any(|v| matches!(v,0..=8|11|12|14..=31))
    {
        return "二进制内容，无法提供文本比较。".into();
    }
    let before = before.trim_start_matches('\u{feff}');
    let after = after.trim_start_matches('\u{feff}');
    let line = before
        .split('\n')
        .zip(after.split('\n'))
        .take_while(|(a, b)| a == b)
        .count();
    let excerpt = |text: &str, sign: &str| {
        let lines = text
            .split('\n')
            .skip(line)
            .take(5)
            .map(|s| {
                let prefix = s
                    .chars()
                    .scan(0, |n, c| {
                        *n += c.len_utf16();
                        (*n <= 240).then_some(c)
                    })
                    .collect::<String>();
                format!(
                    "{sign} {prefix}{}",
                    if prefix.len() < s.len() { "…" } else { "" }
                )
            })
            .collect::<Vec<_>>();
        if lines.is_empty() {
            format!("{sign} [文件结束]")
        } else {
            lines.join("\n")
        }
    };
    format!(
        "文本差异从第 {} 行起（最多各 5 行，每行 240 字符；- 保存 / + 当前）：\n{}\n{}",
        line + 1,
        excerpt(before, "-"),
        excerpt(after, "+")
    )
}

pub fn validate_review(state: &Value, review: &Value, relation: &str) -> Result<(), String> {
    for field in ["sourceFiles", "attachments", "itemMaterials"] {
        if review.get(field).is_some_and(|v| !v.is_array()) {
            return Err("核对材料格式无效，请重新提交。".into());
        }
    }
    if ["sourceFiles", "attachments", "itemMaterials"]
        .iter()
        .all(|k| list(review, k).is_empty())
    {
        return Ok(());
    }
    let bundle: Value =
        serde_json::from_str(review["bundle"].as_str().ok_or("核对材料缺少原文。")?)
            .map_err(|_| "核对材料格式无效。")?;
    for field in ["sourceFiles", "attachments", "itemMaterials"] {
        if review[field] != bundle[field] {
            return Err("核对材料与原始记录不一致，请重新提交。".into());
        }
    }
    crate::items::assert_materials(state, list(review, "itemMaterials"))?;
    let attachments = list(review, "attachments");
    if attachments.is_empty() && list(review, "sourceFiles").is_empty() {
        return Ok(());
    }
    let root = root(state)?;
    for (fixed, files) in [(false, list(review, "sourceFiles")), (true, attachments)] {
        for saved in files {
            let path = saved[if fixed { "relativePath" } else { "path" }]
                .as_str()
                .ok_or("核对材料缺少文件路径。")?;
            let record = if fixed {
                Some(saved)
            } else {
                attachments
                    .iter()
                    .find(|a| a["sha256"] == saved["sha256"] && a["size"] == saved["size"])
            };
            let data = file(
                root,
                path,
                if fixed {
                    Scope::Snapshot
                } else {
                    Scope::Project
                },
            )
            .and_then(|path| bytes(&path));
            if data
                .as_ref()
                .is_ok_and(|bytes| verify(saved, bytes).is_ok())
            {
                continue;
            }
            let label = if fixed { "固定附件" } else { "源文件" };
            let artifact = record
                .and_then(|r| r["artifact_id"].as_str())
                .map(|id| format!(" · artifact_id {id}"))
                .unwrap_or_default();
            let (current, diff) = match data {
                Err(e) => (
                    format!("文件缺失、不可读或路径不安全（{e}） · SHA-256 和字节数不可用"),
                    "无法提供文本比较。".into(),
                ),
                Ok(data) => {
                    let diff = if let Some(source) = record.filter(|_| !fixed) {
                        let original = file(
                            root,
                            source["relativePath"].as_str().unwrap_or(""),
                            Scope::Snapshot,
                        )
                        .and_then(|p| bytes(&p));
                        match original {
                            Ok(bytes) if verify(saved, &bytes).is_ok() => {
                                difference(path, &bytes, &data)
                            }
                            Ok(_) => "保存的固定快照也已变化，无法提供可信文本比较。".into(),
                            Err(_) => {
                                "保存的固定快照缺失、不可读或路径不安全，无法提供文本比较。".into()
                            }
                        }
                    } else {
                        "原始字节未单独保留，无法提供文本比较；请依据保存的摘要核对并提交新版本。"
                            .into()
                    };
                    (
                        format!("SHA-256 {} · {} 字节", hash(&data), data.len()),
                        diff,
                    )
                }
            };
            return Err(format!("{relation} {} · 版本 {} · {}\n{label} {path}{artifact}\n核对材料已变化，请提交新版本。\n保存 SHA-256 {} · {} 字节\n当前 {current}\n{diff}",
                review["checkpointId"].as_str().unwrap_or(""),review["version"],review["id"].as_str().unwrap_or(""),saved["sha256"].as_str().unwrap_or(""),saved["size"]));
        }
    }
    Ok(())
}
