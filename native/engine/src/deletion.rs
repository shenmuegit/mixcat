use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    fs::OpenOptions,
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectoryIdentity {
    pub device: String,
    pub inode: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProjectDeletion {
    pub key: String,
    pub project: Value,
    pub device: String,
    pub inode: String,
    pub state_hash: String,
    pub wait_for_unlock: bool,
}

impl ProjectDeletion {
    pub fn root(&self) -> &Path {
        Path::new(self.project["root"].as_str().unwrap_or_default())
    }
    pub fn contains(&self, target: &Path) -> bool {
        within(self.root(), target)
    }
}

fn within(directory: &Path, target: &Path) -> bool {
    let part = |component: std::path::Component<'_>| {
        let value = component.as_os_str().to_string_lossy().into_owned();
        #[cfg(windows)]
        {
            value.to_lowercase()
        }
        #[cfg(not(windows))]
        {
            value
        }
    };
    let directory: Vec<_> = directory.components().map(part).collect();
    let target: Vec<_> = target.components().map(part).collect();
    target.starts_with(&directory)
}

fn protect_project_root(
    workbench: &Path,
    root: &Path,
    account_root: Option<&Path>,
) -> Result<(), String> {
    // Recovery must be able to report a replaced path as pending. Identity checks
    // below reject links before any mutation; this guard checks the recorded scope.
    let text = root.to_string_lossy();
    if !root.is_absolute()
        || text.to_ascii_lowercase().starts_with("c:")
        || text.starts_with("\\\\")
        || root.parent().is_none()
        || root.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )
        })
        || !same_path(&root.components().collect::<PathBuf>(), root)
    {
        return Err("无法确认待删除的项目目录。".into());
    }
    let account = account_root.unwrap_or(workbench);
    let private_roots = [
        workbench.join(".runtime/client"),
        workbench.join(".mixcat"),
        workbench.join(".git"),
        account.join(".runtime/client/account"),
    ];
    if within(root, workbench)
        || within(root, account)
        || private_roots
            .iter()
            .any(|private| within(private, root) || within(root, private))
    {
        return Err("项目目录与 Mixcat 工作台或账号目录重叠。请选择独立的项目目录。".into());
    }
    Ok(())
}

pub fn prepare_project_deletion(
    workbench: &Path,
    project: &Value,
    confirmed_root: &str,
    other_roots: &[PathBuf],
    account_root: Option<&Path>,
    registered: &DirectoryIdentity,
) -> Result<ProjectDeletion, String> {
    if ["id", "name", "root"]
        .iter()
        .any(|field| project[*field].as_str().is_none())
    {
        return Err("无法核对待删除的项目身份。".into());
    }
    let root = Path::new(project["root"].as_str().unwrap_or_default());
    if confirmed_root.is_empty() || !same_path(root, Path::new(confirmed_root)) {
        return Err("请核对并确认要永久删除的完整项目目录。".into());
    }
    protect_project_root(workbench, root, account_root)?;
    if other_roots
        .iter()
        .any(|other| !same_path(other, root) && within(root, other))
    {
        return Err("该目录内还有其他已登记或正在创建的项目，请先分别处理这些项目。".into());
    }
    let identity = capture_identity(root)?;
    if &identity != registered {
        return Err("项目目录已被替换，请重新打开并核对。".into());
    }
    require_project_directory_writable(root)?;
    let record = ProjectDeletion {
        key: crate::registration::id()?,
        project: json!({"id":project["id"],"name":project["name"],"root":root}),
        device: identity.device,
        inode: identity.inode,
        state_hash: state_hash(root)?,
        wait_for_unlock: false,
    };
    write_project_deletion(workbench, &record)?;
    if let Err(error) = write_deletion_record(root, &fence_path(root), record.key.as_bytes(), false)
    {
        let _ = fs::remove_file(deletion_file(workbench, &record.key));
        return Err(error);
    }
    Ok(record)
}

