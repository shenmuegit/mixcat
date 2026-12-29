//! Platform process spawning, non-blocking pipe probing, and environment
//! isolation helpers for stdio ACP v1 agents.
use super::AgentError;
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
pub(super) fn configure_input(stdin: &std::process::ChildStdin) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let fd = stdin.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) fn write_input(
    stdin: &mut impl Write,
    mut bytes: &[u8],
    stop: &AtomicBool,
) -> io::Result<()> {
    while !bytes.is_empty() {
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        match stdin.write(bytes) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "ACP input is closed",
                ))
            }
            Ok(count) => bytes = &bytes[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    stdin.flush()
}

#[cfg(windows)]
pub(super) fn finish_writer(
    worker: thread::JoinHandle<()>,
    writer_handle: &std::os::windows::io::OwnedHandle,
) {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CancelIoEx(handle: *mut std::ffi::c_void, overlapped: *mut std::ffi::c_void) -> i32;
    }
    while !worker.is_finished() {
        let _ = unsafe { CancelIoEx(writer_handle.as_raw_handle(), std::ptr::null_mut()) };
        thread::sleep(Duration::from_millis(5));
    }
    let _ = worker.join();
}

#[cfg(not(windows))]
pub(super) fn finish_writer(worker: thread::JoinHandle<()>) {
    let _ = worker.join();
}

pub(super) fn spawn_stderr_drain(
    mut stderr: std::process::ChildStderr,
    stop: std::sync::Arc<AtomicBool>,
    exited: std::sync::Arc<AtomicBool>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut bytes = [0u8; 8192];
        while !stop.load(Ordering::Acquire) {
            match pipe_ready(&stderr) {
                Ok(PipeReady::Data) => {
                    if !matches!(stderr.read(&mut bytes), Ok(1..)) {
                        break;
                    }
                }
                Ok(PipeReady::Idle) => {
                    if exited.load(Ordering::Acquire) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                _ => break,
            }
        }
    })
}

pub(super) fn spawn_line_reader(
    mut stdout: std::process::ChildStdout,
    stop: std::sync::Arc<AtomicBool>,
    exited: std::sync::Arc<AtomicBool>,
    on_line: impl Fn(&[u8]) + Send + 'static,
    on_closed: impl Fn() + Send + 'static,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut bytes = [0u8; 8192];
        let mut line = Vec::new();
        while !stop.load(Ordering::Acquire) {
            let count = match pipe_ready(&stdout) {
                Ok(PipeReady::Data) => stdout.read(&mut bytes),
                Ok(PipeReady::Idle) => {
                    if exited.load(Ordering::Acquire) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }
                _ => break,
            };
            match count {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    for byte in &bytes[..count] {
                        if *byte == b'\n' {
                            on_line(&line);
                            line.clear();
                        } else if *byte != b'\r' {
                            line.push(*byte);
                        }
                    }
                }
            }
        }
        if !stop.load(Ordering::Acquire) {
            if !line.is_empty() {
                on_line(&line);
            }
            if !exited.load(Ordering::Acquire) {
                on_closed();
            }
        }
    })
}

pub(super) enum PipeReady {
    Data,
    Idle,
    Closed,
}

#[cfg(windows)]
pub(super) fn pipe_ready(pipe: &impl std::os::windows::io::AsRawHandle) -> io::Result<PipeReady> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn PeekNamedPipe(
            handle: *mut std::ffi::c_void,
            buffer: *mut std::ffi::c_void,
            size: u32,
            read: *mut u32,
            available: *mut u32,
            remaining: *mut u32,
        ) -> i32;
    }
    let mut available = 0;
    let result = unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    };
    if result != 0 {
        Ok(if available > 0 {
            PipeReady::Data
        } else {
            PipeReady::Idle
        })
    } else {
        let error = io::Error::last_os_error();
        if matches!(error.raw_os_error(), Some(109 | 232 | 233)) {
            Ok(PipeReady::Closed)
        } else {
            Err(error)
        }
    }
}

