use crate::paths::{check_path, check_root};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LegacyProjectSeed {
    pub id: Option<String>,
    pub name: String,
    pub template: Option<String>,
}

fn exists_no_follow(path: &Path) -> Result<bool, String> {
    check_path(path)?;
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn ensure_no_deletion_fence(root: &Path) -> Result<(), String> {
    for directory in root.ancestors() {
        let marker = directory.join(".mixcat/state/project-deletion.lock");
        match fs::symlink_metadata(&marker) {
            Ok(_) => {
                return Err("此目录或其上级目录已有确认的永久删除操作。".into());
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

fn is_valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.contains('\0')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn sanitize_project_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let units: Vec<u16> = trimmed.encode_utf16().take(100).collect();
    let bounded = String::from_utf16_lossy(&units).trim().to_owned();
    (!bounded.is_empty()).then_some(bounded)
}

fn fallback_project_name(root: &Path) -> String {
    root.file_name()
        .map(|name| name.to_string_lossy())
        .and_then(|name| sanitize_project_name(&name))
        .unwrap_or_else(|| "未命名项目".to_owned())
}

fn is_legacy_state_db_entry(file_name: &str, prefix: &str) -> bool {
    file_name == prefix
        || file_name
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('-') || rest.starts_with('.'))
}

fn has_legacy_workflow_files(state_dir: &Path) -> Result<bool, String> {
    if !exists_no_follow(state_dir)? {
        return Ok(false);
    }
    let meta = fs::symlink_metadata(state_dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(state_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if is_legacy_state_db_entry(&name, "workflow.sqlite") {
            check_path(&entry.path())?;
            return Ok(true);
        }
    }
    Ok(false)
}

fn read_sqlite_copy_query<T>(
    source: &Path,
    project_root: &Path,
    query: impl FnOnce(&Connection) -> Option<T>,
) -> Result<Option<T>, String> {
    crate::files::database_paths(source, false)?;
    let Some(_) = crate::files::checked_file(source, false)? else {
        return Ok(None);
    };
    let scratch_parent = project_root.join(".mixcat/read-snapshots");
    check_path(&scratch_parent)?;
    fs::create_dir_all(&scratch_parent).map_err(|e| e.to_string())?;
    check_path(&scratch_parent)?;

    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let scratch_dir = scratch_parent.join(
        random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>(),
    );
    fs::create_dir(&scratch_dir).map_err(|e| e.to_string())?;

    let copied_db = scratch_dir.join("inspect.sqlite");
    let copy_result = (|| -> Option<T> {
        let main_bytes = fs::read(source).ok()?;
        fs::write(&copied_db, main_bytes).ok()?;
        let wal_source = PathBuf::from(format!("{}-wal", source.display()));
        if exists_no_follow(&wal_source).ok()? {
            if let Ok(wal_bytes) = fs::read(&wal_source) {
                let _ = fs::write(
                    PathBuf::from(format!("{}-wal", copied_db.display())),
                    wal_bytes,
                );
            }
        }
        let db = Connection::open_with_flags(&copied_db, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        query(&db)
    })();

    let _ = remove_tree_no_follow(&scratch_dir);
    Ok(copy_result)
}

fn extract_legacy_workflow_metadata(
    workflow_db: &Path,
    project_root: &Path,
) -> Result<(Option<String>, Option<String>, Option<String>), String> {
    if !exists_no_follow(workflow_db)? {
        return Ok((None, None, None));
    }
    crate::files::database_paths(workflow_db, false)?;
    let raw_body = match crate::storage::read_project(workflow_db, project_root) {
        Ok((_, body)) => Some(body),
        Err(_) => read_sqlite_copy_query(workflow_db, project_root, |db| {
            db.query_row("SELECT body FROM project_state WHERE id=1", [], |row| {
                row.get::<_, String>(0)
            })
            .ok()
        })?,
    };
    let Some(body) = raw_body else {
        return Ok((None, None, None));
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return Ok((None, None, None));
    };
    let Some(project) = parsed.get("project").and_then(Value::as_object) else {
        return Ok((None, None, None));
    };
    let id = project
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| is_valid_id(id))
        .map(str::to_owned);
    let name = project
        .get("name")
        .and_then(Value::as_str)
        .and_then(sanitize_project_name);
    let template = project
        .get("template")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|tpl| !tpl.is_empty())
        .map(str::to_owned);
    Ok((id, name, template))
}

fn extract_comfy_store_project_id(
    comfy_db: &Path,
    project_root: &Path,
) -> Result<Option<String>, String> {
    read_sqlite_copy_query(comfy_db, project_root, |db| {
        db.query_row("SELECT project_id FROM metadata WHERE id=1", [], |row| {
            row.get::<_, String>(0)
        })
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|id| is_valid_id(id))
    })
}

fn remove_tree_no_follow(path: &Path) -> Result<(), String> {
    check_path(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    if metadata.is_dir() {
        for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            remove_tree_no_follow(&entry.path())?;
        }
        fs::remove_dir(path).map_err(|e| e.to_string())
    } else {
        fs::remove_file(path).map_err(|e| e.to_string())
    }
}

#[allow(dead_code)]
pub fn cleanup_legacy_if_needed(root: &Path) -> Result<Option<LegacyProjectSeed>, String> {
    check_root(root)?;
    ensure_no_deletion_fence(root)?;

    let project_db = root.join(crate::state::PROJECT_STATE_FILE);
    if exists_no_follow(&project_db)? {
        return Ok(None);
    }

    let mixcat_dir = root.join(".mixcat");
    if !exists_no_follow(&mixcat_dir)? {
        return Ok(None);
    }

    let state_dir = mixcat_dir.join("state");
    let items_dir = mixcat_dir.join("items");
    let comfy_db = mixcat_dir.join("comfy/state.sqlite");
    let has_comfy_db = exists_no_follow(&comfy_db)?;
    let has_legacy =
        has_legacy_workflow_files(&state_dir)? || exists_no_follow(&items_dir)? || has_comfy_db;
    if !has_legacy {
        return Ok(None);
    }

    let workflow_db = state_dir.join("workflow.sqlite");

    let (extracted_id, extracted_name, extracted_template) =
        extract_legacy_workflow_metadata(&workflow_db, root)?;
    let is_comfy = extracted_template.as_deref() == Some("comfyui") || has_comfy_db;

    let preserved_id = if is_comfy {
        match extracted_id {
            Some(id) => Some(id),
            None if has_comfy_db => extract_comfy_store_project_id(&comfy_db, root)?,
            None => None,
        }
    } else {
        None
    };

    let name = extracted_name.unwrap_or_else(|| fallback_project_name(root));
    let template = is_comfy.then(|| "comfyui".to_owned());

    if exists_no_follow(&state_dir)?
        && fs::symlink_metadata(&state_dir)
            .map_err(|e| e.to_string())?
            .is_dir()
    {
        for entry in fs::read_dir(&state_dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let file_name = entry.file_name();
            let file_name = file_name.to_string_lossy();
            if is_legacy_state_db_entry(&file_name, "workflow.sqlite")
                || is_legacy_state_db_entry(&file_name, "writer.sqlite")
            {
                remove_tree_no_follow(&entry.path())?;
            }
        }
    }

    for legacy_subdir in ["read-snapshots", "attachments", "items"] {
        remove_tree_no_follow(&mixcat_dir.join(legacy_subdir))?;
    }

    Ok(Some(LegacyProjectSeed {
        id: preserved_id,
        name,
        template,
    }))
}