pub fn stage_or_defer_project_deletion(
    workbench: &Path,
    record: &ProjectDeletion,
) -> Result<ProjectDeletion, String> {
    verify_persisted(workbench, record)?;
    let target = checked_stage_target(record)?;
    match fs::rename(record.root(), &target) {
        Ok(()) => Ok(record.clone()),
        Err(error)
            if busy_directory(&error)
                && matching_directory(record.root(), record)?
                && !metadata_exists(&target)? =>
        {
            verify_fence(record.root(), record)?;
            let mut deferred = record.clone();
            deferred.wait_for_unlock = true;
            write_project_deletion(workbench, &deferred)?;
            Ok(deferred)
        }
        Err(error) => Err(error.to_string()),
    }
}
pub fn roll_back_project_deletion(
    workbench: &Path,
    record: &ProjectDeletion,
) -> Result<(), String> {
    verify_persisted(workbench, record)?;
    let stage = staged_path(record);
    let root = record.root();
    if matching_directory(&stage, record)? {
        if metadata_exists(root)? {
            return Err("项目原目录已被占用，请先核对目录。".into());
        }
        fs::rename(&stage, root).map_err(|e| e.to_string())?;
    }
    if !matching_directory(root, record)? {
        return Err("无法核对项目原目录。".into());
    }
    if metadata_exists(&fence_path(root))? {
        fs::remove_file(verify_fence(root, record)?).map_err(|e| e.to_string())?;
    }
    fs::remove_file(deletion_file(workbench, &record.key)).map_err(|e| e.to_string())
}
pub fn complete_project_deletion(
    workbench: &Path,
    record: &mut ProjectDeletion,
) -> Result<(), String> {
    verify_persisted(workbench, record)?;
    let stage = staged_path(record);
    let mut staged = matching_directory(&stage, record)?;
    if record.wait_for_unlock {
        let location = if staged {
            stage.as_path()
        } else {
            record.root()
        };
        if !matching_directory(location, record)? {
            return Err("找不到已确认的项目目录，无法核实删除结果。".into());
        }
        let changed = "项目保存状态在等待删除期间已变化，未清理该目录。";
        verify_fence(location, record)?;
        if state_hash(location)? != record.state_hash {
            return Err(changed.into());
        }
        if !staged {
            let target = checked_stage_target(record)?;
            match fs::rename(record.root(), &target) {
                Ok(()) => (),
                Err(error) if busy_directory(&error) => return Err(
                    "项目目录仍被占用。解除占用后可重试，安全重启 Mixcat 时也会继续已确认的删除。"
                        .into(),
                ),
                Err(error) => return Err(error.to_string()),
            }
            if state_hash(&stage)? != record.state_hash {
                if !metadata_exists(record.root())? && matching_directory(&stage, record)? {
                    fs::rename(&stage, record.root()).map_err(|e| e.to_string())?;
                }
                return Err(changed.into());
            }
            staged = true;
        }
        let mut settled = record.clone();
        settled.wait_for_unlock = false;
        write_project_deletion(workbench, &settled)?;
        *record = settled;
    }
    if !staged {
        if metadata_exists(record.root())? {
            let identity = capture_identity(record.root())?;
            if identity.device == record.device && identity.inode == record.inode {
                return Err("待删除的项目目录仍在原位置，请核对后重试。".into());
            }
        }
    } else {
        if metadata_exists(&fence_path(&stage))? {
            verify_fence(&stage, record)?;
        }
        for attempt in 0..3 {
            if !matching_directory(&stage, record)? {
                break;
            }
            match fs::remove_dir_all(&stage) {
                Ok(()) => break,
                Err(error) if attempt == 2 => return Err(error.to_string()),
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(80)),
            }
        }
    }
    if metadata_exists(&stage)? {
        return Err("项目目录的删除尚未完成。".into());
    }
    fs::remove_file(deletion_file(workbench, &record.key)).map_err(|e| e.to_string())
}
fn busy_directory(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        error.kind() == std::io::ErrorKind::PermissionDenied
            || matches!(error.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        let _ = error;
        false
    }
}
pub fn read_project_deletions(
    workbench: &Path,
    account_root: Option<&Path>,
) -> Result<Vec<ProjectDeletion>, String> {
    crate::paths::check_root(workbench)?;
    let directory = deletion_directory(workbench);
    crate::paths::check_path(&directory)?;
    if !metadata_exists(&directory)? {
        return Ok(Vec::new());
    }
    let mut keys = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if let Some(key) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .filter(|key| valid_key(key))
        {
            keys.push(key.to_owned());
        }
    }
    keys.sort();
    keys.iter()
        .map(|key| {
            let record = read_record(workbench, key)?;
            protect_project_root(workbench, record.root(), account_root)?;
            Ok(record)
        })
        .collect()
}
pub fn require_project_directory_writable(root: &Path) -> Result<(), String> {
    crate::paths::check_root(root)?;
    for ancestor in root.ancestors() {
        if metadata_exists(&fence_path(ancestor))? {
            return Err("此目录或其上级目录已有确认的永久删除操作。".into());
        }
    }
    Ok(())
}

