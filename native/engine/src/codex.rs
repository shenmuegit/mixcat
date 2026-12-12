//! The project-owned Codex app-server stdio connection. No account policy lives here.
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    env, fmt, fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

pub struct CodexOptions {
    pub executable: PathBuf,
    pub cwd: PathBuf,
    pub home: PathBuf,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CodexError {
    pub message: String,
    /// `not-sent` proves no request was dispatched; `unknown` requires reconciliation.
    pub outcome: Option<&'static str>,
    pub code: Option<i64>,
    pub data: Option<Value>,
}

impl CodexError {
    fn dispatch(message: impl Into<String>, outcome: &'static str) -> Self {
        Self {
            message: message.into(),
            outcome: Some(outcome),
            code: None,
            data: None,
        }
    }
}
impl fmt::Display for CodexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for CodexError {}

#[derive(Clone, Debug, Default)]
pub struct CodexRuntimeInfo {
    pub executable: Option<PathBuf>,
    pub version: Option<String>,
    pub initialize: Option<Value>,
}

#[derive(Debug, PartialEq)]
pub enum CodexEvent {
    Notification {
        method: String,
        params: Value,
    },
    ServerRequest {
        id: Value,
        method: String,
        params: Value,
        token: CodexServerRequestToken,
    },
    Disconnected {
        message: String,
    },
}

/// A reply capability issued for one actual host request on its originating session.
#[derive(Clone)]
pub struct CodexServerRequestToken {
    session: Weak<Session>,
    id: Value,
    serial: u64,
}
impl fmt::Debug for CodexServerRequestToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CodexServerRequestToken")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}
impl PartialEq for CodexServerRequestToken {
    fn eq(&self, other: &Self) -> bool {
        Weak::ptr_eq(&self.session, &other.session)
            && self.serial == other.serial
            && self.id == other.id
    }
}

type Reply = Result<Value, CodexError>;
struct Session {
    child: Mutex<Child>,
    writer: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    #[cfg(windows)]
    writer_handle: std::os::windows::io::OwnedHandle,
    stop: AtomicBool,
    exited: AtomicBool,
    finished: Mutex<bool>,
    done: Condvar,
}
struct State {
    current: Option<Arc<Session>>,
    owned: Vec<Arc<Session>>,
    ready: bool,
    next_id: u64,
    pending: HashMap<u64, mpsc::Sender<Reply>>,
    server_requests: HashMap<String, u64>,
    next_server_request: u64,
    info: CodexRuntimeInfo,
}
struct Shared {
    state: Mutex<State>,
    events: mpsc::Sender<CodexEvent>,
    forward_server_requests: bool,
}

pub struct CodexClient {
    options: CodexOptions,
    shared: Arc<Shared>,
    events: Mutex<Option<mpsc::Receiver<CodexEvent>>>,
    connecting: Mutex<()>,
    lifecycle: Mutex<()>,
}

/// An in-flight request can be awaited independently of the event consumer.
pub struct CodexRequest {
    id: u64,
    method: String,
    shared: Weak<Shared>,
    reply: mpsc::Receiver<Reply>,
}

impl CodexRequest {
    pub fn wait(self, timeout: Duration) -> Reply {
        match self.reply.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(_) => Err(CodexError::dispatch(
                format!(
                    "Codex request timed out: {}; its outcome is unknown",
                    self.method
                ),
                "unknown",
            )),
        }
    }
}
impl Drop for CodexRequest {
    fn drop(&mut self) {
        if let Some(shared) = self.shared.upgrade() {
            shared.state.lock().unwrap().pending.remove(&self.id);
        }
    }
}

