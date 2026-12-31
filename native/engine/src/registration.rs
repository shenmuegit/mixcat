use crate::{
    files::checked_file,
    paths::{check_path, check_root},
    workflow::now,
};
use mixcat_engine::store::ProjectStore;
use serde_json::Value;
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
        .map(crate::session_model::js_trim)
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "项目名称不能为空，且不能超过 100 个字符。".into())
}

pub fn directory(_workbench: &Path, command: &Value) -> Result<PathBuf, String> {
    if command
        .get("template")
        .is_some_and(|tpl| !tpl.is_null() && tpl.as_str() != Some("comfyui"))
    {
        return Err("项目模板不正确。".into());
    }
    let path = PathBuf::from(command["root"].as_str().unwrap_or_default());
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
    name(&command["name"])?;
    Ok(actual)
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

pub fn ensure_gitignore(root: &Path) -> Result<(), String> {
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
    Ok(())
}

fn discover_initial_documents(store: &mut ProjectStore) -> Result<(), String> {
    let mut candidate = store.candidate();
    if crate::documents::discover(&mut candidate)? {
        store.commit(candidate).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn upgrade_legacy_if_needed(
    root: &Path,
    default_mode: &str,
) -> Result<Option<ProjectStore>, String> {
    let Some(seed) = crate::legacy_cleanup::cleanup_legacy_if_needed(root)? else {
        return Ok(None);
    };
    ensure_gitignore(root)?;
    let project_id = match seed.id {
        Some(existing_id) => existing_id,
        None => id()?,
    };
    let project_name = seed.name;
    let comfy = seed.template.as_deref() == Some("comfyui");
    let (mut store, _) = ProjectStore::register(root, || {
        Ok(crate::state::initial_project_state(
            root,
            project_id,
            project_name,
            default_mode,
            comfy,
            &now(),
        ))
    })
    .map_err(|e| e.to_string())?;
    discover_initial_documents(&mut store)?;
    Ok(Some(store))
}

fn initialize(root: &Path, command: &Value, default_mode: &str) -> Result<Value, String> {
    let project_name = name(&command["name"])?;
    let comfy = command.get("template").and_then(Value::as_str) == Some("comfyui");
    Ok(crate::state::initial_project_state(
        root,
        id()?,
        project_name.to_owned(),
        default_mode,
        comfy,
        &now(),
    ))
}

pub fn register(
    root: &Path,
    command: &Value,
    unavailable: bool,
    default_mode: &str,
) -> Result<(ProjectStore, bool), String> {
    if let Some(store) = upgrade_legacy_if_needed(root, default_mode)? {
        return Ok((store, true));
    }
    ensure_gitignore(root)?;
    if unavailable {
        let store = ProjectStore::open(root).map_err(|e| e.to_string())?;
        return Ok((store, false));
    }
    let (mut store, created) =
        ProjectStore::register(root, || initialize(root, command, default_mode))
            .map_err(|e| e.to_string())?;
    if created {
        discover_initial_documents(&mut store)?;
    }
    Ok((store, created))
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
