//! Generic Agent Client Protocol (ACP v1) stdio JSON-RPC 2.0 client.
use super::{
    acp_process::{
        acp_environment, executable_path, executable_version, finish_writer, spawn_command,
        spawn_line_reader, spawn_stderr_drain, write_input,
    },
    AgentError,
};
#[cfg(unix)]
use super::acp_process::configure_input;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fmt, io,
    path::PathBuf,
    process::{Child, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex, Weak,
    },
    thread,
    time::Duration,
};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

pub struct AcpOptions {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub home: PathBuf,
    pub display_name: String,
}

#[derive(Clone, Debug, Default)]
pub struct AcpRuntimeInfo {
    pub executable: Option<PathBuf>,
    pub version: Option<String>,
    pub initialize: Option<Value>,
}

#[derive(Debug, PartialEq)]
pub enum AcpEvent {
    Notification {
        method: String,
        params: Value,
    },
    ServerRequest {
        id: Value,
        method: String,
        params: Value,
        token: AcpRequestToken,
    },
    Response {
        id: u64,
        reply: Result<Value, AgentError>,
    },
    Disconnected {
        message: String,
    },
}

#[derive(Clone)]
pub struct AcpRequestToken {
    session: Weak<Session>,
    id: Value,
    serial: u64,
}

impl fmt::Debug for AcpRequestToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AcpRequestToken")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl PartialEq for AcpRequestToken {
    fn eq(&self, other: &Self) -> bool {
        Weak::ptr_eq(&self.session, &other.session)
            && self.serial == other.serial
            && self.id == other.id
    }
}

type Reply = Result<Value, AgentError>;

struct Session {
    child: Mutex<Child>,
    writer: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    #[cfg(windows)]
    writer_handle: std::os::windows::io::OwnedHandle,
    stop: Arc<AtomicBool>,
    exited: Arc<AtomicBool>,
    finished: Mutex<bool>,
    done: Condvar,
}

struct State {
    current: Option<Arc<Session>>,
    owned: Vec<Arc<Session>>,
    ready: bool,
    next_id: u64,
    pending: HashMap<u64, mpsc::Sender<Reply>>,
    event_pending: HashSet<u64>,
    server_requests: HashMap<String, u64>,
    next_server_request: u64,
    info: AcpRuntimeInfo,
}

struct Shared {
    label: String,
    state: Mutex<State>,
    events: mpsc::Sender<AcpEvent>,
}

pub struct AcpClient {
    options: AcpOptions,
    shared: Arc<Shared>,
    events: Mutex<Option<mpsc::Receiver<AcpEvent>>>,
    connecting: Mutex<()>,
    lifecycle: Mutex<()>,
}

pub struct AcpRequest {
    id: u64,
    method: String,
    shared: Weak<Shared>,
    reply: mpsc::Receiver<Reply>,
}

impl AcpRequest {
    pub fn wait(self, timeout: Duration) -> Reply {
        match self.reply.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(_) => Err(AgentError::dispatch(
                format!(
                    "ACP request timed out: {}; its outcome is unknown",
                    self.method
                ),
                "unknown",
            )),
        }
    }
}

impl Drop for AcpRequest {
    fn drop(&mut self) {
        if let Some(shared) = self.shared.upgrade() {
            shared.state.lock().unwrap().pending.remove(&self.id);
        }
    }
}

impl AcpClient {
    pub fn new(options: AcpOptions) -> Self {
        let (events, receiver) = mpsc::channel();
        let label = options.display_name.clone();
        Self {
            options,
            shared: Arc::new(Shared {
                label,
                state: Mutex::new(State {
                    current: None,
                    owned: vec![],
                    ready: false,
                    next_id: 1,
                    pending: HashMap::new(),
                    event_pending: HashSet::new(),
                    server_requests: HashMap::new(),
                    next_server_request: 1,
                    info: AcpRuntimeInfo::default(),
                }),
                events,
            }),
            events: Mutex::new(Some(receiver)),
            connecting: Mutex::new(()),
            lifecycle: Mutex::new(()),
        }
    }

