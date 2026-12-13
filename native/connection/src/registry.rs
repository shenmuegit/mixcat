#[cfg(windows)]
use super::windows_spawn::Child;
use super::*;
#[cfg(unix)]
use std::process::{Child, Command, Stdio};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path},
    thread,
    time::{Duration, Instant},
};

const RECORD_LIMIT: u64 = 16384;
pub(crate) fn check_path(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if let Ok(metadata) = fs::symlink_metadata(ancestor) {
            #[cfg(windows)]
            let linked = {
                use std::os::windows::fs::MetadataExt;
                metadata.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let linked = metadata.is_symlink();
            if linked {
                return Err("Engine directories cannot use directory links".into());
            }
        }
    }
    Ok(())
}
fn canonical(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err("Engine paths must be explicit absolute paths".into());
    }
    check_path(path)?;
    let path = path
        .canonicalize()
        .map_err(|_| "Engine path is not available")?;
    #[cfg(windows)]
    let path = PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"));
    Ok(path)
}
fn root(root: &Path) -> Result<PathBuf, String> {
    let root = canonical(root)?;
    if !root.is_dir()
        || root
            .to_string_lossy()
            .to_ascii_lowercase()
            .starts_with("c:")
        || root.to_string_lossy().starts_with("\\\\")
    {
        return Err("The engine workspace must be a non-C local directory".into());
    }
    Ok(root)
}
fn owner(file: &File) -> Result<(), String> {
    let metadata = file
        .metadata()
        .map_err(|_| "Engine connection file is unavailable")?;
    if !metadata.is_file() {
        return Err("Engine connection files must be regular files".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != unsafe { libc::geteuid() }
            || metadata.nlink() != 1
            || metadata.mode() & 0o077 != 0
        {
            return Err("Engine connection files must be private to the current user".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err("Could not verify the engine connection file".into());
        }
        let info = unsafe { info.assume_init() };
        if info.nNumberOfLinks != 1 || info.dwFileAttributes & 0x400 != 0 {
            return Err("Engine connection files cannot use file links".into());
        }
    }
    Ok(())
}
fn open(path: &Path, write: bool, create: bool) -> Result<File, String> {
    check_path(path)?;
    let mut options = OpenOptions::new();
    options.read(true).write(write).create(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|_| "Engine connection file is unavailable")?;
    owner(&file)?;
    check_path(path)?;
    Ok(file)
}
pub fn state_directory(workbench: &Path) -> Result<PathBuf, String> {
    let root = root(workbench)?;
    let directory = root.join(".runtime/engine");
    check_path(&directory)?;
    fs::create_dir_all(&directory).map_err(|_| "Could not create the engine state directory")?;
    check_path(&directory)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if fs::metadata(&directory)
            .map_err(|_| "Engine directory unavailable")?
            .uid()
            != unsafe { libc::geteuid() }
        {
            return Err("Engine state directory belongs to another user".into());
        }
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .map_err(|_| "Could not protect the engine state directory")?;
    }
    Ok(directory)
}
#[cfg(windows)]
fn protect(data: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).map_err(|_| "Invalid engine capability")?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err("Could not protect or read the current user's engine capability".into());
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}
#[cfg(not(windows))]
fn protect(data: &[u8], _encrypt: bool) -> Result<Vec<u8>, String> {
    Ok(data.to_vec())
}
fn read_record(directory: &Path, root: &Path, executable: &Path) -> Option<Endpoint> {
    let file = open(&directory.join("connection.v1"), false, false).ok()?;
    let mut bytes = Vec::new();
    file.take(RECORD_LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > RECORD_LIMIT {
        return None;
    }
    let bytes = protect(&bytes, false).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    if value["protocol"] != 1
        || value["workbench"].as_str() != root.to_str()
        || value["executable"].as_str() != executable.to_str()
    {
        return None;
    }
    let mut endpoint = Endpoint::from_ready(&serde_json::to_string(&value).ok()?).ok()?;
    if endpoint.pid == 0 || !is_hex_32_bytes(&endpoint.instance_id) {
        return None;
    }
    endpoint.workbench = root.into();
    endpoint.executable = executable.into();
    endpoint.identified = true;
    Some(endpoint)
}
fn replace(source: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let source = source
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        let target = target
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        if unsafe {
            MoveFileExW(
                source.as_ptr(),
                target.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err("Could not publish the engine capability".into());
        }
    }
    #[cfg(not(windows))]
    fs::rename(source, target).map_err(|_| "Could not publish the engine capability")?;
    Ok(())
}
fn publish(directory: &Path, endpoint: &Endpoint) -> Result<(), String> {
    let target = directory.join("connection.v1");
    check_path(&target)?;
    if target.exists() {
        owner(&open(&target, false, false)?)?;
    }
    let temporary = directory.join(format!("connection-{}.part", random_hex_32_bytes()?));
    check_path(&temporary)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|_| "Could not stage the engine capability")?;
    let result = (|| {
        let bytes = protect(
            &serde_json::to_vec(&endpoint.ready()).map_err(|_| "Invalid engine capability")?,
            true,
        )?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "Could not persist the engine capability")?;
        drop(file);
        replace(&temporary, &target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}
pub struct EngineLease {
    root: PathBuf,
    directory: PathBuf,
    _lock: File,
}
impl EngineLease {
    pub fn acquire(workbench: &Path) -> Result<Self, String> {
        let root = root(workbench)?;
        let directory = state_directory(&root)?;
        let lock = open(&directory.join("engine.lock"), true, true)?;
        lock.try_lock()
            .map_err(|_| "An independent engine already owns this workspace")?;
        Ok(Self {
            root,
            directory,
            _lock: lock,
        })
    }
    pub fn publish(&self, address: SocketAddr) -> Result<Endpoint, String> {
        let endpoint = Endpoint {
            address,
            pid: std::process::id(),
            instance_id: random_hex_32_bytes()?,
            token: random_hex_32_bytes()?,
            workbench: self.root.clone(),
            executable: canonical(
                &std::env::current_exe().map_err(|_| "Engine executable is unavailable")?,
            )?,
            identified: true,
        };
        publish(&self.directory, &endpoint)?;
        Ok(endpoint)
    }
    pub fn repair_record(&self, endpoint: &Endpoint) -> Result<(), String> {
        if read_record(&self.directory, &self.root, &endpoint.executable)
            .is_some_and(|actual| actual.ready() == endpoint.ready())
        {
            return Ok(());
        }
        publish(&self.directory, endpoint)
    }
}
fn discover(directory: &Path, root: &Path, executable: &Path) -> Option<Endpoint> {
    let endpoint = read_record(directory, root, executable)?;
    super::transport::authenticate(&endpoint).ok()?;
    Some(endpoint)
}
fn spawn(root: &Path, executable: &Path, directory: &Path) -> Result<Child, String> {
    let temporary = directory.join("temporary");
    check_path(&temporary)?;
    fs::create_dir_all(&temporary)
        .map_err(|_| "Could not create the engine temporary directory")?;
    check_path(&temporary)?;
    let mut log = open(&directory.join("engine.log"), true, true)?;
    log.seek(SeekFrom::End(0))
        .map_err(|_| "Could not open the engine workspace log")?;
    #[cfg(windows)]
    {
        return super::windows_spawn::spawn(root, executable, &log, &temporary);
    }
    #[cfg(unix)]
    {
        let mut command = Command::new(executable);
        command
            .args(["--workbench"])
            .arg(root)
            .arg("--background")
            .current_dir(root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::from(log));
        for name in ["TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME"] {
            command.env(name, &temporary);
        }
        command.env_remove("MIXCAT_ENGINE_READY");
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                command.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        command
            .spawn()
            .map_err(|_| "Could not start the independent engine".to_string())
    }
}
pub fn connect_or_start(
    workbench: &Path,
    engine_executable: &Path,
    timeout: Duration,
) -> Result<Endpoint, String> {
    let root = root(workbench)?;
    let executable = canonical(engine_executable)?;
    if !executable.is_file() {
        return Err("The bundled engine executable is unavailable".into());
    }
    let directory = state_directory(&root)?;
    if let Some(endpoint) = discover(&directory, &root, &executable) {
        return Ok(endpoint);
    }
    let deadline = Instant::now() + timeout;
    let launch = open(&directory.join("launch.lock"), true, true)?;
    while launch.try_lock().is_err() {
        if Instant::now() >= deadline {
            return Err("Engine startup is already in progress".into());
        }
        thread::sleep(Duration::from_millis(10));
    }
    let mut child: Option<Child> = None;
    loop {
        if let Some(endpoint) = discover(&directory, &root, &executable) {
            return Ok(endpoint);
        }
        if child.is_none() {
            let running = open(&directory.join("engine.lock"), true, true)?;
            if running.try_lock().is_ok() {
                drop(running);
                child = Some(spawn(&root, &executable, &directory)?);
            }
        }
        if let Some(child) = child.as_mut() {
            if child
                .try_wait()
                .map_err(|_| "Could not inspect engine startup")?
                .is_some()
            {
                return Err("The independent engine exited before becoming ready; inspect its workspace log".into());
            }
        }
        if Instant::now() >= deadline {
            return Err(
                "The independent engine did not become ready before its startup deadline".into(),
            );
        }
        thread::sleep(Duration::from_millis(25));
    }
}
