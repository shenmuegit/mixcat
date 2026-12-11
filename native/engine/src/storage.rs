use crate::project::check_path;
use rusqlite::{Connection, OpenFlags};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};

const INVALID_FILE: &str = "项目数据库及旁文件必须是项目内无链接的普通文件。";

fn one_link(file: &File) -> Result<bool, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(file.metadata().map_err(|e| e.to_string())?.nlink() == 1)
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        // The File owns this handle and it remains open for the entire metadata query.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(unsafe { info.assume_init() }.nNumberOfLinks == 1)
    }
}

fn read_file(path: &Path, required: bool) -> Result<Option<Vec<u8>>, String> {
    check_path(path)?;
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !required => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !meta.is_file() {
        return Err(INVALID_FILE.into());
    }
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() || !one_link(&file)? {
        return Err(INVALID_FILE.into());
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok(Some(bytes))
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    PathBuf::from(format!("{}{suffix}", path.display()))
}

fn source_image(path: &Path) -> Result<(Vec<u8>, Option<Vec<u8>>), String> {
    let main = read_file(path, true)?.unwrap();
    let wal = read_file(&sidecar(path, "-wal"), false)?;
    read_file(&sidecar(path, "-shm"), false)?;
    if read_file(&sidecar(path, "-journal"), false)?.is_some_and(|bytes| !bytes.is_empty()) {
        return Err("项目数据库仍有未结束的写入，请先安全关闭原工作台后重试。".into());
    }
    Ok((main, wal))
}

struct SnapshotCopy {
    directory: PathBuf,
}
impl SnapshotCopy {
    fn create(project_root: &Path) -> Result<Self, String> {
        let parent = project_root.join(".mixcat/read-snapshots");
        check_path(&parent)?;
        fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
        check_path(&parent)?;
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        let directory = parent.join(
            random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
        );
        fs::create_dir(&directory).map_err(|e| e.to_string())?;
        Ok(Self { directory })
    }
    fn file(&self) -> PathBuf {
        self.directory.join("workflow.sqlite")
    }
}
impl Drop for SnapshotCopy {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let _ = fs::remove_file(sidecar(&self.file(), suffix));
        }
        let _ = fs::remove_dir(&self.directory);
        if let Some(parent) = self.directory.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
}

pub fn read_project(source: &Path, project_root: &Path) -> Result<(i64, String), String> {
    let mut image = None;
    for _ in 0..3 {
        let first = source_image(source)?;
        let second = source_image(source)?;
        if first == second {
            image = Some(first);
            break;
        }
    }
    let (main, wal) = image.ok_or("项目数据库正在变化，请先安全关闭原工作台后重试。")?;
    let copy = SnapshotCopy::create(project_root)?;
    fs::write(copy.file(), main).map_err(|e| e.to_string())?;
    if let Some(wal) = wal {
        fs::write(sidecar(&copy.file(), "-wal"), wal).map_err(|e| e.to_string())?;
    }
    // SQLite may create WAL/SHM even on a read-only connection. Only this owned copy is opened.
    let db = Connection::open_with_flags(copy.file(), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.query_row(
        "SELECT schema_version, body FROM project_state WHERE id=1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .map_err(|error| match error {
        rusqlite::Error::QueryReturnedNoRows => "项目状态缺失，请核对目录后重试。".into(),
        rusqlite::Error::SqliteFailure(_, Some(message))
            if message == "no such table: project_state" =>
        {
            "项目状态缺失，请核对目录后重试。".into()
        }
        other => other.to_string(),
    })
}
