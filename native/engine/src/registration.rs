use crate::{
    files::checked_file,
    paths::{check_path, check_root},
    workflow::now,
};
use mixcat_engine::store::ProjectStore;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub fn id() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let s = format!("{:032x}", u128::from_be_bytes(bytes));
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    ))
}

pub fn name(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|n| n.encode_utf16().count() <= 100 && !n.contains('\0'))
        .map(crate::graph::js_trim)
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "项目名称不能为空，且不能超过 100 个字符。".into())
}

pub fn directory(workbench: &Path, command: &Value) -> Result<PathBuf, String> {
    let path = if command["type"] == "create_demo" {
        let root = workbench.join(".runtime/demo-project");
        check_root(&root)?;
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        root
    } else {
        if command.get("template").is_some()
            && !matches!(
                command["template"].as_str(),
                Some(
                    "web-product"
                        | "research-analysis"
                        | "content-creation"
                        | "bug-fix"
                        | "comfyui"
                )
            )
        {
            return Err("项目模板不正确。".into());
        }
        PathBuf::from(command["root"].as_str().unwrap_or_default())
    };
    check_root(&path)?;
    if !path.is_dir() {
        return Err("项目目录不可用。".into());
    }
    let actual = path.canonicalize().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let actual = PathBuf::from(actual.to_string_lossy().trim_start_matches(r"\\?\"));
    check_root(&actual)?;
    for parent in actual.ancestors() {
        let lock = parent.join(".mixcat/state/project-deletion.lock");
        if lock.try_exists().map_err(|e| e.to_string())? {
            return Err("此目录或其上级目录已有确认的永久删除操作。".into());
        }
    }
    if command["type"] != "create_demo" {
        name(&command["name"])?;
    }
    Ok(actual)
}

fn templates() -> Result<Value, String> {
    serde_json::from_str(include_str!("../project-templates.json")).map_err(|e| e.to_string())
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    check_path(path)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())
}

fn initialize(root: &Path, command: &Value, default_mode: &str) -> Result<Value, String> {
    let demo = command["type"] == "create_demo";
    let name = if demo {
        "发布清单 · 演练项目"
    } else {
        name(&command["name"])?
    };
    let key = if demo {
        "demo"
    } else {
        command["template"].as_str().unwrap_or("default")
    };
    let mut state = templates()?[key].take();
    let definition = state.as_object_mut().ok_or("项目模板不正确。")?;
    if let Some(documents) = definition.remove("documents") {
        let documents = documents.as_object().ok_or("项目模板文件不正确。")?;
        for relative in documents.keys() {
            let path = root.join(relative);
            check_path(&path)?;
            if path.exists() && !path.is_file() {
                return Err("文档文件或父目录类型不正确。".into());
            }
            for ancestor in path.ancestors().skip(1).take_while(|p| *p != root) {
                if ancestor.exists() && !ancestor.is_dir() {
                    return Err("文档文件或父目录类型不正确。".into());
                }
            }
        }
        for (relative, body) in documents {
            let path = root.join(relative);
            check_path(&path)?;
            if path.exists() {
                continue;
            }
            fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
            write_new(
                &path,
                body.as_str()
                    .ok_or("项目文档格式无效。")?
                    .replace("__MIXCAT_PROJECT_NAME__", name)
                    .as_bytes(),
            )?;
        }
    }
    let mode = if demo { "demo" } else { default_mode };
    state["project"] = json!({"id":id()?,"name":name,"root":root,"status":"idle","mode":mode,"updatedAt":now()});
    if let Some(template) = command.get("template").filter(|_| !demo) {
        state["project"]["template"] = template.clone();
    }
    for field in [
        "tasks",
        "handoffs",
        "activities",
        "conversation",
        "messages",
        "workflowReceipts",
        "humanReviews",
    ] {
        state[field] = json!([]);
    }
    state["runId"] = Value::Null;
    state["maxSteps"] = json!(12);
    Ok(state)
}

pub fn register(
    root: &Path,
    command: &Value,
    unavailable: bool,
    default_mode: &str,
) -> Result<(ProjectStore, bool), String> {
    let ignore = root.join(".mixcat/.gitignore");
    check_path(&ignore)?;
    fs::create_dir_all(root.join(".mixcat")).map_err(|e| e.to_string())?;
    if let Some(mut file) = checked_file(&ignore, false)? {
        let mut text = String::new();
        file.read_to_string(&mut text).map_err(|e| e.to_string())?;
        if text.trim_end().lines().last().map(str::trim) != Some("*") {
            let end = if text.is_empty() || text.ends_with('\n') {
                "*\n"
            } else {
                "\n*\n"
            };
            OpenOptions::new()
                .append(true)
                .open(&ignore)
                .and_then(|mut f| f.write_all(end.as_bytes()))
                .map_err(|e| e.to_string())?;
        }
    } else {
        write_new(&ignore, b"*\n")?;
    }
    if unavailable {
        let store = ProjectStore::open(root).map_err(|e| e.to_string())?;
        return Ok((store, false));
    }
    ProjectStore::register(root, || initialize(root, command, default_mode))
        .map_err(|e| e.to_string())
}

pub fn catalog(workbench: &Path) -> Result<Vec<PathBuf>, String> {
    let path = workbench.join(".runtime/client/projects.json");
    Ok(match checked_file(&path, false)? {
        Some(file) => serde_json::from_reader(file).map_err(|_| "项目索引格式损坏。")?,
        None => Vec::new(),
    })
}

pub fn write_catalog(workbench: &Path, root: &Path) -> Result<(), String> {
    let mut paths = catalog(workbench)?;
    if paths.iter().any(|p| same_root(p, root)) {
        return Ok(());
    }
    paths.push(root.into());
    save_catalog(workbench, &paths)
}

pub fn remove_registration(workbench: &Path, root: &Path) -> Result<(), String> {
    let mut paths = catalog(workbench)?;
    if !paths.iter().any(|p| same_root(p, root)) {
        return Err("项目索引已发生变化，请重新核对。".into());
    }
    paths.retain(|p| !same_root(p, root));
    save_catalog(workbench, &paths)
}

fn save_catalog(workbench: &Path, paths: &[PathBuf]) -> Result<(), String> {
    let path = workbench.join(".runtime/client/projects.json");
    let body = serde_json::to_vec_pretty(&paths).map_err(|e| e.to_string())?;
    let temporary = path.with_extension(format!("{}.tmp", id()?));
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    write_new(&temporary, &body)?;
    check_path(&path)?;
    if let Err(error) = fs::rename(&temporary, &path) {
        let _ = fs::remove_file(temporary);
        return Err(error.to_string());
    }
    Ok(())
}

pub fn same_root(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}