fn deletion_directory(workbench: &Path) -> PathBuf {
    workbench.join(".runtime/client/project-deletions")
}
fn deletion_file(workbench: &Path, key: &str) -> PathBuf {
    deletion_directory(workbench).join(format!("{key}.json"))
}
fn fence_path(root: &Path) -> PathBuf {
    root.join(".mixcat/state/project-deletion.lock")
}
fn staged_path(record: &ProjectDeletion) -> PathBuf {
    record
        .root()
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join(format!(".mixcat-deleting-{}", record.key))
}
fn verify_persisted(workbench: &Path, record: &ProjectDeletion) -> Result<(), String> {
    parse_record(record_json(record), &record.key)?;
    protect_project_root(workbench, record.root(), None)?;
    if &read_record(workbench, &record.key)? != record {
        return Err("项目删除事务登记已变化，请核对后重试。".into());
    }
    Ok(())
}
fn matching_directory(path: &Path, record: &ProjectDeletion) -> Result<bool, String> {
    if !metadata_exists(path)? {
        return Ok(false);
    }
    let identity = capture_identity(path)
        .map_err(|_| "项目目录在删除期间发生变化，请核对磁盘位置。".to_string())?;
    if identity.device != record.device || identity.inode != record.inode {
        return Err("项目目录在删除期间发生变化，请核对磁盘位置。".into());
    }
    Ok(true)
}
fn verify_fence(root: &Path, record: &ProjectDeletion) -> Result<PathBuf, String> {
    let path = fence_path(root);
    let changed = "项目目录的删除登记已变化，请核对磁盘位置。";
    let mut file = crate::files::checked_file(&path, true)
        .map_err(|_| changed.to_owned())?
        .ok_or(changed)?;
    let mut key = String::new();
    file.read_to_string(&mut key)
        .map_err(|_| changed.to_owned())?;
    if key != record.key {
        return Err(changed.into());
    }
    Ok(path)
}
fn checked_stage_target(record: &ProjectDeletion) -> Result<PathBuf, String> {
    let target = staged_path(record);
    if !matching_directory(record.root(), record)? || metadata_exists(&target)? {
        return Err("项目目录已改变或临时删除位置已存在。".into());
    }
    verify_fence(record.root(), record)?;
    crate::paths::check_path(&target)?;
    Ok(target)
}
fn metadata_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}
fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    crate::paths::check_path(path)?;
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
fn record_json(record: &ProjectDeletion) -> Value {
    let mut value = json!({"key":record.key,"project":record.project,"device":record.device,"inode":record.inode,"stateHash":record.state_hash});
    if record.wait_for_unlock {
        value["waitForUnlock"] = json!(true);
    }
    value
}
fn valid_key(key: &str) -> bool {
    key.len() == 36
        && key.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}
