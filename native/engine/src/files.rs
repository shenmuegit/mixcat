use crate::paths::check_path;
use std::{
    fs,
    fs::File,
    path::{Path, PathBuf},
};

const INVALID_FILE: &str = "项目数据库及旁文件必须是项目内无链接的普通文件。";

// Volume, file number and link count, read from the open handle.
pub(crate) fn file_identity(file: &File) -> Result<(u64, u64, u64), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let info = file.metadata().map_err(|e| e.to_string())?;
        Ok((info.dev() as u64, info.ino(), info.nlink() as u64))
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
        let info = unsafe { info.assume_init() };
        Ok((
            info.dwVolumeSerialNumber.into(),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
            info.nNumberOfLinks.into(),
        ))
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
        || file_identity(&file)?.2 != 1
    {
        return Err(INVALID_FILE.into());
    }
    Ok(Some(file))
}

pub(crate) fn database_paths(path: &Path, required: bool) -> Result<(), String> {
    database_file_metadata(path, required)?;
    for suffix in ["-wal", "-shm", "-journal"] {
        database_file_metadata(&PathBuf::from(format!("{}{suffix}", path.display())), false)?;
    }
    Ok(())
}

#[cfg(unix)]
fn database_file_metadata(path: &Path, required: bool) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    check_path(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if !required && error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    // Closing any extra descriptor for SQLite's DB/SHM inode drops this process's
    // POSIX locks, so an owning connection must be checked without opening it again.
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(INVALID_FILE.into());
    }
    Ok(())
}

#[cfg(windows)]
fn database_file_metadata(path: &Path, required: bool) -> Result<(), String> {
    checked_file(path, required).map(|_| ())
}