impl CodexClient {
    /// Forward host requests to the event receiver for explicit handling.
    pub fn with_server_requests(options: CodexOptions) -> Self {
        Self::build(options, true)
    }
    pub fn new(options: CodexOptions) -> Self {
        Self::build(options, false)
    }
    fn build(options: CodexOptions, forward_server_requests: bool) -> Self {
        let (events, receiver) = mpsc::channel();
        Self {
            options,
            shared: Arc::new(Shared {
                state: Mutex::new(State {
                    current: None,
                    owned: vec![],
                    ready: false,
                    next_id: 1,
                    pending: HashMap::new(),
                    server_requests: HashMap::new(),
                    next_server_request: 1,
                    info: CodexRuntimeInfo::default(),
                }),
                events,
                forward_server_requests,
            }),
            events: Mutex::new(Some(receiver)),
            connecting: Mutex::new(()),
            lifecycle: Mutex::new(()),
        }
    }

    pub fn connect(&self) -> Result<(), CodexError> {
        let _connecting = self.connecting.lock().unwrap();
        let setup = self.lifecycle.lock().unwrap();
        if self.shared.state.lock().unwrap().ready {
            return Ok(());
        }
        let environment = runtime_environment(&self.options.cwd, &self.options.home)?;
        let executable = executable_path(&self.options.executable, &self.options.cwd, &environment);
        self.shared.state.lock().unwrap().info = CodexRuntimeInfo {
            executable: executable.clone(),
            ..CodexRuntimeInfo::default()
        };
        let executable = executable.as_deref().unwrap_or(&self.options.executable);
        let mut command = native_command(executable, &self.options.cwd, &environment);
        command
            .args([
                "app-server",
                "--listen",
                "stdio://",
                "-c",
                "cli_auth_credentials_store=\"file\"",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|error| {
            CodexError::dispatch(format!("Codex could not start: {error}"), "not-sent")
        })?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        #[cfg(unix)]
        if let Err(error) = configure_input(&stdin) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CodexError::dispatch(
                format!("Codex input stream failed: {error}"),
                "not-sent",
            ));
        }
        #[cfg(windows)]
        let writer_handle = {
            use std::os::windows::io::AsHandle;
            match stdin.as_handle().try_clone_to_owned() {
                Ok(handle) => handle,
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CodexError::dispatch(
                        format!("Codex input stream failed: {error}"),
                        "not-sent",
                    ));
                }
            }
        };
        let (writer, outgoing) = mpsc::channel::<Vec<u8>>();
        let session = Arc::new(Session {
            child: Mutex::new(child),
            writer: Mutex::new(Some(writer)),
            #[cfg(windows)]
            writer_handle,
            stop: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            finished: Mutex::new(false),
            done: Condvar::new(),
        });
        {
            let mut state = self.shared.state.lock().unwrap();
            state.owned.retain(|owned| !*owned.finished.lock().unwrap());
            state.current = Some(Arc::clone(&session));
            state.owned.push(Arc::clone(&session));
        }
        let writer_session = Arc::clone(&session);
        let writer_shared = Arc::downgrade(&self.shared);
        let writer_worker = thread::spawn(move || {
            while !writer_session.stop.load(Ordering::Acquire) {
                let bytes = match outgoing.recv_timeout(Duration::from_millis(5)) {
                    Ok(bytes) => bytes,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(_) => break,
                };
                if writer_session.stop.load(Ordering::Acquire) {
                    break;
                }
                if write_input(&mut stdin, &bytes, &writer_session.stop).is_err() {
                    if let Some(shared) = writer_shared.upgrade() {
                        disconnect(
                            &shared,
                            &writer_session,
                            "Codex input stream failed; outstanding outcomes are unknown",
                        );
                    }
                    break;
                }
            }
        });
        let stdout_worker = read_stdout(stdout, Arc::downgrade(&self.shared), Arc::clone(&session));
        let stderr_session = Arc::clone(&session);
        let stderr_worker = thread::spawn(move || {
            let mut stderr = stderr;
            let mut bytes = [0u8; 8192];
            while !stderr_session.stop.load(Ordering::Acquire) {
                match pipe_ready(&stderr) {
                    Ok(PipeReady::Data) => {
                        if !matches!(stderr.read(&mut bytes), Ok(1..)) {
                            break;
                        }
                    }
                    Ok(PipeReady::Idle) => {
                        if stderr_session.exited.load(Ordering::Acquire) {
                            break;
                        }
                        thread::sleep(Duration::from_millis(5));
                    }
                    _ => break,
                }
            }
        });
        let monitor_session = Arc::clone(&session);
        let shared = Arc::downgrade(&self.shared);
        thread::spawn(move || {
            loop {
                let status = monitor_session.child.lock().unwrap().try_wait();
                match status {
                    Ok(None) => thread::sleep(Duration::from_millis(5)),
                    status => {
                        let message = match status {
                            Ok(Some(status)) => format!("Codex disconnected ({status})"),
                            Err(error) => format!("Codex disconnected: {error}"),
                            _ => unreachable!(),
                        };
                        monitor_session.exited.store(true, Ordering::Release);
                        // Preserve a buffered final reply before reporting the direct exit.
                        let _ = stdout_worker.join();
                        if let Some(shared) = shared.upgrade() {
                            disconnect(&shared, &monitor_session, &message);
                        }
                        monitor_session.stop.store(true, Ordering::Release);
                        monitor_session.writer.lock().unwrap().take();
                        finish_writer(writer_worker, &monitor_session);
                        let _ = stderr_worker.join();
                        *monitor_session.finished.lock().unwrap() = true;
                        monitor_session.done.notify_all();
                        break;
                    }
                }
            }
        });
        drop(setup);
        let connected = (|| {
            let initialized = self
                .send_request(
                    "initialize",
                    json!({
                        "clientInfo":{"name":"mixcat","title":"Mixcat","version":"0.1.0"},
                        "capabilities":{"experimentalApi":true,"requestAttestation":false}
                    }),
                    false,
                )?
                .wait(DEFAULT_TIMEOUT)?;
            let version = executable_version(executable, &self.options.cwd, &environment);
            let mut state = self.shared.state.lock().unwrap();
            if !is_current(&state, &session) {
                return Err(CodexError::dispatch(
                    "Codex disconnected during initialization",
                    "unknown",
                ));
            }
            state.info.version = version;
            state.info.initialize = initialized.is_object().then_some(initialized);
            drop(state);
            write_message(&session, &json!({"method":"initialized","params":{}})).map_err(
                |error| {
                    CodexError::dispatch(format!("Codex input stream failed: {error}"), "unknown")
                },
            )?;
            let mut state = self.shared.state.lock().unwrap();
            if !is_current(&state, &session) {
                return Err(CodexError::dispatch(
                    "Codex disconnected during initialization",
                    "unknown",
                ));
            }
            state.ready = true;
            Ok(())
        })();
        if connected.is_err() {
            disconnect(&self.shared, &session, "Codex initialization failed");
        }
        connected
    }

    pub fn start_request(&self, method: &str, params: Value) -> Result<CodexRequest, CodexError> {
        self.send_request(method, params, true)
    }

    fn send_request(
        &self,
        method: &str,
        params: Value,
        require_ready: bool,
    ) -> Result<CodexRequest, CodexError> {
        let (reply, receiver) = mpsc::channel();
        let (session, id) = {
            let mut state = self.shared.state.lock().unwrap();
            let session = state
                .current
                .clone()
                .filter(|_| !require_ready || state.ready)
                .ok_or_else(|| CodexError::dispatch("Codex is not connected", "not-sent"))?;
            let id = state.next_id;
            state.next_id += 1;
            state.pending.insert(id, reply);
            (session, id)
        };
        if write_message(&session, &json!({"id":id,"method":method,"params":params})).is_err() {
            disconnect(
                &self.shared,
                &session,
                "Codex input stream failed; outstanding outcomes are unknown",
            );
        }
        Ok(CodexRequest {
            id,
            method: method.into(),
            shared: Arc::downgrade(&self.shared),
            reply: receiver,
        })
    }

    pub fn rpc(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        self.start_request(method, params)?.wait(timeout)
    }

    pub fn respond(
        &self,
        token: &CodexServerRequestToken,
        result: Value,
    ) -> Result<(), CodexError> {
        self.answer(token, "result", result)
    }
    pub fn reject(&self, token: &CodexServerRequestToken, error: Value) -> Result<(), CodexError> {
        self.answer(token, "error", error)
    }
    fn answer(
        &self,
        token: &CodexServerRequestToken,
        field: &str,
        value: Value,
    ) -> Result<(), CodexError> {
        let id = token.id.clone();
        let session = {
            let mut state = self.shared.state.lock().unwrap();
            let session = state.current.clone().ok_or_else(|| {
                CodexError::dispatch("This Codex server request is no longer pending", "not-sent")
            })?;
            let key = request_key(&id).ok_or_else(|| {
                CodexError::dispatch("This Codex server request is no longer pending", "not-sent")
            })?;
            if !token
                .session
                .upgrade()
                .is_some_and(|origin| Arc::ptr_eq(&origin, &session))
                || state.server_requests.get(&key) != Some(&token.serial)
            {
                return Err(CodexError::dispatch(
                    "This Codex server request is no longer pending",
                    "not-sent",
                ));
            }
            state.server_requests.remove(&key);
            session
        };
        let mut response = json!({"id":id});
        response[field] = value;
        if write_message(&session, &response).is_err() {
            disconnect(
                &self.shared,
                &session,
                "Codex input stream failed; outstanding outcomes are unknown",
            );
            return Err(CodexError::dispatch(
                "Codex input stream failed; outstanding outcomes are unknown",
                "unknown",
            ));
        }
        Ok(())
    }

    /// Move the receiver to an engine event worker, leaving RPC callers independent.
    pub fn take_events(&self) -> Option<mpsc::Receiver<CodexEvent>> {
        self.events.lock().unwrap().take()
    }

    pub fn receive_event(&self, timeout: Duration) -> Option<CodexEvent> {
        self.events
            .lock()
            .unwrap()
            .as_ref()?
            .recv_timeout(timeout)
            .ok()
    }

    pub fn info(&self) -> CodexRuntimeInfo {
        self.shared.state.lock().unwrap().info.clone()
    }

    pub fn close(&self) -> Result<(), CodexError> {
        // Serialize setup/ownership registration, but allow cancellation of initialize.
        let _lifecycle = self.lifecycle.lock().unwrap();
        let owned = {
            let mut state = self.shared.state.lock().unwrap();
            state.current = None;
            state.ready = false;
            drain(
                &mut state,
                "Codex was closed; outstanding outcomes are unknown",
            );
            state.owned.clone()
        };
        for session in &owned {
            session.stop.store(true, Ordering::Release);
            // Kill before waiting for the writer: a full pipe must not block close.
            let _ = session.child.lock().unwrap().kill();
            session.writer.lock().unwrap().take();
        }
        for session in owned {
            let (finished, _) = session
                .done
                .wait_timeout_while(
                    session.finished.lock().unwrap(),
                    Duration::from_secs(2),
                    |finished| !*finished,
                )
                .unwrap();
            if !*finished {
                return Err(CodexError::dispatch(
                    "Could not confirm Codex child exit",
                    "unknown",
                ));
            }
        }
        self.shared
            .state
            .lock()
            .unwrap()
            .owned
            .retain(|session| !*session.finished.lock().unwrap());
        Ok(())
    }
}

