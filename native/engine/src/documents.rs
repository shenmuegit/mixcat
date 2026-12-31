use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, Metadata},
    io::Read,
    path::{Path, PathBuf},
};

const BODY_LIMIT: u64 = 262144;
const INVALID_FILE: &str = "文档必须是无链接的普通文件。";
pub const UNTITLED_DOCUMENT: &str = "未命名";

fn linked(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}
fn check_links(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if fs::symlink_metadata(ancestor).is_ok_and(|meta| linked(&meta)) {
            return Err(format!(
                "目录不能经过符号链接或目录联接：{}",
                ancestor.display()
            ));
        }
    }
    Ok(())
}
fn canonical(path: &Path) -> Result<PathBuf, String> {
    let actual = fs::canonicalize(path).map_err(|error| error.to_string())?;
    #[cfg(windows)]
    {
        return Ok(PathBuf::from(
            actual
                .to_string_lossy()
                .strip_prefix("\\\\?\\")
                .unwrap_or(&actual.to_string_lossy()),
        ));
    }
    #[cfg(not(windows))]
    {
        Ok(actual)
    }
}
fn project_root(root: &Path) -> Result<PathBuf, String> {
    crate::paths::check_root(root)?;
    check_links(root)?;
    let actual = canonical(root)?;
    if actual.to_string_lossy().to_lowercase().starts_with("c:") || !actual.is_dir() {
        return Err("项目目录不可用。".into());
    }
    Ok(actual)
}
fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = project_root(root)?;
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    };
    let relative = absolute
        .strip_prefix(&root)
        .map_err(|_| "工作数据必须放在所属项目内部。")?;
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    check_links(&absolute)?;
    Ok(absolute)
}
#[derive(Clone, Debug)]
struct FileStat {
    is_file: bool,
    links: u64,
    device: String,
    inode: String,
}
fn file_stat(path: &Path) -> Result<Option<FileStat>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_file() || linked(&metadata) {
        return Ok(Some(FileStat {
            is_file: false,
            links: 0,
            device: "0".into(),
            inode: "0".into(),
        }));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(Some(FileStat {
            is_file: true,
            links: metadata.nlink(),
            device: metadata.dev().to_string(),
            inode: metadata.ino().to_string(),
        }))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let file = fs::OpenOptions::new()
            .read(true)
            .access_mode(0)
            .share_mode(7)
            .open(path)
            .map_err(|error| error.to_string())?;
        let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        // The owned file keeps the handle valid until the identity query completes.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), information.as_mut_ptr()) }
            == 0
        {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let information = unsafe { information.assume_init() };
        Ok(Some(FileStat {
            is_file: true,
            links: information.nNumberOfLinks.into(),
            device: information.dwVolumeSerialNumber.to_string(),
            inode: ((u64::from(information.nFileIndexHigh) << 32)
                | u64::from(information.nFileIndexLow))
            .to_string(),
        }))
    }
}
fn reserved_name(name: &str) -> bool {
    let name = name.split('.').next().unwrap_or("").to_lowercase();
    if [
        "con", "con$", "conin", "conin$", "conout", "conout$", "prn", "aux", "nul",
    ]
    .contains(&name.as_str())
    {
        return true;
    }
    ["com", "lpt"].iter().any(|prefix| {
        name.strip_prefix(prefix).is_some_and(|tail| {
            tail.chars().count() == 1
                && tail
                    .chars()
                    .all(|c| c.is_ascii_digit() || ['¹', '²', '³'].contains(&c))
        })
    })
}
fn js_space(c: char) -> bool {
    c.is_whitespace() && c != '\u{0085}' || c == '\u{feff}'
}
fn markdown(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}
fn resolve_document_path(root: &Path, value: &str) -> Result<(PathBuf, String), String> {
    let drive = value.as_bytes().get(0).is_some_and(u8::is_ascii_alphabetic)
        && value.as_bytes().get(1) == Some(&b':');
    if value.trim_matches(js_space).is_empty()
        || value.contains('\0')
        || Path::new(value).is_absolute()
        || value.starts_with(['\\', '/'])
        || drive
    {
        return Err("文档必须使用项目内部的相对路径。".into());
    }
    let normalized = value.replace('\\', "/");
    let parts = normalized.split('/').collect::<Vec<_>>();
    if parts.iter().any(|part| {
        part.is_empty()
            || [".", ".."].contains(part)
            || part.ends_with(['.', ' '])
            || [".git", ".mixcat", ".runtime"].contains(&part.to_lowercase().as_str())
            || part
                .chars()
                .any(|c| c <= '\u{001f}' || "<>:\"|?*".contains(c))
            || reserved_name(part)
    }) {
        return Err("文档路径包含保留目录或不安全路径。".into());
    }
    if !markdown(value) {
        return Err("文档须为 Markdown 文件。".into());
    }
    let absolute = inside(root, Path::new(&normalized))?;
    Ok((absolute, normalized))
}
pub fn document_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let (absolute, _) = resolve_document_path(root, path)?;
    if file_stat(&absolute)?.is_some_and(|stat| !stat.is_file || stat.links != 1) {
        return Err(INVALID_FILE.into());
    }
    Ok(absolute)
}
pub fn normalized_document_path(root: &Path, path: &Value) -> Result<String, String> {
    let value = path.as_str().ok_or("文档必须使用项目内部的相对路径。")?;
    document_path(root, value)?;
    Ok(value.replace('\\', "/"))
}
fn posix_dirname(path: &str) -> &str {
    path.rsplit_once('/').map_or(".", |(parent, _)| parent)
}
fn posix_basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or("")
}
pub fn available_document_path(
    root: &Path,
    title: &str,
    claimed: &[String],
    current: Option<&str>,
) -> Result<String, String> {
    let directory = current.map_or("docs", posix_dirname);
    let extension = current
        .and_then(|path| {
            path.rfind('.')
                .filter(|_| markdown(path))
                .map(|at| &path[at..])
        })
        .unwrap_or(".md");
    let parent = if directory == "." {
        project_root(root)?
    } else {
        inside(root, Path::new(directory))?
    };
    let current = current.map(|path| document_path(root, path)).transpose()?;
    let current_name = current
        .as_ref()
        .filter(|path| path.exists())
        .map(|path| {
            canonical(path).map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
        })
        .transpose()?;
    let mut occupied = HashSet::new();
    if parent.exists() {
        for entry in fs::read_dir(&parent).map_err(|error| error.to_string())? {
            let name = entry
                .map_err(|error| error.to_string())?
                .file_name()
                .to_string_lossy()
                .into_owned();
            if Some(&name) != current_name.as_ref() {
                occupied.insert(name.to_lowercase());
            }
        }
    }
    for path in claimed {
        if posix_dirname(path).to_lowercase() == directory.to_lowercase() {
            occupied.insert(posix_basename(path).to_lowercase());
        }
    }
    let markdown_names = occupied
        .iter()
        .filter(|name| markdown(name))
        .map(|name| name[..name.rfind('.').unwrap()].to_owned())
        .collect::<HashSet<_>>();
    let normalized = icu_normalizer::ComposingNormalizer::new_nfc().normalize(title);
    let mut clean = String::new();
    let mut replacing = false;
    for c in normalized.trim_matches(js_space).chars() {
        if c <= '\u{001f}' || "<>:\"/\\|?*".contains(c) {
            if !replacing {
                clean.push('-');
            }
            replacing = true;
        } else {
            clean.push(c);
            replacing = false;
        }
    }
    let clean = clean
        .trim_start_matches('.')
        .trim_end_matches(['.', ' '])
        .trim_matches(js_space);
    let mut stem = String::new();
    for c in clean.chars() {
        if stem.len() + c.len_utf8() > 220 {
            break;
        }
        stem.push(c);
    }
    stem = stem.trim_end_matches(['.', ' ']).to_owned();
    if stem.is_empty() {
        stem = UNTITLED_DOCUMENT.into();
    }
    if reserved_name(&stem) {
        stem.insert(0, '_');
    }
    for number in 1u64.. {
        let suffix = if number == 1 {
            String::new()
        } else {
            format!(" {number}")
        };
        let mut prefix = String::new();
        let mut units = 0;
        for c in stem.chars() {
            if units + c.len_utf16() > 200 - suffix.len() {
                break;
            }
            prefix.push(c);
            units += c.len_utf16();
        }
        let candidate = format!(
            "{}{suffix}",
            prefix.trim_end_matches(|c| c == '.' || js_space(c))
        );
        let name = format!("{candidate}{extension}");
        let absolute = parent.join(&name);
        if markdown_names.contains(&candidate.to_lowercase())
            || occupied.contains(&name.to_lowercase())
            || absolute.exists()
                && current.as_ref() != Some(&absolute)
                && !current
                    .as_ref()
                    .is_some_and(|source| same_case_insensitive_entry(source, &absolute))
        {
            continue;
        }
        let relative = if directory == "." {
            name
        } else {
            format!("{directory}/{name}")
        };
        document_path(root, &relative)?;
        return Ok(relative);
    }
    unreachable!()
}
fn read_markdown(target: &Path, label: &str) -> Result<Value, String> {
    let Some(stat) = file_stat(target)? else {
        return Err(format!("文档文件缺失：{label}"));
    };
    if !stat.is_file || stat.links != 1 {
        return Err(INVALID_FILE.into());
    }
    let mut file = File::open(target).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if metadata.len() > BODY_LIMIT {
        return Err("文档超过 256 KiB，请先拆分后纳入管理。".into());
    }
    let mut bytes = Vec::new();
    file.by_ref()
        .take(BODY_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > BODY_LIMIT {
        return Err("文档正文不能超过 256 KiB。".into());
    }
    let body = std::str::from_utf8(&bytes).map_err(|_| "文档必须是有效的 UTF-8 文本。")?;
    let modified: DateTime<Utc> = metadata
        .modified()
        .map_err(|error| error.to_string())?
        .into();
    // Node's Stats dates round the floating-point millisecond value before constructing Date.
    let millis = modified.timestamp() as f64 * 1000.0
        + modified.timestamp_subsec_nanos() as f64 / 1_000_000.0;
    let modified = DateTime::<Utc>::from_timestamp_millis((millis + 0.5).floor() as i64)
        .ok_or("文档修改时间无效。")?;
    Ok(
        json!({"body":body,"hash":hash(&bytes),"modifiedAt":modified.to_rfc3339_opts(SecondsFormat::Millis,true)}),
    )
}
pub fn read_document(root: &Path, path: &str) -> Result<Value, String> {
    read_markdown(&document_path(root, path)?, path)
}
pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn scan(root: &Path) -> Result<Value, String> {
    project_root(root)?;
    struct Scan {
        paths: Vec<String>,
        warnings: Vec<String>,
        entries: usize,
        stopped: bool,
    }
    impl Scan {
        fn warn(&mut self, message: String) {
            if self.warnings.len() < 100 {
                self.warnings.push(message);
            }
        }
        fn visit(&mut self, root: &Path, path: String, depth: usize) {
            if self.stopped {
                return;
            }
            if depth > 16 {
                self.warn(format!("{path}：目录超过 16 层，未完整扫描。"));
                return;
            }
            self.entries += 1;
            if self.entries > 5000 {
                self.warn("目录项超过 5,000，未完整扫描。".into());
                self.stopped = true;
                return;
            }
            if path == "docs"
                && fs::symlink_metadata(root.join(&path))
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            {
                return;
            }
            if let Err(error) = self.visit_entry(root, &path, depth) {
                self.warn(format!("{path}：无法扫描（{error}）。"));
            }
        }
        fn visit_entry(&mut self, root: &Path, path: &str, depth: usize) -> Result<(), String> {
            let absolute = root.join(path);
            let metadata = fs::symlink_metadata(&absolute).map_err(|error| error.to_string())?;
            if linked(&metadata) {
                self.warn(format!("{path}：跳过目录联接或符号链接。"));
                return Ok(());
            }
            inside(root, &absolute)?;
            if metadata.is_dir() {
                let mut names = fs::read_dir(&absolute)
                    .map_err(|error| error.to_string())?
                    .map(|entry| {
                        entry.map(|entry| entry.file_name().to_string_lossy().into_owned())
                    })
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|error| error.to_string())?;
                names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                for name in names {
                    if ![
                        ".git",
                        ".mixcat",
                        ".runtime",
                        "node_modules",
                        "vendor",
                        "dist",
                        "build",
                        "coverage",
                        ".next",
                        ".nuxt",
                        ".cache",
                    ]
                    .contains(&name.to_lowercase().as_str())
                    {
                        self.visit(root, format!("{path}/{name}"), depth + 1);
                    }
                }
            } else if metadata.is_file() && markdown(path) {
                if file_stat(&absolute)?.is_some_and(|stat| stat.links != 1) {
                    self.warn(format!("{path}：跳过硬链接。"));
                    return Ok(());
                }
                if self.paths.len() >= 1000 {
                    self.warn("Markdown 文件超过 1,000，未完整扫描。".into());
                    self.stopped = true;
                    return Ok(());
                }
                self.paths.push(path.into());
            }
            Ok(())
        }
    }
    let mut scan = Scan {
        paths: Vec::new(),
        warnings: Vec::new(),
        entries: 0,
        stopped: false,
    };
    scan.visit(&project_root(root)?, "docs".into(), 0);
    Ok(json!({"paths":scan.paths,"warnings":scan.warnings}))
}
pub fn discover(state: &mut Value) -> Result<bool, String> {
    if let Some(management) = crate::items::observe(state)? {
        state["management"] = management;
        return Ok(true);
    }
    Ok(false)
}
mod transactions;
pub use transactions::{
    commit, has_pending, read_legacy_discovery_exclusions, recover, require_settled,
    suppress_legacy_discovery,
};
pub fn same_case_insensitive_entry(source: &Path, target: &Path) -> bool {
    source != target
        && source.to_string_lossy().to_lowercase() == target.to_string_lossy().to_lowercase()
        && source.exists()
        && target.exists()
        && canonical(source).ok() == canonical(target).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/documents-fixtures")
            .join(format!(
                "documents-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        crate::paths::check_root(&path).unwrap();
        path
    }
    fn oracle(mode: &str, root: &Path) -> Value {
        crate::test_records::run("document", mode, root)
    }
    fn result(value: Result<Value, String>) -> Value {
        match value {
            Ok(value) => json!({"result":value}),
            Err(error) => json!({"error":error}),
        }
    }
    #[test]
    fn document_read_paths_names_and_discovery_match_typescript() {
        let root = fixture();
        let expected = oracle("basics", &root);
        for step in expected["paths"].as_array().unwrap() {
            let actual = result(normalized_document_path(&root, &step["path"]).map(Value::String));
            let wanted = if step.get("result").is_some() {
                json!({"result":step["result"]})
            } else {
                json!({"error":step["error"]})
            };
            assert_eq!(actual, wanted, "{}", step["path"]);
        }
        for step in expected["names"].as_array().unwrap() {
            let claimed = step["claimed"]
                .as_array()
                .unwrap()
                .iter()
                .map(|path| path.as_str().unwrap().to_owned())
                .collect::<Vec<_>>();
            assert_eq!(
                result(
                    available_document_path(
                        &root,
                        step["title"].as_str().unwrap(),
                        &claimed,
                        step["current"].as_str()
                    )
                    .map(Value::String)
                ),
                json!({"result":step["result"]})
            );
        }
        for step in expected["reads"].as_array().unwrap() {
            let wanted = if step.get("result").is_some() {
                json!({"result":step["result"]})
            } else {
                json!({"error":step["error"]})
            };
            assert_eq!(
                result(read_document(&root, step["path"].as_str().unwrap())),
                wanted
            );
        }
        assert_eq!(hash(b"abc"), expected["hash"]);
        assert_eq!(scan(&root).unwrap(), expected["scan"]);
    }

    fn document_files(root: &Path) -> Value {
        fn visit(root: &Path, path: &Path, files: &mut serde_json::Map<String, Value>) {
            if !path.exists() {
                return;
            }
            for entry in fs::read_dir(path).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    visit(root, &path, files);
                } else {
                    files.insert(
                        path.strip_prefix(root)
                            .unwrap()
                            .to_string_lossy()
                            .replace('\\', "/"),
                        json!(fs::read_to_string(&path).unwrap()),
                    );
                }
            }
        }
        let mut files = serde_json::Map::new();
        visit(root, &root.join("docs"), &mut files);
        Value::Object(files)
    }
    #[test]
    fn document_commits_and_storage_failure_rollbacks_match_typescript() {
        let fixture = fixture();
        let expected = oracle("commits", &fixture);
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let mut state = expected["initial"].clone();
        for step in expected["steps"].as_array().unwrap() {
            if let Some(body) = step["external"].as_str() {
                fs::write(root.join(step["change"]["target"].as_str().unwrap()), body).unwrap();
            }
            let saved = state.clone();
            let result = commit(
                root,
                &saved,
                &step["next"],
                "document-item",
                &step["change"],
                || {
                    if step["fail"] == true {
                        return Err("injected commit failure".into());
                    }
                    state["management"] = step["next"].clone();
                    Ok(())
                },
            );
            assert_eq!(
                result.err(),
                step["error"].as_str().map(str::to_owned),
                "{}",
                step["change"]
            );
            assert_eq!(document_files(root), step["files"]);
            assert_eq!(has_pending(root).unwrap(), step["pending"]);
            assert_eq!(state, step["state"]);
        }
    }
    #[test]
    fn document_restart_recovery_matches_real_typescript_crash_records() {
        let fixture = fixture();
        let cases = oracle("recoveries", &fixture);
        for case in cases.as_array().unwrap() {
            let root = Path::new(case["rustRoot"].as_str().unwrap());
            recover(root, &case["state"]).unwrap();
            assert_eq!(
                result(require_settled(root, &case["state"], "user::crash").map(|_| json!(true))),
                case["settled"],
                "{} {}",
                case["operation"],
                case["phase"]
            );
            assert_eq!(
                result(
                    require_settled(root, &case["state"], "user::another-request")
                        .map(|_| json!(true))
                ),
                case["otherSettled"]
            );
            assert_eq!(
                document_files(root),
                case["files"],
                "{} {}",
                case["operation"],
                case["phase"]
            );
            assert_eq!(has_pending(root).unwrap(), case["pending"]);
            let mut transactions = fs::read_dir(root.join(".mixcat/state"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|name| {
                    name.starts_with("document-transaction") || name.starts_with("document-pending")
                })
                .map(|name| {
                    if name.starts_with("document-transaction-") && name.len() > 57 {
                        format!("document-transaction-<id>{}", &name[57..])
                    } else {
                        name
                    }
                })
                .collect::<Vec<_>>();
            transactions.sort();
            assert_eq!(json!(transactions), case["transactions"]);
            if case.get("afterCleanup").is_some() {
                fs::remove_file(root.join(".mixcat/state/cleanup-blocker.md")).unwrap();
                recover(root, &case["state"]).unwrap();
                assert_eq!(has_pending(root).unwrap(), case["afterCleanup"]["pending"]);
                assert!(fs::read_dir(root.join(".mixcat/state"))
                    .unwrap()
                    .all(|entry| !entry
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with("document-transaction")));
            }
        }
    }
    #[test]
    fn document_legacy_pending_rollback_archival_and_discovery_match_typescript() {
        let fixture = fixture();
        let cases = oracle("legacy", &fixture);
        for case in cases.as_array().unwrap() {
            let root = Path::new(case["rustRoot"].as_str().unwrap());
            recover(root, &case["state"]).unwrap();
            assert_eq!(
                result(require_settled(root, &case["state"], "user::legacy").map(|_| json!(true))),
                case["settled"],
                "{}",
                case["scenario"]
            );
            assert_eq!(document_files(root), case["files"], "{}", case["scenario"]);
            assert_eq!(has_pending(root).unwrap(), case["pending"]);
            let mut hidden = serde_json::Map::new();
            let mut archives = Vec::new();
            for entry in fs::read_dir(root.join(".mixcat/state")).unwrap() {
                let entry = entry.unwrap();
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with(".md") {
                    hidden.insert(
                        format!("state/{name}"),
                        json!(fs::read_to_string(entry.path()).unwrap()),
                    );
                }
                if name.starts_with("document-legacy-")
                    && name.ends_with(".json")
                    && name != "document-legacy-discovery.json"
                {
                    archives.push(entry.path());
                }
            }
            for entry in fs::read_dir(root.join(".mixcat/document-trash")).unwrap() {
                let entry = entry.unwrap();
                hidden.insert(
                    format!("trash/{}", entry.file_name().to_string_lossy()),
                    json!(fs::read_to_string(entry.path()).unwrap()),
                );
            }
            assert_eq!(
                Value::Object(hidden),
                case["hidden"],
                "{}",
                case["scenario"]
            );
            assert_eq!(archives.len(), case["archived"].as_u64().unwrap() as usize);
            let journal = if root.join(".mixcat/state/document-pending.json").exists() {
                root.join(".mixcat/state/document-pending.json")
            } else {
                archives[0].clone()
            };
            let actual = fs::read_to_string(journal).unwrap();
            if case["scenario"] == "malformed" {
                assert_eq!(actual, case["journal"]);
            } else {
                let mut actual: Value = serde_json::from_str(&actual).unwrap();
                let mut expected: Value =
                    serde_json::from_str(case["journal"].as_str().unwrap()).unwrap();
                actual.as_object_mut().unwrap().remove("published");
                expected.as_object_mut().unwrap().remove("published");
                assert_eq!(actual, expected);
            }
            let exclusions = read_legacy_discovery_exclusions(root).unwrap();
            if case["scenario"] == "ambiguous-create" {
                assert_eq!(
                    suppress_legacy_discovery(root, "docs/source.md", &hash(b""), &exclusions)
                        .unwrap(),
                    case["suppression"]["before"]
                );
                fs::write(root.join("docs/source.md"), "later content").unwrap();
                assert_eq!(
                    suppress_legacy_discovery(
                        root,
                        "docs/source.md",
                        &hash(b"later content"),
                        &exclusions
                    )
                    .unwrap(),
                    case["suppression"]["after"]
                );
            }
        }
    }
    #[test]
    fn document_discovery_respects_links_depth_and_count_limits() {
        let fixture = fixture();
        let cases = oracle("scan-boundaries", &fixture);
        for case in cases.as_array().unwrap() {
            assert_eq!(
                scan(Path::new(case["root"].as_str().unwrap())).unwrap(),
                case["scan"],
                "{}",
                case["scenario"]
            );
        }
    }
    #[cfg(windows)]
    #[test]
    fn document_scan_keeps_file_inventory_when_an_editor_holds_an_exclusive_handle() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = fixture();
        fs::create_dir(root.join("docs")).unwrap();
        fs::write(root.join("docs/locked.md"), "editor content").unwrap();
        let _editor = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(root.join("docs/locked.md"))
            .unwrap();
        assert_eq!(scan(&root).unwrap(), oracle("scan-existing", &root));
    }
}
