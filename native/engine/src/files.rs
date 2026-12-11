use crate::paths::check_path;
use std::{
    fs,
    fs::File,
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

pub(crate) fn checked_file(path: &Path, required: bool) -> Result<Option<File>, String> {
    check_path(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if !required && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_file() {
        return Err(INVALID_FILE.into());
    }
    let file = File::open(path).map_err(|error| error.to_string())?;
    if !file
        .metadata()
        .map_err(|error| error.to_string())?
        .is_file()
        || !one_link(&file)?
    {
        return Err(INVALID_FILE.into());
    }
    Ok(Some(file))
}

pub(crate) fn database_paths(path: &Path, required: bool) -> Result<(), String> {
    checked_file(path, required)?;
    for suffix in ["-wal", "-shm", "-journal"] {
        checked_file(&PathBuf::from(format!("{}{suffix}", path.display())), false)?;
    }
    Ok(())
}