impl Drop for CodexClient {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn is_current(state: &State, session: &Arc<Session>) -> bool {
    state
        .current
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, session))
}
fn drain(state: &mut State, message: &str) {
    state.server_requests.clear();
    for (_, reply) in state.pending.drain() {
        let _ = reply.send(Err(CodexError::dispatch(message, "unknown")));
    }
}
fn request_key(id: &Value) -> Option<String> {
    match id {
        Value::String(value) => Some(format!("s:{value}")),
        Value::Number(value) => Some(format!("n:{}", value.as_f64()?)),
        _ => None,
    }
}
fn disconnect(shared: &Shared, session: &Arc<Session>, message: &str) {
    {
        let mut state = shared.state.lock().unwrap();
        if !is_current(&state, session) {
            return;
        }
        state.current = None;
        state.ready = false;
        drain(&mut state, message);
    }
    session.stop.store(true, Ordering::Release);
    let _ = session.child.lock().unwrap().kill();
    let _ = shared.events.send(CodexEvent::Disconnected {
        message: message.into(),
    });
}
fn write_message(session: &Session, message: &Value) -> io::Result<()> {
    let mut encoded = serde_json::to_vec(message)?;
    encoded.push(b'\n');
    session
        .writer
        .lock()
        .unwrap()
        .as_ref()
        .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "Codex input is closed"))?
        .send(encoded)
        .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "Codex input is closed"))
}