fn decimal(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
}
fn parse_record(value: Value, key: &str) -> Result<ProjectDeletion, String> {
    let invalid = "项目删除事务记录格式不正确。";
    let hash = value["stateHash"].as_str().ok_or(invalid)?;
    if !valid_key(key)
        || value["key"].as_str() != Some(key)
        || value["project"]["id"].as_str().is_none()
        || value["project"]["name"].as_str().is_none()
        || value["project"]["root"].as_str().is_none()
        || hash.len() != 64
        || !hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || value
            .get("waitForUnlock")
            .is_some_and(|waiting| waiting != &Value::Bool(true))
    {
        return Err(invalid.into());
    }
    Ok(ProjectDeletion {
        key: key.into(),
        project: json!({"id":value["project"]["id"],"name":value["project"]["name"],"root":value["project"]["root"]}),
        device: decimal(&value["device"]).ok_or(invalid)?.into(),
        inode: decimal(&value["inode"]).ok_or(invalid)?.into(),
        state_hash: hash.into(),
        wait_for_unlock: value["waitForUnlock"] == true,
    })
}
fn read_record(workbench: &Path, key: &str) -> Result<ProjectDeletion, String> {
    if !valid_key(key) {
        return Err("项目删除记录标识无效。".into());
    }
    crate::paths::check_root(workbench)?;
    let file = crate::files::checked_file(&deletion_file(workbench, key), true)?
        .ok_or("找不到已确认的项目删除记录。")?;
    let value =
        serde_json::from_reader(file).map_err(|_| "项目删除事务记录格式不正确。".to_string())?;
    parse_record(value, key)
}
fn write_project_deletion(workbench: &Path, record: &ProjectDeletion) -> Result<(), String> {
    crate::paths::check_root(workbench)?;
    let directory = deletion_directory(workbench);
    crate::paths::check_path(&directory)?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let path = deletion_file(workbench, &record.key);
    write_deletion_record(
        workbench,
        &path,
        record_json(record).to_string().as_bytes(),
        true,
    )
}
fn write_deletion_record(
    root: &Path,
    path: &Path,
    bytes: &[u8],
    replace: bool,
) -> Result<(), String> {
    crate::paths::check_root(root)?;
    if !within(root, path) || same_path(root, path) {
        return Err("删除登记必须保存在所属项目内部。".into());
    }
    crate::files::checked_file(path, false)?;
    let temporary = PathBuf::from(format!(
        "{}.{}.tmp",
        path.display(),
        crate::registration::id()?
    ));
    let result = (|| {
        write_new(&temporary, bytes)?;
        crate::files::checked_file(path, false)?;
        if !replace && metadata_exists(path)? {
            return Err("此目录已有确认的永久删除操作。".into());
        }
        fs::rename(&temporary, path).map_err(|e| e.to_string())
    })();
    if metadata_exists(&temporary)? {
        fs::remove_file(&temporary).map_err(|e| e.to_string())?;
    }
    result
}
fn state_hash(root: &Path) -> Result<String, String> {
    let path = root.join(crate::state::PROJECT_STATE_FILE);
    crate::files::database_paths(&path, true)?;
    let db =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
    let (schema, body): (i64, String) = db
        .query_row(
            "SELECT schema_version, body FROM project_state WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "无法核对待删除项目的保存状态。".to_string())?;
    Ok(format!(
        "{:x}",
        Sha256::digest(format!("{schema}:{body}").as_bytes())
    ))
}

fn plain_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"))
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy().replace('/', "\\").to_lowercase()
            == right.to_string_lossy().replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

pub fn capture_identity(root: &Path) -> Result<DirectoryIdentity, String> {
    crate::paths::check_root(root)?;
    if !fs::symlink_metadata(root)
        .map_err(|e| e.to_string())?
        .is_dir()
        || !same_path(
            &plain_path(&root.canonicalize().map_err(|e| e.to_string())?),
            root,
        )
    {
        return Err("项目真实目录与确认目录不一致。".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open the directory itself; never follow a newly substituted reparse point.
        options.custom_flags(0x02000000 | 0x00200000).share_mode(7);
    }
    let file = options.open(root).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() {
        return Err("项目目录在删除期间发生变化，请核对磁盘位置。".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(DirectoryIdentity {
            device: meta.dev().to_string(),
            inode: meta.ino().to_string(),
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        if meta.file_attributes() & 0x400 != 0 {
            return Err("项目目录在删除期间发生变化，请核对磁盘位置。".into());
        }
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        // The file retains ownership of the directory handle throughout this call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let info = unsafe { info.assume_init() };
        Ok(DirectoryIdentity {
            device: info.dwVolumeSerialNumber.to_string(),
            inode: (((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64).to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let project = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            let project = plain_path(&project.canonicalize().unwrap());
            crate::paths::check_root(&project).unwrap();
            let parent = project.join(".runtime/verification/deletion-tests");
            crate::paths::check_path(&parent).unwrap();
            fs::create_dir_all(&parent).unwrap();
            let mut bytes = [0u8; 16];
            getrandom::fill(&mut bytes).unwrap();
            let root = parent.join(format!("case-{:032x}", u128::from_be_bytes(bytes)));
            assert!(root.is_absolute() && root.starts_with(&project));
            crate::paths::check_path(&root).unwrap();
            fs::create_dir(&root).unwrap();
            assert_eq!(plain_path(&root.canonicalize().unwrap()), root);
            Self(root)
        }
        fn directory(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            assert!(path.starts_with(&self.0));
            crate::paths::check_path(&path).unwrap();
            fs::create_dir(&path).unwrap();
            path
        }
        fn project(&self, name: &str) -> (PathBuf, Value, DirectoryIdentity) {
            let root = self.directory(name);
            fs::create_dir_all(root.join(".mixcat/state")).unwrap();
            let initial = crate::state::initial_project_state(
                &root,
                name.to_string(),
                "Selected project".to_string(),
                "codex",
                false,
                "2026-12-31T00:00:00.000Z",
            );
            let db =
                rusqlite::Connection::open(root.join(crate::state::PROJECT_STATE_FILE)).unwrap();
            db.execute_batch(
                "CREATE TABLE project_state(id INTEGER PRIMARY KEY, schema_version INTEGER, body TEXT);",
            )
            .unwrap();
            db.execute(
                "INSERT INTO project_state VALUES(1, ?, ?)",
                rusqlite::params![crate::state::PROJECT_SCHEMA_VERSION, initial.to_string()],
            )
            .unwrap();
            drop(db);
            let project = json!({"id":name,"name":"Selected project","root":root});
            let identity = capture_identity(&root).unwrap();
            (root, project, identity)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let project = plain_path(
                &Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../..")
                    .canonicalize()
                    .unwrap(),
            );
            assert!(self
                .0
                .starts_with(project.join(".runtime/verification/deletion-tests")));
            assert_eq!(plain_path(&self.0.canonicalize().unwrap()), self.0);
            crate::paths::check_path(&self.0).unwrap();
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
    #[test]
    fn an_opened_directory_identity_distinguishes_a_replacement_at_the_same_path() {
        // Returning a path-derived identity would miss a replaced project directory.
        let fixture = Fixture::new();
        let project = fixture.directory("project");
        let original = capture_identity(&project).expect("capture the existing directory");
        fs::rename(&project, fixture.0.join("original")).unwrap();
        fs::create_dir(&project).unwrap();
        assert_ne!(capture_identity(&project).unwrap(), original);
        assert_eq!(
            capture_identity(&fixture.0.join("original")).unwrap(),
            original
        );
    }

    #[test]
    fn a_missing_or_wrong_confirmation_cannot_create_a_deletion_record_or_touch_project_data() {
        // Accepting the command without its exact displayed path would authorize unrelated deletion.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let root = fixture.directory("project");
        fs::write(root.join("precious.txt"), "retain me").unwrap();
        let project = json!({"id":"selected", "name":"Selected", "root":root});
        let registered = capture_identity(&root).unwrap();
        for confirmed in ["", workbench.to_str().unwrap()] {
            let error =
                prepare_project_deletion(&workbench, &project, confirmed, &[], None, &registered)
                    .unwrap_err();
            assert!(error.contains("确认") && error.contains("目录"), "{error}");
            assert_eq!(
                fs::read_to_string(root.join("precious.txt")).unwrap(),
                "retain me"
            );
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
            assert_eq!(fs::read_dir(&workbench).unwrap().count(), 0);
        }
    }

    #[test]
    fn preparing_the_confirmed_project_persists_its_identity_and_blocks_writes_below_it() {
        // Missing the durable fence lets another workbench reopen a confirmed deletion.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        fs::write(root.join("precious.txt"), "confirmed content").unwrap();
        let record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        assert_eq!(
            (record.device.as_str(), record.inode.as_str()),
            (identity.device.as_str(), identity.inode.as_str())
        );
        let journal: Value = serde_json::from_slice(
            &fs::read(
                workbench
                    .join(".runtime/client/project-deletions")
                    .join(format!("{}.json", record.key)),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(journal["project"], project);
        assert_eq!(journal["stateHash"].as_str().unwrap().len(), 64);
        assert_eq!(
            fs::read_to_string(root.join(".mixcat/state/project-deletion.lock")).unwrap(),
            record.key
        );
        assert!(require_project_directory_writable(&root).is_err());
        assert!(require_project_directory_writable(&root.join("new-child")).is_err());
        assert_eq!(
            fs::read_to_string(root.join("precious.txt")).unwrap(),
            "confirmed content"
        );
    }

    #[test]
    fn preparation_refuses_workbench_account_and_nested_registered_project_overlap() {
        // Omitting the overlap gate can authorize deletion of another owner's data.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        let nested = root.join("another-project");
        fs::create_dir(&nested).unwrap();
        let error = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[nested.clone()],
            None,
            &identity,
        )
        .unwrap_err();
        assert!(error.contains("其他已登记"), "{error}");
        assert!(!root.join(".mixcat/state/project-deletion.lock").exists());
        let error = prepare_project_deletion(
            &nested,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap_err();
        assert!(error.contains("工作台"), "{error}");
        let error = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            Some(&nested),
            &identity,
        )
        .unwrap_err();
        assert!(error.contains("账号"), "{error}");
        let private = workbench.join(".runtime/client");
        fs::create_dir_all(&private).unwrap();
        let private_project = json!({"id":"private","name":"Private","root":private});
        let error = prepare_project_deletion(
            &workbench,
            &private_project,
            private.to_str().unwrap(),
            &[],
            None,
            &capture_identity(&private).unwrap(),
        )
        .unwrap_err();
        assert!(error.contains("工作台"), "{error}");
        assert_eq!(
            fs::read_dir(workbench.join(".runtime/client"))
                .unwrap()
                .count(),
            0
        );
    }

    #[test]
    fn preparation_does_not_authorize_a_directory_replaced_since_the_project_was_opened() {
        // Comparing only the saved project path would silently adopt a replacement directory.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        fs::rename(&root, fixture.0.join("opened-project")).unwrap();
        fixture.project("project");
        fs::write(root.join("replacement.txt"), "new independent directory").unwrap();
        let error = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap_err();
        assert!(error.contains("替换"), "{error}");
        assert_eq!(
            fs::read_to_string(root.join("replacement.txt")).unwrap(),
            "new independent directory"
        );
        assert!(!fence_path(&root).exists());
        assert_eq!(fs::read_dir(&workbench).unwrap().count(), 0);
    }

    #[test]
    fn recovery_reads_legacy_records_and_rejects_unverifiable_transaction_fields() {
        // A permissive journal reader could turn a damaged record into deletion authority.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        let key = "12345678-1234-4234-8234-123456789abc";
        let original = json!({"key":key,"project":project,"device":identity.device,"inode":identity.inode,"stateHash":"798e1fee104b349b1678455f8eb1910c84264f6db94865f9f07c98f01e6ed3ba","waitForUnlock":true});
        let directory = workbench.join(".runtime/client/project-deletions");
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join(format!("{key}.json"));
        fs::write(&path, original.to_string()).unwrap();
        let records = read_project_deletions(&workbench, None).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].project, project);
        assert!(records[0].wait_for_unlock);
        for (field, invalid) in [
            ("device", json!(42)),
            ("inode", json!("-1")),
            ("stateHash", json!("bad")),
            ("waitForUnlock", json!(false)),
            ("key", json!("different")),
        ] {
            let mut damaged = original.clone();
            damaged[field] = invalid;
            fs::write(&path, damaged.to_string()).unwrap();
            assert!(
                read_project_deletions(&workbench, None).is_err(),
                "accepted invalid {field}"
            );
            assert!(root.join(crate::state::PROJECT_STATE_FILE).exists());
        }
        fs::write(&path, original.to_string()).unwrap();
        let record = read_project_deletions(&workbench, None).unwrap().remove(0);
        assert!(record.contains(&root.join("nested")));
        assert!(!record.contains(&fixture.0.join("project-other")));
    }

    #[test]
    fn a_staged_deletion_rolls_back_when_the_catalog_has_not_committed() {
        // Dropping rollback would strand user files after a failed catalog write or restart.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        fs::write(root.join("precious.txt"), "recover this content").unwrap();
        let record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        let staged = stage_or_defer_project_deletion(&workbench, &record).unwrap();
        assert!(!root.exists());
        assert_eq!(
            fs::read_to_string(
                root.parent()
                    .unwrap()
                    .join(format!(".mixcat-deleting-{}", record.key))
                    .join("precious.txt")
            )
            .unwrap(),
            "recover this content"
        );
        roll_back_project_deletion(&workbench, &staged).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("precious.txt")).unwrap(),
            "recover this content"
        );
        assert_eq!(capture_identity(&root).unwrap(), identity);
        assert!(require_project_directory_writable(&root).is_ok());
        assert!(read_project_deletions(&workbench, None).unwrap().is_empty());
    }

    #[test]
    fn completing_a_staged_deletion_preserves_a_recreated_root_and_linked_directory() {
        // Following an inner link or deleting by the original path erases unrelated files.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        let outside = fixture.directory("independent");
        fs::write(outside.join("unrelated.txt"), "independent content").unwrap();
        fs::write(root.join("confirmed.txt"), "delete this confirmed file").unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&outside, root.join("local-link")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("local-link")).unwrap();
        let record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        let mut record = stage_or_defer_project_deletion(&workbench, &record).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("replacement.txt"), "new independent root").unwrap();
        complete_project_deletion(&workbench, &mut record).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("replacement.txt")).unwrap(),
            "new independent root"
        );
        assert_eq!(
            fs::read_to_string(outside.join("unrelated.txt")).unwrap(),
            "independent content"
        );
        assert!(!staged_path(&record).exists());
        assert!(read_project_deletions(&workbench, None).unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn a_busy_confirmed_directory_is_durable_and_finishes_after_the_handle_is_released() {
        // Treating a Windows sharing violation as success would lose pending deletion authority.
        use std::os::windows::fs::OpenOptionsExt;
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        fs::write(root.join("confirmed.txt"), "confirmed content").unwrap();
        let blocker = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .custom_flags(0x02000000)
            .open(&root)
            .unwrap();
        let record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        let mut pending = stage_or_defer_project_deletion(&workbench, &record).unwrap();
        assert!(pending.wait_for_unlock && root.exists());
        let error = complete_project_deletion(&workbench, &mut pending).unwrap_err();
        assert!(error.contains("占用"), "{error}");
        assert_eq!(
            fs::read_to_string(root.join("confirmed.txt")).unwrap(),
            "confirmed content"
        );
        drop(blocker);
        let mut recovered = read_project_deletions(&workbench, None).unwrap().remove(0);
        assert!(recovered.wait_for_unlock);
        complete_project_deletion(&workbench, &mut recovered).unwrap();
        assert!(!root.exists());
        assert!(!recovered.wait_for_unlock);
        assert!(read_project_deletions(&workbench, None).unwrap().is_empty());
    }

    #[test]
    fn a_deferred_deletion_never_erases_work_saved_after_the_user_confirmed() {
        // Omitting either saved-state check adopts later writes as deletion authority.
        for already_staged in [false, true] {
            let fixture = Fixture::new();
            let workbench = fixture.directory("workbench");
            let (root, project, identity) = fixture.project("project");
            fs::write(root.join("precious.txt"), "saved work").unwrap();
            let record = prepare_project_deletion(
                &workbench,
                &project,
                root.to_str().unwrap(),
                &[],
                None,
                &identity,
            )
            .unwrap();
            let location = if already_staged {
                stage_or_defer_project_deletion(&workbench, &record).unwrap();
                root.parent()
                    .unwrap()
                    .join(format!(".mixcat-deleting-{}", record.key))
            } else {
                root.clone()
            };
            let file = workbench
                .join(".runtime/client/project-deletions")
                .join(format!("{}.json", record.key));
            let mut legacy: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            legacy["waitForUnlock"] = json!(true);
            fs::write(&file, legacy.to_string()).unwrap();
            let db =
                rusqlite::Connection::open(location.join(crate::state::PROJECT_STATE_FILE))
                    .unwrap();
            db.execute(
                "UPDATE project_state SET body = ? WHERE id = 1",
                ["saved in an older client"],
            )
            .unwrap();
            drop(db);
            let mut recovered = read_project_deletions(&workbench, None).unwrap().remove(0);
            let error = complete_project_deletion(&workbench, &mut recovered).unwrap_err();
            assert!(
                error.contains("保存状态") && error.contains("变化"),
                "{error}"
            );
            assert_eq!(
                fs::read_to_string(location.join("precious.txt")).unwrap(),
                "saved work"
            );
            assert!(file.exists());
        }
    }

    #[test]
    fn recovery_keeps_a_replaced_directory_pending_without_following_its_new_link() {
        // Failing the whole journal read hides the recoverable record; following the link erases new data.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        fs::write(root.join("confirmed.txt"), "original directory").unwrap();
        let record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        let file = workbench
            .join(".runtime/client/project-deletions")
            .join(format!("{}.json", record.key));
        let mut legacy: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        legacy["waitForUnlock"] = json!(true);
        fs::write(&file, legacy.to_string()).unwrap();
        fs::rename(&root, fixture.0.join("confirmed-original")).unwrap();
        let independent = fixture.directory("independent");
        fs::write(independent.join("precious.txt"), "new directory").unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&independent, &root).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&independent, &root).unwrap();
        let mut pending = read_project_deletions(&workbench, None).unwrap().remove(0);
        assert!(complete_project_deletion(&workbench, &mut pending).is_err());
        assert_eq!(
            fs::read_to_string(independent.join("precious.txt")).unwrap(),
            "new directory"
        );
        assert_eq!(
            fs::read_to_string(fixture.0.join("confirmed-original/confirmed.txt")).unwrap(),
            "original directory"
        );
        assert!(file.exists());
    }

    #[test]
    fn malformed_project_identity_cannot_leave_an_unreadable_deletion_lock() {
        // Persisting a non-string id/name makes recovery unreadable after the fence is written.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        for field in ["id", "name"] {
            let mut malformed = project.clone();
            malformed[field] = json!(42);
            assert!(prepare_project_deletion(
                &workbench,
                &malformed,
                root.to_str().unwrap(),
                &[],
                None,
                &identity
            )
            .is_err());
            assert!(!fence_path(&root).exists());
            assert_eq!(fs::read_dir(&workbench).unwrap().count(), 0);
        }
    }

    #[test]
    fn changed_or_hardlinked_deletion_authority_never_moves_the_project() {
        // Treating another marker or a shared file as authority could adopt an unrelated operation.
        for change in ["marker-content", "marker-hardlink", "journal-hardlink"] {
            let fixture = Fixture::new();
            let workbench = fixture.directory("workbench");
            let (root, project, identity) = fixture.project("project");
            fs::write(root.join("precious.txt"), "retain this data").unwrap();
            let record = prepare_project_deletion(
                &workbench,
                &project,
                root.to_str().unwrap(),
                &[],
                None,
                &identity,
            )
            .unwrap();
            let journal = workbench
                .join(".runtime/client/project-deletions")
                .join(format!("{}.json", record.key));
            let marker = root.join(".mixcat/state/project-deletion.lock");
            match change {
                "marker-content" => fs::write(&marker, "a different confirmed operation").unwrap(),
                "marker-hardlink" => {
                    fs::hard_link(&marker, fixture.0.join("shared-marker")).unwrap()
                }
                "journal-hardlink" => {
                    fs::hard_link(&journal, fixture.0.join("shared-journal")).unwrap()
                }
                _ => unreachable!(),
            }
            assert!(
                stage_or_defer_project_deletion(&workbench, &record).is_err(),
                "accepted {change}"
            );
            assert_eq!(
                fs::read_to_string(root.join("precious.txt")).unwrap(),
                "retain this data"
            );
            assert!(journal.exists());
            assert!(!staged_path(&record).exists());
        }
    }

    #[test]
    fn rollback_refuses_an_occupied_original_path_and_preserves_both_directories() {
        // Renaming over a newly occupied root would destroy files created after confirmation.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        fs::write(root.join("confirmed.txt"), "original content").unwrap();
        let record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        stage_or_defer_project_deletion(&workbench, &record).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("new.txt"), "independent content").unwrap();
        assert!(roll_back_project_deletion(&workbench, &record).is_err());
        assert_eq!(
            fs::read_to_string(root.join("new.txt")).unwrap(),
            "independent content"
        );
        assert_eq!(
            fs::read_to_string(staged_path(&record).join("confirmed.txt")).unwrap(),
            "original content"
        );
        assert_eq!(read_project_deletions(&workbench, None).unwrap().len(), 1);
    }

    #[test]
    fn an_unverifiable_original_location_cannot_discard_the_pending_deletion_record() {
        // Swallowing identity errors would report completion and discard the only recovery record.
        let fixture = Fixture::new();
        let workbench = fixture.directory("workbench");
        let (root, project, identity) = fixture.project("project");
        let mut record = prepare_project_deletion(
            &workbench,
            &project,
            root.to_str().unwrap(),
            &[],
            None,
            &identity,
        )
        .unwrap();
        fs::write(root.join("confirmed.txt"), "original content").unwrap();
        fs::rename(&root, fixture.0.join("confirmed-original")).unwrap();
        fs::write(&root, "a new independent file").unwrap();
        assert!(complete_project_deletion(&workbench, &mut record).is_err());
        assert_eq!(fs::read_to_string(&root).unwrap(), "a new independent file");
        assert_eq!(
            fs::read_to_string(fixture.0.join("confirmed-original/confirmed.txt")).unwrap(),
            "original content"
        );
        assert_eq!(read_project_deletions(&workbench, None).unwrap().len(), 1);
    }
}