#[cfg(unix)]
pub(super) fn pipe_ready(pipe: &impl std::os::fd::AsRawFd) -> io::Result<PipeReady> {
    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }
    unsafe extern "C" {
        fn poll(fds: *mut PollFd, count: std::ffi::c_ulong, timeout: i32) -> i32;
    }
    let mut fd = PollFd {
        fd: pipe.as_raw_fd(),
        events: 1,
        revents: 0,
    };
    match unsafe { poll(&mut fd, 1, 0) } {
        -1 => Err(io::Error::last_os_error()),
        0 => Ok(PipeReady::Idle),
        _ if fd.revents & (1 | 16) != 0 => Ok(PipeReady::Data),
        _ => Ok(PipeReady::Closed),
    }
}

pub(super) fn spawn_command(
    executable: &Path,
    cwd: &Path,
    environment: &BTreeMap<String, String>,
) -> Command {
    #[cfg(windows)]
    let mut command = {
        let is_batch = executable
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
        if is_batch {
            let mut cmd = Command::new("cmd.exe");
            cmd.arg("/C").arg(executable);
            cmd
        } else {
            Command::new(executable)
        }
    };
    #[cfg(not(windows))]
    let mut command = Command::new(executable);
    command.current_dir(cwd).env_clear().envs(environment);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub(super) fn executable_path(
    executable: &Path,
    cwd: &Path,
    environment: &BTreeMap<String, String>,
) -> Option<PathBuf> {
    let bases = if executable.is_absolute() {
        vec![executable.to_owned()]
    } else if executable.components().count() > 1 {
        vec![cwd.join(executable)]
    } else {
        std::iter::once(cwd.to_owned())
            .chain(env::split_paths(
                environment.get("PATH").unwrap_or(&String::new()),
            ))
            .map(|directory| directory.join(executable))
            .collect()
    };
    let mut extensions = vec![String::new()];
    if cfg!(windows) && executable.extension().is_none() {
        extensions.extend(
            environment
                .get("PATHEXT")
                .map(String::as_str)
                .unwrap_or(".EXE;.COM;.CMD;.BAT")
                .split(';')
                .map(str::to_owned),
        );
    }
    for base in bases {
        for extension in &extensions {
            let mut candidate = base.as_os_str().to_owned();
            candidate.push(extension);
            if Path::new(&candidate).is_file() {
                if let Ok(path) = fs::canonicalize(candidate) {
                    return Some(path);
                }
            }
        }
    }
    None
}

pub(super) fn executable_version(
    executable: &Path,
    cwd: &Path,
    environment: &BTreeMap<String, String>,
) -> Option<String> {
    let mut child = spawn_command(executable, cwd, environment)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(1500);
    let mut stdout = child.stdout.take()?;
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 4097];
    let success = loop {
        if matches!(pipe_ready(&stdout), Ok(PipeReady::Data)) {
            match stdout.read(&mut buffer) {
                Ok(count) => bytes.extend_from_slice(&buffer[..count]),
                Err(_) => break false,
            }
        }
        if bytes.len() > 4096 {
            break false;
        }
        if let Ok(Some(status)) = child.try_wait() {
            while matches!(pipe_ready(&stdout), Ok(PipeReady::Data)) {
                match stdout.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => bytes.extend_from_slice(&buffer[..count]),
                }
                if bytes.len() > 4096 {
                    break;
                }
            }
            break status.success() && bytes.len() <= 4096;
        }
        if Instant::now() >= deadline {
            break false;
        }
        thread::sleep(Duration::from_millis(5));
    };
    let _ = child.kill();
    let _ = child.wait();
    if !success {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?.trim();
    let token = text.split_whitespace().find(|part| {
        part.trim_start_matches('v')
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
    })?;
    Some(token.trim_start_matches('v').into())
}

fn normalized(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            _ => result.push(component.as_os_str()),
        }
    }
    result
}