#[cfg(unix)]
fn configure_input(stdin: &std::process::ChildStdin) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let fd = stdin.as_raw_fd();
    // ChildStdin owns this valid write-end descriptor. Preserve its other file
    // status flags; the child's read end is a separate open file description.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn write_input(stdin: &mut impl Write, mut bytes: &[u8], stop: &AtomicBool) -> io::Result<()> {
    while !bytes.is_empty() {
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        match stdin.write(bytes) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "Codex input is closed",
                ))
            }
            Ok(count) => bytes = &bytes[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                // Unix O_NONBLOCK keeps close responsive even if an unowned
                // descendant still has the read end open without consuming it.
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    stdin.flush()
}

fn finish_writer(worker: thread::JoinHandle<()>, _session: &Session) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CancelIoEx(handle: *mut std::ffi::c_void, overlapped: *mut std::ffi::c_void) -> i32;
        }
        while !worker.is_finished() {
            // Rust's Windows pipe writer can use overlapped I/O. The duplicate keeps
            // this exact pipe handle alive even when the writer concurrently exits.
            let _ =
                unsafe { CancelIoEx(_session.writer_handle.as_raw_handle(), std::ptr::null_mut()) };
            thread::sleep(Duration::from_millis(5));
        }
    }
    let _ = worker.join();
}
fn receive(shared: &Shared, session: &Arc<Session>, bytes: &[u8]) {
    let message: Value = match serde_json::from_slice(bytes) {
        Ok(message @ Value::Object(_)) => message,
        _ => {
            disconnect(shared, session, "Codex emitted an invalid protocol message");
            return;
        }
    };
    let mut state = shared.state.lock().unwrap();
    if !is_current(&state, session) {
        return;
    }
    if let Some(method) = message["method"].as_str() {
        let params = message
            .get("params")
            .filter(|params| !params.is_null())
            .cloned()
            .unwrap_or(json!({}));
        if let Some(id) = message.get("id") {
            if shared.forward_server_requests {
                let Some(key) = request_key(id) else {
                    drop(state);
                    disconnect(
                        shared,
                        session,
                        "Codex emitted an invalid or duplicate server request",
                    );
                    return;
                };
                if state.server_requests.contains_key(&key) {
                    drop(state);
                    disconnect(
                        shared,
                        session,
                        "Codex emitted an invalid or duplicate server request",
                    );
                    return;
                }
                let serial = state.next_server_request;
                state.next_server_request += 1;
                state.server_requests.insert(key, serial);
                if shared
                    .events
                    .send(CodexEvent::ServerRequest {
                        id: id.clone(),
                        method: method.into(),
                        params,
                        token: CodexServerRequestToken {
                            session: Arc::downgrade(session),
                            id: id.clone(),
                            serial,
                        },
                    })
                    .is_err()
                {
                    drop(state);
                    disconnect(
                        shared,
                        session,
                        "The workbench could not handle a Codex server request",
                    );
                }
                return;
            }
            let response = match method {
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                    json!({"id":id,"result":{"decision":"decline"}})
                }
                "mcpServer/elicitation/request" => {
                    json!({"id":id,"result":{"action":"cancel","content":null,"_meta":null}})
                }
                "item/permissions/requestApproval" => {
                    json!({"id":id,"result":{"permissions":{},"scope":"turn"}})
                }
                "applyPatchApproval" | "execCommandApproval" => {
                    json!({"id":id,"result":{"decision":{"denied":{"rejection":"Approval is not supported by this workbench"}}}})
                }
                _ => {
                    json!({"id":id,"error":{"code":-32601,"message":"This workbench does not handle this server request"}})
                }
            };
            drop(state);
            if write_message(session, &response).is_err() {
                disconnect(
                    shared,
                    session,
                    "Codex input stream failed; outstanding outcomes are unknown",
                );
                return;
            }
            let _ = shared.events.send(CodexEvent::Notification {
                method: method.into(),
                params,
            });
            return;
        }
        if method == "serverRequest/resolved" {
            if let Some(key) = request_key(&params["requestId"]) {
                state.server_requests.remove(&key);
            }
        }
        let _ = shared.events.send(CodexEvent::Notification {
            method: method.into(),
            params,
        });
        return;
    }
    let Some(reply) = message["id"]
        .as_u64()
        .and_then(|id| state.pending.remove(&id))
    else {
        return;
    };
    let response = if let Some(error) = message.get("error").filter(|error| !error.is_null()) {
        Err(CodexError {
            message: error["message"]
                .as_str()
                .unwrap_or("Codex rejected the request")
                .into(),
            outcome: None,
            code: error["code"].as_i64(),
            data: error.get("data").cloned(),
        })
    } else if let Some(result) = message.get("result") {
        Ok(result.clone())
    } else {
        Err(CodexError::dispatch(
            "Codex response had neither a result nor an error",
            "unknown",
        ))
    };
    let _ = reply.send(response);
}