    pub fn connect(&self) -> Result<(), AgentError> {
        let _connecting = self.connecting.lock().unwrap();
        let setup = self.lifecycle.lock().unwrap();
        if self.shared.state.lock().unwrap().ready {
            return Ok(());
        }
        let environment = acp_environment(&self.options.cwd, &self.options.home)?;
        let executable = executable_path(&self.options.executable, &self.options.cwd, &environment);
        self.shared.state.lock().unwrap().info = AcpRuntimeInfo {
            executable: executable.clone(),
            ..AcpRuntimeInfo::default()
        };
        let executable = executable.as_deref().unwrap_or(&self.options.executable);
        let mut command = spawn_command(executable, &self.options.cwd, &environment);
        command
            .args(&self.options.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|error| {
            AgentError::dispatch(
                format!("{} could not start: {error}", self.options.display_name),
                "not-sent",
            )
        })?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        #[cfg(unix)]
        if let Err(error) = configure_input(&stdin) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AgentError::dispatch(
                format!("{} input stream failed: {error}", self.options.display_name),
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
                    return Err(AgentError::dispatch(
                        format!("{} input stream failed: {error}", self.options.display_name),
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
            stop: Arc::new(AtomicBool::new(false)),
            exited: Arc::new(AtomicBool::new(false)),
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
                            &format!(
                                "{} input stream failed; outstanding outcomes are unknown",
                                shared.label
                            ),
                        );
                    }
                    break;
                }
            }
        });
        let stdout_worker = {
            let shared_line = Arc::downgrade(&self.shared);
            let session_line = Arc::clone(&session);
            let shared_eof = Arc::downgrade(&self.shared);
            let session_eof = Arc::clone(&session);
            spawn_line_reader(
                stdout,
                Arc::clone(&session.stop),
                Arc::clone(&session.exited),
                move |line| {
                    if let Some(shared) = shared_line.upgrade() {
                        receive(&shared, &session_line, line);
                    }
                },
                move || {
                    if let Some(shared) = shared_eof.upgrade() {
                        disconnect(
                            &shared,
                            &session_eof,
                            &format!("{} disconnected (stdout closed)", shared.label),
                        );
                    }
                },
            )
        };
        let stderr_worker =
            spawn_stderr_drain(stderr, Arc::clone(&session.stop), Arc::clone(&session.exited));
        let monitor_session = Arc::clone(&session);
        let shared = Arc::downgrade(&self.shared);
        thread::spawn(move || {
            loop {
                let status = monitor_session.child.lock().unwrap().try_wait();
                match status {
                    Ok(None) => thread::sleep(Duration::from_millis(5)),
                    status => {
                        let label = shared
                            .upgrade()
                            .map(|s| s.label.clone())
                            .unwrap_or_else(|| "ACP".into());
                        let message = match status {
                            Ok(Some(status)) => format!("{label} disconnected ({status})"),
                            Err(error) => format!("{label} disconnected: {error}"),
                            _ => unreachable!(),
                        };
                        monitor_session.exited.store(true, Ordering::Release);
                        let _ = stdout_worker.join();
                        if let Some(shared) = shared.upgrade() {
                            disconnect(&shared, &monitor_session, &message);
                        }
                        monitor_session.stop.store(true, Ordering::Release);
                        monitor_session.writer.lock().unwrap().take();
                        #[cfg(windows)]
                        finish_writer(writer_worker, &monitor_session.writer_handle);
                        #[cfg(not(windows))]
                        finish_writer(writer_worker);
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
                        "protocolVersion": 1,
                        "clientCapabilities": {},
                        "clientInfo": { "name": "mixcat", "title": "Mixcat", "version": "0.1.0" }
                    }),
                    false,
                )?
                .wait(DEFAULT_TIMEOUT)?;
            let version = initialized["agentInfo"]["version"]
                .as_str()
                .filter(|value| !value.trim().is_empty())
                .map(str::to_owned)
                .or_else(|| executable_version(executable, &self.options.cwd, &environment));
            let mut state = self.shared.state.lock().unwrap();
            if !is_current(&state, &session) {
                return Err(AgentError::dispatch(
                    format!("{} disconnected during initialization", self.options.display_name),
                    "unknown",
                ));
            }
            state.info.version = version;
            state.info.initialize = initialized.is_object().then_some(initialized);
            state.ready = true;
            Ok(())
        })();
        if connected.is_err() {
            disconnect(
                &self.shared,
                &session,
                &format!("{} initialization failed", self.options.display_name),
            );
        }
        connected
    }

    pub fn start_request(&self, method: &str, params: Value) -> Result<AcpRequest, AgentError> {
        self.send_request(method, params, true)
    }

    /// Sends a JSON-RPC request whose reply is delivered on the same FIFO event
    /// channel as `session/update` notifications, preserving exact stdout ordering.
    pub fn start_event_request(&self, method: &str, params: Value) -> Result<u64, AgentError> {
        let (session, id) = {
            let mut state = self.shared.state.lock().unwrap();
            let session = state
                .current
                .clone()
                .filter(|_| state.ready)
                .ok_or_else(|| {
                    AgentError::dispatch(
                        format!("{} is not connected", self.shared.label),
                        "not-sent",
                    )
                })?;
            let id = state.next_id;
            state.next_id += 1;
            state.event_pending.insert(id);
            (session, id)
        };
        if write_message(
            &session,
            &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
        )
        .is_err()
        {
            disconnect(
                &self.shared,
                &session,
                &format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
            );
            return Err(AgentError::dispatch(
                format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
                "unknown",
            ));
        }
        Ok(id)
    }

    pub fn rpc(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        self.start_request(method, params)?.wait(timeout)
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), AgentError> {
        let session = {
            let state = self.shared.state.lock().unwrap();
            state
                .current
                .clone()
                .filter(|_| state.ready)
                .ok_or_else(|| {
                    AgentError::dispatch(
                        format!("{} is not connected", self.shared.label),
                        "not-sent",
                    )
                })?
        };
        if write_message(
            &session,
            &json!({"jsonrpc": "2.0", "method": method, "params": params}),
        )
        .is_err()
        {
            disconnect(
                &self.shared,
                &session,
                &format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
            );
            return Err(AgentError::dispatch(
                format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
                "unknown",
            ));
        }
        Ok(())
    }

    fn send_request(
        &self,
        method: &str,
        params: Value,
        require_ready: bool,
    ) -> Result<AcpRequest, AgentError> {
        let (reply, receiver) = mpsc::channel();
        let (session, id) = {
            let mut state = self.shared.state.lock().unwrap();
            let session = state
                .current
                .clone()
                .filter(|_| !require_ready || state.ready)
                .ok_or_else(|| {
                    AgentError::dispatch(
                        format!("{} is not connected", self.shared.label),
                        "not-sent",
                    )
                })?;
            let id = state.next_id;
            state.next_id += 1;
            state.pending.insert(id, reply);
            (session, id)
        };
        if write_message(
            &session,
            &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
        )
        .is_err()
        {
            disconnect(
                &self.shared,
                &session,
                &format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
            );
        }
        Ok(AcpRequest {
            id,
            method: method.into(),
            shared: Arc::downgrade(&self.shared),
            reply: receiver,
        })
    }

    pub fn respond(&self, token: &AcpRequestToken, result: Value) -> Result<(), AgentError> {
        self.answer(token, "result", result)
    }

    pub fn reject(&self, token: &AcpRequestToken, error: Value) -> Result<(), AgentError> {
        self.answer(token, "error", error)
    }

    fn answer(
        &self,
        token: &AcpRequestToken,
        field: &str,
        value: Value,
    ) -> Result<(), AgentError> {
        let id = token.id.clone();
        let session = {
            let mut state = self.shared.state.lock().unwrap();
            let session = state.current.clone().ok_or_else(|| {
                AgentError::dispatch("This ACP server request is no longer pending", "not-sent")
            })?;
            let key = request_key(&id).ok_or_else(|| {
                AgentError::dispatch("This ACP server request is no longer pending", "not-sent")
            })?;
            if !token
                .session
                .upgrade()
                .is_some_and(|origin| Arc::ptr_eq(&origin, &session))
                || state.server_requests.get(&key) != Some(&token.serial)
            {
                return Err(AgentError::dispatch(
                    "This ACP server request is no longer pending",
                    "not-sent",
                ));
            }
            state.server_requests.remove(&key);
            session
        };
        let mut response = json!({"jsonrpc": "2.0", "id": id});
        response[field] = value;
        if write_message(&session, &response).is_err() {
            disconnect(
                &self.shared,
                &session,
                &format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
            );
            return Err(AgentError::dispatch(
                format!(
                    "{} input stream failed; outstanding outcomes are unknown",
                    self.shared.label
                ),
                "unknown",
            ));
        }
        Ok(())
    }

    pub fn take_events(&self) -> Option<mpsc::Receiver<AcpEvent>> {
        self.events.lock().unwrap().take()
    }

    pub fn info(&self) -> AcpRuntimeInfo {
        self.shared.state.lock().unwrap().info.clone()
    }

    pub fn close(&self) -> Result<(), AgentError> {
        let _lifecycle = self.lifecycle.lock().unwrap();
        let owned = {
            let mut state = self.shared.state.lock().unwrap();
            state.current = None;
            state.ready = false;
            drain(
                &mut state,
                &format!(
                    "{} was closed; outstanding outcomes are unknown",
                    self.shared.label
                ),
            );
            state.owned.clone()
        };
        for session in &owned {
            session.stop.store(true, Ordering::Release);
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
                return Err(AgentError::dispatch(
                    format!("Could not confirm {} child exit", self.shared.label),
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

impl Drop for AcpClient {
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
    state.event_pending.clear();
    for (_, reply) in state.pending.drain() {
        let _ = reply.send(Err(AgentError::dispatch(message, "unknown")));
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
    let _ = shared.events.send(AcpEvent::Disconnected {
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
        .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "ACP input is closed"))?
        .send(encoded)
        .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "ACP input is closed"))
}

fn receive(shared: &Shared, session: &Arc<Session>, bytes: &[u8]) {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return;
    }
    let message: Value = match serde_json::from_slice(bytes) {
        Ok(message @ Value::Object(_)) => message,
        _ => {
            disconnect(
                shared,
                session,
                &format!("{} emitted an invalid protocol message", shared.label),
            );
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
            let Some(key) = request_key(id) else {
                drop(state);
                disconnect(
                    shared,
                    session,
                    &format!("{} emitted an invalid server request", shared.label),
                );
                return;
            };
            if state.server_requests.contains_key(&key) {
                drop(state);
                disconnect(
                    shared,
                    session,
                    &format!("{} emitted a duplicate server request", shared.label),
                );
                return;
            }
            let serial = state.next_server_request;
            state.next_server_request += 1;
            state.server_requests.insert(key, serial);
            if shared
                .events
                .send(AcpEvent::ServerRequest {
                    id: id.clone(),
                    method: method.into(),
                    params,
                    token: AcpRequestToken {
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
                    &format!(
                        "The workbench could not handle an {} server request",
                        shared.label
                    ),
                );
            }
            return;
        }
        let _ = shared.events.send(AcpEvent::Notification {
            method: method.into(),
            params,
        });
        return;
    }
    let Some(id) = message["id"].as_u64() else {
        return;
    };
    let reply = state.pending.remove(&id);
    let is_event_reply = reply.is_none() && state.event_pending.remove(&id);
    if reply.is_none() && !is_event_reply {
        return;
    }
    let response = if let Some(error) = message.get("error").filter(|error| !error.is_null()) {
        Err(AgentError {
            message: error["message"]
                .as_str()
                .unwrap_or("ACP agent rejected the request")
                .into(),
            outcome: None,
            code: error["code"].as_i64(),
            data: error.get("data").cloned(),
        })
    } else if let Some(result) = message.get("result") {
        Ok(result.clone())
    } else {
        Err(AgentError::dispatch(
            "ACP response had neither a result nor an error",
            "unknown",
        ))
    };
    if let Some(reply) = reply {
        let _ = reply.send(response);
    } else {
        let _ = shared.events.send(AcpEvent::Response {
            id,
            reply: response,
        });
    }
}
