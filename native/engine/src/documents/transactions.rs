use super::*;
use std::{fs::OpenOptions, io::Write};

const DELETE_CLEANUP: &str = "删除记录已提交，原文件仍待清理。请关闭占用文件的程序后重试。";

fn state_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    inside(root, &Path::new(".mixcat/state").join(name))
}
fn transaction_path(root: &Path) -> Result<PathBuf, String> {
    state_path(root, "document-transaction.json")
}
fn transaction_update_path(root: &Path) -> Result<PathBuf, String> {
    state_path(root, "document-transaction.tmp")
}
fn pending_path(root: &Path) -> Result<PathBuf, String> {
    state_path(root, "document-pending.json")
}
fn transaction_file(root: &Path, id: &str, role: &str) -> Result<PathBuf, String> {
    state_path(root, &format!("document-transaction-{id}-{role}.md"))
}
fn uuid() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let text = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &text[..8],
        &text[8..12],
        &text[12..16],
        &text[16..20],
        &text[20..]
    ))
}
fn write_exclusive(path: &Path, bytes: &[u8]) -> Result<(), String> {
    check_links(path)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(io_error)?;
    file.write_all(bytes).map_err(io_error)?;
    file.sync_all().map_err(io_error)
}
fn write_metadata(path: &Path, temporary: &Path, value: &Value) -> Result<(), String> {
    write_exclusive(
        temporary,
        &serde_json::to_vec(value).map_err(|error| error.to_string())?,
    )?;
    let renamed = fs::rename(temporary, path).map_err(io_error);
    if temporary.exists() {
        fs::remove_file(temporary).map_err(io_error)?;
    }
    renamed
}
fn write_transaction(root: &Path, entry: &Value) -> Result<(), String> {
    write_metadata(
        &transaction_path(root)?,
        &transaction_update_path(root)?,
        entry,
    )
}
fn identity(stat: &FileStat) -> Value {
    json!({"device":stat.device,"inode":stat.inode})
}
fn matches_identity(stat: Option<&FileStat>, value: &Value) -> bool {
    stat.is_some_and(|stat| {
        stat.is_file
            && value["inode"]
                .as_str()
                .is_some_and(|inode| inode != "0" && inode == stat.inode)
            && value["device"] == stat.device
    })
}
fn io_error(error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::AlreadyExists {
        "EEXIST: 文档目标已存在，不能覆盖。".into()
    } else {
        error.to_string()
    }
}
fn link_or_move_exclusive(source: &Path, target: &Path) -> Result<bool, String> {
    match fs::hard_link(source, target) {
        Ok(()) => Ok(false),
        Err(error) => {
            #[cfg(windows)]
            {
                if matches!(
                    error.raw_os_error(),
                    Some(1 | 5 | 17 | 50 | 87 | 120 | 1314)
                ) {
                    use std::os::windows::ffi::OsStrExt;
                    let source = source
                        .as_os_str()
                        .encode_wide()
                        .chain(Some(0))
                        .collect::<Vec<_>>();
                    let target_wide = target
                        .as_os_str()
                        .encode_wide()
                        .chain(Some(0))
                        .collect::<Vec<_>>();
                    // Flags 0 preserve File.Move's no-replacement contract on volumes without hard links.
                    if unsafe {
                        windows_sys::Win32::Storage::FileSystem::MoveFileExW(
                            source.as_ptr(),
                            target_wide.as_ptr(),
                            0,
                        )
                    } != 0
                    {
                        return Ok(true);
                    }
                    if target.exists() {
                        return Err("EEXIST: 文档目标已存在，不能覆盖。".into());
                    }
                    return Err("无法将暂存文档发布到目标位置。".into());
                }
            }
            Err(io_error(error))
        }
    }
}
fn move_exclusive(source: &Path, target: &Path) -> Result<(), String> {
    if !link_or_move_exclusive(source, target)? {
        fs::remove_file(source).map_err(io_error)?;
    }
    Ok(())
}
fn finish_staging_link(staged: &Path, target: &Path, published: &Value) -> Result<(), String> {
    let original = file_stat(staged)?;
    let destination = file_stat(target)?;
    if matches_identity(original.as_ref(), published)
        && matches_identity(destination.as_ref(), published)
        && original.as_ref().is_some_and(|stat| stat.links == 2)
        && destination.as_ref().is_some_and(|stat| stat.links == 2)
    {
        fs::remove_file(staged).map_err(io_error)?;
    }
    Ok(())
}
fn published_identity_matches(target: &Path, published: &Value) -> Result<bool, String> {
    let stat = file_stat(target)?;
    Ok(matches_identity(stat.as_ref(), published)
        && stat.as_ref().is_some_and(|stat| stat.links == 1))
}
fn read_if_present(path: &Path) -> Result<Option<Value>, String> {
    if path.exists() {
        read_markdown(path, &path.to_string_lossy()).map(Some)
    } else {
        Ok(None)
    }
}
fn file_content_matches(path: &Path, hash: &str) -> bool {
    read_if_present(path)
        .ok()
        .flatten()
        .is_some_and(|file| file["hash"] == hash)
}
fn published_content_matches(path: &Path, published: &Value, hash: &str) -> Result<bool, String> {
    Ok(published_identity_matches(path, published)? && file_content_matches(path, hash))
}
fn remove_file(path: &Path) -> Result<(), String> {
    if let Some(stat) = file_stat(path)? {
        if !stat.is_file || stat.links != 1 {
            return Err("文档事务文件不是独立的普通文件。".into());
        }
        fs::remove_file(path).map_err(io_error)?;
    }
    Ok(())
}
struct TransactionPaths {
    source: PathBuf,
    target: PathBuf,
    original: PathBuf,
    staged: PathBuf,
}
fn transaction_paths(root: &Path, transaction: &Value) -> Result<TransactionPaths, String> {
    let text = |key| {
        transaction[key]
            .as_str()
            .ok_or_else(|| "文档事务记录无效。".to_owned())
    };
    Ok(TransactionPaths {
        source: resolve_document_path(root, text("source")?)?.0,
        target: resolve_document_path(root, text("target")?)?.0,
        original: transaction_file(root, text("id")?, "original")?,
        staged: transaction_file(root, text("id")?, "staged")?,
    })
}
fn carries_original(transaction: &Value) -> bool {
    !transaction["afterHash"].is_null() && transaction["beforeHash"] == transaction["afterHash"]
}
fn transaction_committed(state: &Value, transaction: &Value) -> bool {
    state["management"]["receipts"]
        .as_array()
        .is_some_and(|receipts| {
            receipts.iter().any(|receipt| {
                receipt["key"] == transaction["receiptKey"]
                    && receipt["receipt"]["itemId"] == transaction["itemId"]
            })
        })
}
fn identifier(value: &Value) -> bool {
    value.as_str().is_some_and(|value| {
        (1..=128).contains(&value.len())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}
fn storage_hash(value: &Value) -> bool {
    value.as_str().is_some_and(|value| {
        value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        _ => true,
    }
}
fn decimal(value: &Value, signed: bool) -> bool {
    value.as_str().is_some_and(|value| {
        let digits = if signed {
            value.strip_prefix('-').unwrap_or(value)
        } else {
            value
        };
        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}
fn valid_identity(value: &Value) -> bool {
    decimal(&value["device"], true) && decimal(&value["inode"], false)
}
fn read_transaction(root: &Path, state: &Value) -> Result<Value, String> {
    let entry: Value =
        serde_json::from_slice(&fs::read(transaction_path(root)?).map_err(io_error)?)
            .map_err(|error| error.to_string())?;
    if !entry["id"].as_str().is_some_and(|id| {
        id.len() == 36
            && id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
    }) || entry["projectId"] != state["project"]["id"]
        || !entry["receiptKey"].is_string()
        || !identifier(&entry["itemId"])
        || entry.get("beforeHash").is_none()
        || !entry["beforeHash"].is_null() && !storage_hash(&entry["beforeHash"])
        || entry.get("afterHash").is_none()
        || !entry["afterHash"].is_null() && !storage_hash(&entry["afterHash"])
        || entry["beforeHash"].is_null() && entry["afterHash"].is_null()
        || truthy(&entry["published"]) && !valid_identity(&entry["published"])
    {
        return Err("文档事务记录无效。".into());
    }
    let item = state["management"]["items"]
        .as_array()
        .and_then(|items| items.iter().find(|item| item["id"] == entry["itemId"]));
    let committed = transaction_committed(state, &entry);
    if (committed || !entry["beforeHash"].is_null())
        && !item.is_some_and(|item| {
            item["kind"] == "document"
                && item["path"] == entry[if committed { "target" } else { "source" }]
                && truthy(&item["deletedAt"]) == (committed && entry["afterHash"].is_null())
        })
    {
        return Err("文档事务与当前管理对象不符。".into());
    }
    if committed
        && !entry["afterHash"].is_null()
        && item.is_none_or(|item| item["fileHash"] != entry["afterHash"])
    {
        return Err("文档事务与提交的文件版本不符。".into());
    }
    Ok(entry)
}
fn can_confirm_committed(root: &Path, transaction: &Value) -> Result<bool, String> {
    let paths = transaction_paths(root, transaction)?;
    if transaction["afterHash"].is_null() {
        Ok(file_stat(&paths.original)?.is_none() && file_stat(&paths.staged)?.is_none())
    } else {
        Ok(file_content_matches(
            &paths.target,
            transaction["afterHash"]
                .as_str()
                .ok_or("文档事务记录无效。")?,
        ))
    }
}
fn committed_cleanup_error(transaction: &Value) -> String {
    if transaction["afterHash"].is_null() {
        DELETE_CLEANUP.into()
    } else {
        "保存记录已提交，文档文件仍需核对。请检查文件后重试。".into()
    }
}
fn cleanup_transaction(root: &Path, transaction: &Value, committed: bool) -> Result<(), String> {
    let paths = transaction_paths(root, transaction)?;
    if committed {
        if carries_original(transaction) {
            finish_staging_link(&paths.original, &paths.target, &transaction["published"])?;
        }
        if paths.original.exists()
            && read_markdown(&paths.original, &paths.original.to_string_lossy())?["hash"]
                != transaction["beforeHash"]
        {
            return Err("原文件在操作期间被外部修改。".into());
        }
        remove_file(&paths.original)?;
    }
    remove_file(&paths.staged)?;
    remove_file(&transaction_path(root)?)
}
fn rollback_transaction(root: &Path, transaction: &Value) -> Result<(), String> {
    let paths = transaction_paths(root, transaction)?;
    let target_stat = file_stat(&paths.target)?;
    if carries_original(transaction)
        && matches_identity(target_stat.as_ref(), &transaction["published"])
    {
        if matches_identity(
            file_stat(&paths.original)?.as_ref(),
            &transaction["published"],
        ) {
            finish_staging_link(&paths.target, &paths.original, &transaction["published"])?;
        } else if !paths.original.exists()
            && published_identity_matches(&paths.target, &transaction["published"])?
        {
            fs::rename(&paths.target, &paths.original).map_err(io_error)?;
        }
    } else if let Some(after) = transaction["afterHash"].as_str() {
        finish_staging_link(&paths.staged, &paths.target, &transaction["published"])?;
        if published_content_matches(&paths.target, &transaction["published"], after)? {
            fs::remove_file(&paths.target).map_err(io_error)?;
        }
    }
    if let Some(backup) = file_stat(&paths.original)? {
        if !backup.is_file {
            return Err("原文件已变化，请核对项目存储。".into());
        }
        finish_staging_link(&paths.original, &paths.source, &identity(&backup))?;
        if paths.original.exists() {
            move_exclusive(&paths.original, &paths.source)?;
        }
    }
    cleanup_transaction(root, transaction, false)
}
fn apply_transaction(root: &Path, transaction: &mut Value, body: &str) -> Result<(), String> {
    let paths = transaction_paths(root, transaction)?;
    if !transaction["afterHash"].is_null() && !carries_original(transaction) {
        write_exclusive(&paths.staged, body.as_bytes())?;
    }
    let before = read_if_present(&paths.source)?
        .map(|file| file["hash"].clone())
        .unwrap_or(Value::Null);
    if before != transaction["beforeHash"] {
        return Err("文档已被外部修改，本次操作发生冲突。".into());
    }
    if !transaction["afterHash"].is_null()
        && paths.source != paths.target
        && paths.target.exists()
        && !same_case_insensitive_entry(&paths.source, &paths.target)
    {
        return Err("目标文档文件已存在，不能覆盖。".into());
    }
    if !transaction["beforeHash"].is_null() {
        fs::rename(&paths.source, &paths.original).map_err(io_error)?;
        if read_markdown(&paths.original, &paths.source.to_string_lossy())?["hash"]
            != transaction["beforeHash"]
        {
            return Err("文档在操作期间被外部修改。".into());
        }
    }
    if transaction["afterHash"].is_null() {
        return Ok(());
    }
    let publish_from = if carries_original(transaction) {
        &paths.original
    } else {
        &paths.staged
    };
    if read_markdown(publish_from, &paths.target.to_string_lossy())?["hash"]
        != transaction["afterHash"]
    {
        return Err("暂存正文不完整，无法发布。".into());
    }
    transaction["published"] =
        identity(&file_stat(publish_from)?.ok_or("暂存正文不完整，无法发布。")?);
    write_transaction(root, transaction)?;
    let parent = paths.target.parent().ok_or("文档目标目录无效。")?;
    if parent != project_root(root)? {
        inside(root, parent)?;
        fs::create_dir_all(parent).map_err(io_error)?;
        inside(root, &canonical(parent)?)?;
    }
    if link_or_move_exclusive(publish_from, &paths.target)? {
        transaction["published"] =
            identity(&file_stat(&paths.target)?.ok_or("文档目标已变化，无法确认此次保存。")?);
        write_transaction(root, transaction)?;
    } else if !carries_original(transaction) {
        finish_staging_link(&paths.staged, &paths.target, &transaction["published"])?;
    }
    let stat = file_stat(&paths.target)?;
    if !stat.as_ref().is_some_and(|stat| stat.is_file)
        || !matches_identity(stat.as_ref(), &transaction["published"])
            && transaction["published"]["inode"] != "0"
        || hash(&fs::read(&paths.target).map_err(io_error)?) != transaction["afterHash"]
    {
        return Err("文档目标已变化，无法确认此次保存。".into());
    }
    Ok(())
}
pub fn has_pending(root: &Path) -> Result<bool, String> {
    Ok(transaction_path(root)?.exists()
        || transaction_update_path(root)?.exists()
        || pending_path(root)?.exists())
}
pub fn recover(root: &Path, state: &Value) -> Result<(), String> {
    let recovered = (|| -> Result<(), String> {
        remove_file(&transaction_update_path(root)?)?;
        if transaction_path(root)?.exists() {
            let transaction = read_transaction(root, state)?;
            if transaction_committed(state, &transaction) {
                cleanup_transaction(root, &transaction, true)?;
            } else {
                rollback_transaction(root, &transaction)?;
            }
        }
        if pending_path(root)?.exists() {
            reconcile_legacy_write(root, state)?;
        }
        Ok(())
    })();
    if let Err(error) = recovered {
        eprintln!("文档存储操作未能自动结束 {error}");
    }
    Ok(())
}
pub fn require_settled(root: &Path, state: &Value, key: &str) -> Result<(), String> {
    if !has_pending(root)? {
        return Ok(());
    }
    recover(root, state)?;
    if !has_pending(root)? {
        return Ok(());
    }
    if transaction_path(root)?.exists() {
        if let Ok(transaction) = read_transaction(root, state) {
            if transaction["receiptKey"] == key && transaction_committed(state, &transaction) {
                if can_confirm_committed(root, &transaction)? {
                    return Ok(());
                }
                return Err(committed_cleanup_error(&transaction));
            }
        }
    }
    Err("文档存储操作尚未结束，请核对项目文件和存储权限后重试。".into())
}
pub fn commit(
    root: &Path,
    _state: &Value,
    next: &Value,
    item_id: &str,
    change: &Value,
    commit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let body = change["body"].as_str().ok_or("文档正文必须是文本。")?;
    if body.len() as u64 > BODY_LIMIT {
        return Err("文档正文不能超过 256 KiB。".into());
    }
    if has_pending(root)? {
        return Err("文档存储操作尚未结束，请核对存储后重试。".into());
    }
    let mut transaction = json!({"id":uuid()?,"projectId":_state["project"]["id"],"itemId":item_id,"receiptKey":next["receipts"].as_array().and_then(|receipts| receipts.last()).and_then(|receipt| receipt["key"].as_str()).ok_or("文档提交回执缺失。")?,"source":change["path"],"target":change["target"],"beforeHash":change["before"]["hash"],"afterHash":if change["operation"] == "delete" { Value::Null } else { json!(hash(body.as_bytes())) }});
    if change["path"] == change["target"] && carries_original(&transaction) {
        if read_document(
            root,
            change["path"]
                .as_str()
                .ok_or("文档必须使用项目内部的相对路径。")?,
        )?["hash"]
            != transaction["beforeHash"]
        {
            return Err("文档已被外部修改，保存发生冲突。".into());
        }
        return commit();
    }
    write_transaction(root, &transaction)?;
    if let Err(error) = apply_transaction(root, &mut transaction, body).and_then(|_| commit()) {
        if !transaction_committed(_state, &transaction) {
            if let Err(rollback) = rollback_transaction(root, &transaction) {
                return Err(format!(
                    "Error: {error}。无法撤回文档操作：Error: {rollback}"
                ));
            }
        }
        return Err(error);
    }
    if let Err(error) = cleanup_transaction(root, &transaction, true) {
        if !can_confirm_committed(root, &transaction)? {
            return Err(committed_cleanup_error(&transaction));
        }
        eprintln!("文档已提交，事务清理尚未完成 {error}");
    }
    Ok(())
}

fn legacy_trash_path(root: &Path, item_id: &Value) -> Result<PathBuf, String> {
    if !identifier(item_id) {
        return Err("文档回收标识不正确。".into());
    }
    inside(
        root,
        &Path::new(".mixcat/document-trash").join(format!("{}.md", item_id.as_str().unwrap())),
    )
}
fn legacy_file(root: &Path, id: &str, role: &str) -> Result<PathBuf, String> {
    state_path(root, &format!("document-{id}-{role}.md"))
}
fn legacy_rollback_path(root: &Path, id: &str, role: &str) -> Result<PathBuf, String> {
    state_path(root, &format!("document-legacy-{id}-{role}.md"))
}
fn legacy_discovery_path(root: &Path) -> Result<PathBuf, String> {
    state_path(root, "document-legacy-discovery.json")
}
pub fn read_legacy_discovery_exclusions(root: &Path) -> Result<Value, String> {
    let path = legacy_discovery_path(root)?;
    if !path.exists() {
        return Ok(json!([]));
    }
    let entries: Value = serde_json::from_slice(&fs::read(path).map_err(io_error)?)
        .map_err(|error| error.to_string())?;
    let mut result: Vec<Value> = Vec::new();
    for entry in entries.as_array().ok_or("旧版文档发现记录无效。")? {
        let path = entry["path"]
            .as_str()
            .ok_or("旧版文档发现记录无效。")?
            .to_lowercase();
        if let Some(existing) = result.iter_mut().find(|entry| {
            entry["path"]
                .as_str()
                .is_some_and(|value| value.to_lowercase() == path)
        }) {
            *existing = entry.clone();
        } else {
            result.push(entry.clone());
        }
    }
    Ok(json!(result))
}
pub fn suppress_legacy_discovery(
    root: &Path,
    path: &str,
    hash: &str,
    exclusions: &Value,
) -> Result<bool, String> {
    let entry = exclusions
        .as_array()
        .ok_or("旧版文档发现记录无效。")?
        .iter()
        .rev()
        .find(|entry| {
            entry["path"]
                .as_str()
                .is_some_and(|value| value.to_lowercase() == path.to_lowercase())
        });
    let Some(entry) = entry.filter(|entry| entry["hash"] == hash) else {
        return Ok(false);
    };
    let file = file_stat(&resolve_document_path(root, path)?.0)?;
    if entry["identity"]["inode"] == "0" {
        Ok(file.is_some_and(|file| file.is_file && file.device == entry["identity"]["device"]))
    } else {
        Ok(matches_identity(file.as_ref(), &entry["identity"]))
    }
}
fn record_legacy_discovery_exclusion(
    root: &Path,
    path: &str,
    source: &Path,
    hash: &str,
) -> Result<(), String> {
    let Some(file) =
        file_stat(source)?.filter(|file| file.is_file && file_content_matches(source, hash))
    else {
        return Ok(());
    };
    let mut entries = read_legacy_discovery_exclusions(root)?
        .as_array()
        .unwrap()
        .clone();
    let entry = json!({"path":path,"hash":hash,"identity":identity(&file)});
    if let Some(existing) = entries.iter_mut().find(|entry| {
        entry["path"]
            .as_str()
            .is_some_and(|value| value.to_lowercase() == path.to_lowercase())
    }) {
        *existing = entry;
    } else {
        entries.push(entry);
    }
    write_metadata(
        &legacy_discovery_path(root)?,
        &state_path(root, &format!("document-{}.tmp", uuid()?))?,
        &json!(entries),
    )?;
    eprintln!("旧版未提交的新文档缺少文件身份凭据，保留原路径并等待显式纳入或内容变化 {path}");
    Ok(())
}
fn legacy_pending(root: &Path) -> Result<Value, String> {
    let mut value: Value =
        serde_json::from_slice(&fs::read(pending_path(root)?).map_err(io_error)?)
            .map_err(|error| error.to_string())?;
    let revision = value["baseRevision"].as_f64();
    if !identifier(&value["id"])
        || !revision.is_some_and(|revision| {
            revision.fract() == 0.0 && revision.abs() <= 9_007_199_254_740_991.0
        })
        || value["next"]["revision"].as_f64() != revision.map(|revision| revision + 1.0)
        || !value["next"]["items"].is_array()
        || !value["next"]["receipts"].is_array()
        || !value["change"]["body"].is_string()
    {
        return Err("文档恢复记录格式损坏。".into());
    }
    if value["change"].get("operation").is_none() {
        if let Some(moving) = value["change"]["move"].as_bool() {
            value["change"]["operation"] = json!(if moving { "move" } else { "write" });
        }
    }
    let change = &value["change"];
    let operation = change["operation"].as_str().unwrap_or("");
    let body = change["body"].as_str().unwrap();
    let before = &change["before"];
    let before_matches = before["body"]
        .as_str()
        .is_some_and(|body| hash(body.as_bytes()) == before["hash"]);
    if ![
        "create_empty",
        "write",
        "move",
        "edit_move",
        "trash",
        "restore",
    ]
    .contains(&operation)
        || change.get("before").is_none()
        || operation == "create_empty"
            && (!before.is_null() || !body.is_empty() || change["path"] != change["target"])
        || operation == "write"
            && (change["path"] != change["target"] || !before.is_null() && !before_matches)
        || !["create_empty", "write"].contains(&operation)
            && (!truthy(before)
                || if operation == "edit_move" {
                    !before_matches
                } else {
                    hash(body.as_bytes()) != before["hash"]
                })
    {
        return Err("文档恢复记录的操作无效。".into());
    }
    let path = change["path"].as_str().ok_or("文档恢复记录的操作无效。")?;
    let target = change["target"]
        .as_str()
        .ok_or("文档恢复记录的操作无效。")?;
    if operation == "edit_move" && (path == target || posix_dirname(path) != posix_dirname(target))
    {
        return Err("文档改名恢复记录的路径无效。".into());
    }
    if truthy(&value["published"])
        && (!["create_empty", "edit_move"].contains(&operation)
            || !valid_identity(&value["published"]))
    {
        return Err("文档写入凭据无效。".into());
    }
    legacy_trash_path(root, &value["itemId"])?;
    resolve_document_path(root, path)?;
    resolve_document_path(root, target)?;
    let item = value["next"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == value["itemId"]);
    let receipt = value["next"]["receipts"].as_array().unwrap().last();
    if !item.is_some_and(|item| {
        item["kind"] == "document"
            && item["path"] == target
            && receipt.is_some_and(|receipt| {
                receipt["receipt"]["itemId"] == item["id"] && receipt["key"].is_string()
            })
    }) {
        return Err("文档恢复记录的对象或路径无效。".into());
    }
    Ok(value)
}
fn legacy_paths(root: &Path, entry: &Value) -> Result<(PathBuf, PathBuf), String> {
    let change = &entry["change"];
    let source = if change["operation"] == "restore" {
        legacy_trash_path(root, &entry["itemId"])?
    } else {
        resolve_document_path(
            root,
            change["path"].as_str().ok_or("文档恢复记录的操作无效。")?,
        )?
        .0
    };
    let target = if change["operation"] == "trash" {
        legacy_trash_path(root, &entry["itemId"])?
    } else {
        resolve_document_path(
            root,
            change["target"]
                .as_str()
                .ok_or("文档恢复记录的操作无效。")?,
        )?
        .0
    };
    Ok((source, target))
}
fn title_only_rename(entry: &Value) -> bool {
    entry["change"]["operation"] == "edit_move"
        && entry["change"]["body"]
            .as_str()
            .is_some_and(|body| hash(body.as_bytes()) == entry["change"]["before"]["hash"])
}
fn copy_exclusive(source: &Path, target: &Path) -> Result<(), String> {
    let mut source = File::open(source).map_err(io_error)?;
    let mut target = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(io_error)?;
    std::io::copy(&mut source, &mut target).map_err(io_error)?;
    Ok(())
}
fn withdraw_document(root: &Path, entry: &Value, target: &Path) -> Result<(), String> {
    let id = entry["id"].as_str().unwrap();
    let staged = legacy_file(
        root,
        id,
        if title_only_rename(entry) {
            "original"
        } else {
            "staged"
        },
    )?;
    let withdrawn = legacy_file(root, id, "withdrawn")?;
    let matches = |path: &Path| -> Result<bool, String> {
        if title_only_rename(entry) {
            published_identity_matches(path, &entry["published"])
        } else {
            published_content_matches(
                path,
                &entry["published"],
                &hash(entry["change"]["body"].as_str().unwrap().as_bytes()),
            )
        }
    };
    finish_staging_link(&staged, target, &entry["published"])?;
    if !withdrawn.exists() && matches(target)? {
        fs::rename(target, &withdrawn).map_err(io_error)?;
    }
    if withdrawn.exists() && !matches(&withdrawn)? && !target.exists() {
        if let Err(error) = copy_exclusive(&withdrawn, target) {
            if !error.starts_with("EEXIST:") {
                return Err(error);
            }
        }
    }
    Ok(())
}
fn cancel_title_change(
    root: &Path,
    entry: &Value,
    source: &Path,
    target: &Path,
) -> Result<(), String> {
    withdraw_document(root, entry, target)?;
    let id = entry["id"].as_str().unwrap();
    let original = legacy_file(root, id, "original")?;
    let withdrawn = legacy_file(root, id, "withdrawn")?;
    let backup = if title_only_rename(entry)
        && !original.exists()
        && published_identity_matches(&withdrawn, &entry["published"])?
    {
        withdrawn
    } else {
        original
    };
    if !backup.exists() || source.exists() {
        return Ok(());
    }
    if !file_stat(&backup)?.is_some_and(|stat| stat.is_file && stat.links == 1) {
        return Err("改名前的文档不是普通文件，无法恢复。".into());
    }
    if let Err(error) = copy_exclusive(&backup, source) {
        if !error.starts_with("EEXIST:") {
            return Err(error);
        }
    }
    Ok(())
}
fn rollback_legacy_content(root: &Path, entry: &Value, source: &Path) -> Result<(), String> {
    let change = &entry["change"];
    let before = &change["before"];
    let pending_hash = hash(change["body"].as_str().unwrap().as_bytes());
    if before.is_null() {
        return record_legacy_discovery_exclusion(
            root,
            change["path"].as_str().unwrap(),
            source,
            &pending_hash,
        );
    }
    if before["hash"] == pending_hash {
        return Ok(());
    }
    let id = entry["id"].as_str().unwrap();
    let staged = legacy_rollback_path(root, id, "staged")?;
    let withdrawn = legacy_rollback_path(root, id, "withdrawn")?;
    if let Some(stat) = file_stat(&staged)? {
        finish_staging_link(&staged, source, &identity(&stat))?;
    }
    let current = file_stat(source)?;
    let has_withdrawn = withdrawn.exists();
    if if current.is_some() {
        has_withdrawn || !file_content_matches(source, &pending_hash)
    } else {
        !has_withdrawn
    } {
        remove_file(&staged)?;
        return Ok(());
    }
    if current.is_some() {
        fs::rename(source, &withdrawn).map_err(io_error)?;
    }
    if !file_content_matches(&withdrawn, &pending_hash) {
        if !file_stat(&withdrawn)?.is_some_and(|stat| stat.is_file) {
            return Err("旧版操作中的原文件已变化，请核对项目存储。".into());
        }
        move_exclusive(&withdrawn, source)?;
        remove_file(&staged)?;
        return Ok(());
    }
    if !file_content_matches(&staged, before["hash"].as_str().unwrap()) {
        remove_file(&staged)?;
        write_exclusive(&staged, before["body"].as_str().unwrap().as_bytes())?;
    }
    if let Err(error) = move_exclusive(&staged, source) {
        if !error.starts_with("EEXIST:") {
            return Err(error);
        }
        remove_file(&staged)?;
    }
    if file_content_matches(&withdrawn, &pending_hash) {
        remove_file(&withdrawn)?;
    }
    Ok(())
}
fn reconcile_legacy_write(root: &Path, state: &Value) -> Result<(), String> {
    // Invalid legacy bytes are archived verbatim; recovery never guesses their file operation.
    if let Ok(entry) = legacy_pending(root) {
        let receipt_key = entry["next"]["receipts"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["key"]
            .clone();
        let committed = state["management"]["receipts"]
            .as_array()
            .is_some_and(|receipts| {
                receipts.iter().any(|receipt| {
                    receipt["key"] == receipt_key && receipt["receipt"]["itemId"] == entry["itemId"]
                })
            });
        if entry["projectId"] == state["project"]["id"] && !committed {
            if state["management"]["revision"].as_f64().unwrap_or(0.0)
                != entry["baseRevision"].as_f64().unwrap()
            {
                return Err("旧版文档操作与当前管理版本冲突。".into());
            }
            let change = &entry["change"];
            let (source, target) = legacy_paths(root, &entry)?;
            let current = state["management"]["items"]
                .as_array()
                .and_then(|items| items.iter().find(|item| item["id"] == entry["itemId"]));
            if !change["before"].is_null()
                && !current.is_some_and(|item| {
                    item["kind"] == "document"
                        && item["path"] == change["path"]
                        && truthy(&item["deletedAt"]) == (change["operation"] == "restore")
                })
            {
                return Err("旧版文档操作与当前文档不符。".into());
            }
            match change["operation"].as_str().unwrap() {
                "write" => rollback_legacy_content(root, &entry, &source)?,
                "create_empty" => withdraw_document(root, &entry, &target)?,
                "edit_move" => cancel_title_change(root, &entry, &source, &target)?,
                _ => {
                    if !source.exists() {
                        if read_if_present(&target)?
                            .map(|file| file["hash"].clone())
                            .unwrap_or(Value::Null)
                            != change["before"]["hash"]
                        {
                            return Err("文件在旧版操作后发生变化，不能自动撤回。".into());
                        }
                        move_exclusive(&target, &source)?;
                    }
                }
            }
        }
    }
    fs::rename(
        pending_path(root)?,
        state_path(root, &format!("document-legacy-{}.json", uuid()?))?,
    )
    .map_err(io_error)
}