fn read_stdout(
    mut stdout: std::process::ChildStdout,
    shared: Weak<Shared>,
    session: Arc<Session>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut bytes = [0u8; 8192];
        let mut line = Vec::new();
        while !session.stop.load(Ordering::Acquire) {
            let count = match pipe_ready(&stdout) {
                Ok(PipeReady::Data) => stdout.read(&mut bytes),
                Ok(PipeReady::Idle) => {
                    if session.exited.load(Ordering::Acquire) {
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
                            if let Some(shared) = shared.upgrade() {
                                receive(&shared, &session, &line);
                            }
                            line.clear();
                        } else {
                            line.push(*byte);
                        }
                    }
                }
            }
        }
        if let Some(shared) = shared.upgrade() {
            if !session.stop.load(Ordering::Acquire) {
                if !line.is_empty() {
                    receive(&shared, &session, &line);
                }
                if !session.exited.load(Ordering::Acquire) {
                    disconnect(&shared, &session, "Codex disconnected (stdout closed)");
                }
            }
        }
    })
}

// Poll pipes instead of blocking in read_line: descendants may inherit stdout/stderr.
// Closing this connection must release our handles after the directly owned child exits.
enum PipeReady {
    Data,
    Idle,
    Closed,
}
#[cfg(windows)]
fn pipe_ready(pipe: &impl std::os::windows::io::AsRawHandle) -> io::Result<PipeReady> {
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
    // The handle is owned by the caller for this entire readiness check.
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
fn pipe_ready(pipe: &impl std::os::fd::AsRawFd) -> io::Result<PipeReady> {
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
    // POSIX poll does not retain the descriptor or the stack-allocated pollfd.
    match unsafe { poll(&mut fd, 1, 0) } {
        -1 => Err(io::Error::last_os_error()),
        0 => Ok(PipeReady::Idle),
        _ if fd.revents & (1 | 16) != 0 => Ok(PipeReady::Data),
        _ => Ok(PipeReady::Closed),
    }
}

fn native_command(
    executable: &Path,
    cwd: &Path,
    environment: &BTreeMap<String, String>,
) -> Command {
    let mut command = Command::new(executable);
    command.current_dir(cwd).env_clear().envs(environment);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}
fn executable_path(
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
                .unwrap_or(".EXE;.COM")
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
fn executable_version(
    executable: &Path,
    cwd: &Path,
    environment: &BTreeMap<String, String>,
) -> Option<String> {
    let mut child = native_command(executable, cwd, environment)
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
    let text = text
        .strip_prefix("codex-cli ")
        .or_else(|| text.strip_prefix("codex "))
        .unwrap_or(text);
    let text = text.strip_prefix('v').unwrap_or(text);
    let mut parts = text.splitn(3, '.');
    if !(0..2).all(|_| {
        parts
            .next()
            .is_some_and(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    }) {
        return None;
    }
    let patch = parts.next()?;
    if !patch.starts_with(char::is_numeric)
        || !patch
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
    {
        return None;
    }
    Some(text.into())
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
fn validate_no_links(path: &Path) -> Result<(), CodexError> {
    for ancestor in path.ancestors() {
        let metadata = match fs::symlink_metadata(ancestor) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(CodexError::dispatch(error.to_string(), "not-sent")),
        };
        #[cfg(windows)]
        let reparse = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let reparse = false;
        if metadata.file_type().is_symlink() || reparse {
            return Err(CodexError::dispatch(
                "Native paths cannot contain a symlink, junction or reparse point",
                "not-sent",
            ));
        }
    }
    Ok(())
}

/// Isolate runtime data and credentials using the same allowlist as the Node client.
pub fn runtime_environment(
    cwd: &Path,
    home: &Path,
) -> Result<BTreeMap<String, String>, CodexError> {
    if !cwd.is_absolute() || !home.is_absolute() {
        return Err(CodexError::dispatch(
            "Native paths must be absolute",
            "not-sent",
        ));
    }
    let root = normalized(cwd);
    let target = normalized(home);
    if comparable(&root).to_ascii_lowercase().starts_with("c:")
        || comparable(&target).to_ascii_lowercase().starts_with("c:")
    {
        return Err(CodexError::dispatch(
            "Native runtime data cannot be on C:",
            "not-sent",
        ));
    }
    let separator = std::path::MAIN_SEPARATOR;
    if !comparable(&target).starts_with(
        &(comparable(&root).trim_end_matches(separator).to_owned() + &separator.to_string()),
    ) {
        return Err(CodexError::dispatch(
            "Native home must be inside its project",
            "not-sent",
        ));
    }
    validate_no_links(&root)?;
    validate_no_links(&target)?;
    let actual = fs::canonicalize(&root)
        .map_err(|error| CodexError::dispatch(error.to_string(), "not-sent"))?;
    if !root.is_dir() || comparable(&actual) != comparable(&root) {
        return Err(CodexError::dispatch(
            "Native project must be a real directory",
            "not-sent",
        ));
    }
    let mut directories = vec![target.clone()];
    while let Some(directory) = directories.pop() {
        if directory.exists() {
            validate_no_links(&directory)?;
            if directory.is_dir() {
                for entry in fs::read_dir(directory)
                    .map_err(|error| CodexError::dispatch(error.to_string(), "not-sent"))?
                {
                    directories.push(
                        entry
                            .map_err(|error| CodexError::dispatch(error.to_string(), "not-sent"))?
                            .path(),
                    );
                }
            }
        } else {
            validate_no_links(&directory)?;
        }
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
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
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
    for (key, subdirectory) in [
        ("CODEX_HOME", ""),
        ("TEMP", "tmp"),
        ("TMP", "tmp"),
        ("TMPDIR", "tmp"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("HOME", "profile"),
        ("USERPROFILE", "profile"),
        ("APPDATA", "appdata"),
        ("LOCALAPPDATA", "localappdata"),
    ] {
        let directory = if subdirectory.is_empty() {
            target.clone()
        } else {
            target.join(subdirectory)
        };
        fs::create_dir_all(&directory)
            .map_err(|error| CodexError::dispatch(error.to_string(), "not-sent"))?;
        environment.insert(key.into(), directory.to_string_lossy().into_owned());
    }
    if cfg!(windows) {
        fs::create_dir_all(target.join("appdata/npm"))
            .map_err(|error| CodexError::dispatch(error.to_string(), "not-sent"))?;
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