fn comparable(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.trim_start_matches(r"\\?\").to_lowercase()
    } else {
        text.into_owned()
    }
}

fn validate_no_links(path: &Path) -> Result<(), AgentError> {
    for ancestor in path.ancestors() {
        let metadata = match fs::symlink_metadata(ancestor) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(AgentError::dispatch(error.to_string(), "not-sent")),
        };
        #[cfg(windows)]
        let reparse = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let reparse = false;
        if metadata.file_type().is_symlink() || reparse {
            return Err(AgentError::dispatch(
                "Native paths cannot contain a symlink, junction or reparse point",
                "not-sent",
            ));
        }
    }
    Ok(())
}

/// Build an allowlisted environment for ACP agents: preserves the host user's
/// cached CLI keyring/config paths while confining temp files inside the project.
pub fn acp_environment(cwd: &Path, home: &Path) -> Result<BTreeMap<String, String>, AgentError> {
    if !cwd.is_absolute() || !home.is_absolute() {
        return Err(AgentError::dispatch(
            "Native paths must be absolute",
            "not-sent",
        ));
    }
    let root = normalized(cwd);
    let target = normalized(home);
    if comparable(&root).to_ascii_lowercase().starts_with("c:")
        || comparable(&target).to_ascii_lowercase().starts_with("c:")
    {
        return Err(AgentError::dispatch(
            "Native runtime data cannot be on C:",
            "not-sent",
        ));
    }
    let separator = std::path::MAIN_SEPARATOR;
    if !comparable(&target).starts_with(
        &(comparable(&root).trim_end_matches(separator).to_owned() + &separator.to_string()),
    ) {
        return Err(AgentError::dispatch(
            "Native home must be inside its project",
            "not-sent",
        ));
    }
    validate_no_links(&root)?;
    validate_no_links(&target)?;
    let actual = fs::canonicalize(&root)
        .map_err(|error| AgentError::dispatch(error.to_string(), "not-sent"))?;
    if !root.is_dir() || comparable(&actual) != comparable(&root) {
        return Err(AgentError::dispatch(
            "Native project must be a real directory",
            "not-sent",
        ));
    }

    let mut environment = BTreeMap::new();
    for key in [
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "PATH",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "OS",
        "SystemDrive",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "CommonProgramFiles",
        "CommonProgramFiles(x86)",
        "CommonProgramW6432",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_USE_ENV_PROXY",
        "GEMINI_API_KEY",
        "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_LOCATION",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_GENAI_USE_VERTEXAI",
        "AGY_ADC_AUTH",
    ] {
        if let Ok(value) = env::var(key) {
            environment.insert(key.into(), value);
        }
    }
    let mut bypass = Vec::new();
    for value in [
        environment.get("NO_PROXY").cloned(),
        environment.get("no_proxy").cloned(),
        Some("127.0.0.1".into()),
        Some("localhost".into()),
        Some("::1".into()),
    ]
    .into_iter()
    .flatten()
    {
        if !value.is_empty() && !bypass.contains(&value) {
            bypass.push(value);
        }
    }
    for key in ["NO_PROXY", "no_proxy"] {
        environment.insert(key.into(), bypass.join(","));
    }
    let tmp = target.join("tmp");
    fs::create_dir_all(&tmp)
        .map_err(|error| AgentError::dispatch(error.to_string(), "not-sent"))?;
    let tmp_text = tmp.to_string_lossy().into_owned();
    for key in ["TEMP", "TMP", "TMPDIR"] {
        environment.insert(key.into(), tmp_text.clone());
    }
    if cfg!(windows) {
        for (key, value) in [
            ("GIT_CONFIG_COUNT", "1"),
            ("GIT_CONFIG_KEY_0", "core.longpaths"),
            ("GIT_CONFIG_VALUE_0", "true"),
        ] {
            environment.insert(key.into(), value.into());
        }
    }
    Ok(environment)
}
