use super::{PreparedRuntime, RuntimeOptions, SystemRuntimeLauncher};
use crate::comfy_runtime::{
    directory, ensure_root, inside, prepare_runtime, runtime_environment, validate_manifest,
    LifecycleLease,
};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub(super) fn spawn(
    executable: &Path,
    args: &[String],
    cwd: &Path,
    environment: &BTreeMap<String, String>,
) -> Result<Child, String> {
    let mut command = Command::new(executable);
    command
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(environment)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.spawn().map_err(|error| error.to_string())
}
pub(super) fn stop_tree(pid: u32, root: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        crate::comfy_runtime::installer::run_runtime_command(
            Path::new("taskkill.exe"),
            &["/PID".into(), pid.to_string(), "/T".into(), "/F".into()],
            root,
        )?;
    }
    #[cfg(unix)]
    {
        let _ = root;
        if unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) } != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
    }
    Ok(())
}
struct Current {
    instance: Value,
    prepared: PreparedRuntime,
    child: Child,
    listening: Arc<AtomicBool>,
    stopping: bool,
    termination_failed: Option<String>,
    lock: PathBuf,
    lock_body: String,
    _lease: Option<LifecycleLease>,
    readers: Vec<std::thread::JoinHandle<()>>,
}
pub(super) struct OwnedRuntime {
    options: RuntimeOptions,
    current: Mutex<Option<Current>>,
    operation: Mutex<()>,
    pending_lease: Mutex<Option<LifecycleLease>>,
}
#[derive(Clone)]
struct Snapshot {
    instance: Value,
    manifest: Value,
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn encoded(text: &str) -> String {
    let mut output = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            output.push(byte as char)
        } else {
            output.push_str(&format!("%{byte:02X}"))
        }
    }
    output
}
fn json_body(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|error| error.to_string())
}
fn remove_owned_lock(state: &Current) {
    if fs::read_to_string(&state.lock).ok().as_deref() == Some(state.lock_body.as_str())
        && crate::paths::check_path(&state.lock).is_ok()
    {
        let _ = fs::remove_file(&state.lock);
    }
}
fn reap(inner: &Arc<OwnedRuntime>) {
    let removed = {
        let Ok(mut current) = inner.current.lock() else {
            return;
        };
        let Some(state) = current.as_mut() else {
            return;
        };
        if state.stopping {
            return;
        }
        match state.child.try_wait() {
            Ok(Some(_)) => current.take(),
            _ => None,
        }
    };
    if let Some(mut state) = removed {
        remove_owned_lock(&state);
        for reader in state.readers.drain(..) {
            let _ = reader.join();
        }
        let id = state.instance["instanceId"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        drop(state);
        if let Some(callback) = &inner.options.on_exit {
            callback(&id)
        }
    }
}
fn monitor(inner: Weak<OwnedRuntime>, id: String) {
    std::thread::spawn(move || loop {
        let Some(inner) = inner.upgrade() else { break };
        reap(&inner);
        let retained = inner.current.lock().ok().is_some_and(|current| {
            current
                .as_ref()
                .is_some_and(|state| state.instance["instanceId"] == id)
        });
        if !retained {
            break;
        }
        drop(inner);
        std::thread::sleep(Duration::from_millis(30));
    });
}
fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(timeout))
        .build()
        .into()
}
struct Response {
    status: u16,
    body: String,
    content_type: String,
}
fn response(
    mut response: ureq::http::Response<ureq::Body>,
    limit: u64,
    limit_error: &str,
) -> Result<Response, String> {
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > limit {
        return Err(limit_error.into());
    }
    Ok(Response {
        status,
        body: String::from_utf8(bytes).map_err(|error| error.to_string())?,
        content_type,
    })
}
fn get(
    origin: &str,
    path: &str,
    timeout: Duration,
    limit: u64,
    limit_error: &str,
) -> Result<Response, String> {
    response(
        agent(timeout)
            .get(format!("{origin}{path}"))
            .call()
            .map_err(|error| error.to_string())?,
        limit,
        limit_error,
    )
}
fn get_json(origin: &str, path: &str, timeout: Duration, error: &str) -> Result<Value, String> {
    let value = get(origin, path, timeout, 64 * 1024 * 1024, error)?;
    if !(200..300).contains(&value.status) {
        return Err(error.into());
    }
    json_body(&value.body)
}
impl OwnedRuntime {
    pub(super) fn new(options: RuntimeOptions, lease: Option<LifecycleLease>) -> Arc<Self> {
        Arc::new(Self {
            options,
            current: Mutex::new(None),
            operation: Mutex::new(()),
            pending_lease: Mutex::new(lease),
        })
    }
    pub(super) fn start(self: &Arc<Self>, root: &Path, manifest: &Value) -> Result<Value, String> {
        let root = ensure_root(root)?;
        validate_manifest(manifest)?;
        let _operation = self
            .operation
            .lock()
            .map_err(|_| "Comfy 实例操作锁不可用。")?;
        reap(self);
        {
            let current = self.current.lock().map_err(|_| "Comfy 实例锁不可用。")?;
            if let Some(state) = current.as_ref() {
                if state.stopping {
                    return Err("Comfy 实例正在停止或等待停止核实。".into());
                }
                if state.prepared.root != root
                    || javascript_json(&state.prepared.manifest, false)
                        != javascript_json(manifest, false)
                {
                    return Err("Comfy 实例属于另一个项目或版本。".into());
                }
                return Ok(state.instance.clone());
            }
        }
        let lease = if self.options.lifecycle_owned {
            None
        } else {
            let lease = self
                .pending_lease
                .lock()
                .map_err(|_| "Comfy 生命周期锁不可用。")?
                .take();
            Some(match lease {
                Some(lease) => lease,
                None => LifecycleLease::acquire(&root)?,
            })
        };
        let mut prepared = prepare_runtime(
            &root,
            manifest,
            self.options.preparation_io.as_deref(),
            true,
        )?;
        if let Some(data) = &self.options.data {
            prepared.data = directory(&root, Path::new(data))?;
        }
        let lock = inside(
            &root,
            &directory(&root, Path::new(".mixcat/comfy"))?.join("instance.lock"),
        )?;
        match OpenOptions::new().write(true).create_new(true).open(&lock) {
            Ok(file) => drop(file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err("此项目已有 Comfy 实例；拒绝接管或停止陌生进程。".into())
            }
            Err(error) => return Err(error.to_string()),
        }
        match self.launch(prepared, manifest, lock.clone(), lease) {
            Ok(instance) => Ok(instance),
            Err(error) => {
                self.terminate()?;
                if fs::read_to_string(&lock).ok().as_deref() == Some("") {
                    fs::remove_file(&lock).map_err(|error| error.to_string())?;
                }
                Err(error)
            }
        }
    }
    fn launch(
        self: &Arc<Self>,
        prepared: PreparedRuntime,
        manifest: &Value,
        lock: PathBuf,
        lease: Option<LifecycleLease>,
    ) -> Result<Value, String> {
        let root = prepared.root.clone();
        let probe = TcpListener::bind(("127.0.0.1", self.options.port.unwrap_or(0)))
            .map_err(|error| error.to_string())?;
        let port = probe
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        drop(probe);
        for name in ["input", "output", "temp", "user", "models", "custom_nodes"] {
            directory(&root, &prepared.data.join(name))?;
        }
        check_tree(&root, &prepared.data)?;
        let models = directory(&root, Path::new(".mixcat/comfy/data/models"))?;
        check_tree(&root, &models)?;
        let instance_id = crate::registration::id()?;
        let broker = self
            .options
            .before_spawn
            .as_ref()
            .map(|callback| callback(&instance_id))
            .transpose()?;
        let log_path = inside(
            &root,
            &directory(&root, Path::new(".mixcat/comfy/logs"))?.join(format!("{instance_id}.log")),
        )?;
        let log = Arc::new(Mutex::new(
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
                .map_err(|error| error.to_string())?,
        ));
        let mut environment = runtime_environment(&root, self.options.home.as_deref())?;
        environment.insert(
            "MIXCAT_COMFY_PROJECT_ROOT".into(),
            root.to_string_lossy().into_owned(),
        );
        environment.insert("MIXCAT_COMFY_INSTANCE_ID".into(), instance_id.clone());
        if let Some(secret) = &self.options.admission_secret {
            environment.insert("MIXCAT_COMFY_ADMISSION_SECRET".into(), secret.clone());
        }
        if let Some(broker) = broker.filter(|value| !value.is_null()) {
            for (env, key) in [
                ("MIXCAT_COMFY_BROKER_ORIGIN", "origin"),
                ("MIXCAT_COMFY_BROKER_TOKEN", "token"),
            ] {
                environment.insert(
                    env.into(),
                    broker[key]
                        .as_str()
                        .ok_or("Comfy 本机服务身份不正确。")?
                        .into(),
                );
            }
        }
        let args = vec![
            prepared
                .backend
                .join("main.py")
                .to_string_lossy()
                .into_owned(),
            "--cpu".into(),
            "--disable-auto-launch".into(),
            "--listen".into(),
            "127.0.0.1".into(),
            "--port".into(),
            port.to_string(),
            "--base-directory".into(),
            prepared.data.to_string_lossy().into_owned(),
            "--models-directory".into(),
            models.to_string_lossy().into_owned(),
        ];
        let launcher = self
            .options
            .launcher
            .as_deref()
            .unwrap_or(&SystemRuntimeLauncher);
        let mut child = launcher.spawn(&prepared.python, &args, &prepared.backend, &environment)?;
        let instance = json!({"instanceId":instance_id,"origin":format!("http://127.0.0.1:{port}"),"pid":child.id()});
        let lock_body = javascript_json(
            &json!({"instanceId":instance["instanceId"],"origin":instance["origin"],"pid":instance["pid"],"ownerPid":std::process::id(),"version":manifest["id"]}),
            false,
        );
        let listening = Arc::new(AtomicBool::new(false));
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let log_error = Arc::new(Mutex::new(None));
        let mut readers = Vec::new();
        for stream in [
            child
                .stdout
                .take()
                .map(|stream| Box::new(stream) as Box<dyn Read + Send>),
            child
                .stderr
                .take()
                .map(|stream| Box::new(stream) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let log = log.clone();
            let output = output.clone();
            let listening = listening.clone();
            let log_error = log_error.clone();
            let marker = format!(
                "To see the GUI go to: {}",
                instance["origin"].as_str().unwrap()
            );
            readers.push(std::thread::spawn(move || {
                let mut stream = stream;
                let mut bytes = [0; 8192];
                loop {
                    let count = match stream.read(&mut bytes) {
                        Ok(0) => break,
                        Ok(count) => count,
                        Err(error) => {
                            *log_error.lock().unwrap() = Some(error.to_string());
                            break;
                        }
                    };
                    if let Err(error) = log.lock().unwrap().write_all(&bytes[..count]) {
                        *log_error.lock().unwrap() = Some(error.to_string());
                        break;
                    }
                    let mut tail = output.lock().unwrap();
                    tail.extend_from_slice(&bytes[..count]);
                    let excess = tail.len().saturating_sub(4096);
                    tail.drain(..excess);
                    if String::from_utf8_lossy(&tail).contains(&marker) {
                        listening.store(true, Ordering::SeqCst);
                    }
                }
            }));
        }
        let state = Current {
            instance: instance.clone(),
            prepared,
            child,
            listening,
            stopping: false,
            termination_failed: None,
            lock: lock.clone(),
            lock_body: lock_body.clone(),
            _lease: lease,
            readers,
        };
        *self.current.lock().map_err(|_| "Comfy 实例锁不可用。")? = Some(state);
        fs::write(&lock, &lock_body).map_err(|error| error.to_string())?;
        monitor(Arc::downgrade(self), instance_id);
        let deadline = Instant::now() + Duration::from_millis(self.options.startup_timeout_ms);
        while Instant::now() < deadline {
            if let Some(error) = log_error
                .lock()
                .map_err(|_| "Comfy 日志锁不可用。")?
                .clone()
            {
                return Err(error);
            }
            let live = self
                .current
                .lock()
                .map_err(|_| "Comfy 实例锁不可用。")?
                .as_mut()
                .is_some_and(|state| state.child.try_wait().ok().flatten().is_none());
            if !live {
                return Err(crate::comfy_runtime::installer::failure_diagnostic(
                    &String::from_utf8_lossy(&output.lock().unwrap()),
                    "Comfy 进程在启动期间退出；详见项目日志。",
                    &log_path
                        .strip_prefix(&root)
                        .unwrap_or(&log_path)
                        .to_string_lossy(),
                ));
            }
            if self.health()["healthy"] == true {
                return Ok(instance);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Err("Comfy 原生前端或核心健康检查超时；详见项目日志。".into())
    }
    pub(super) fn health(&self) -> Value {
        let Some(snapshot) = self.snapshot() else {
            return json!({"healthy":false});
        };
        let result = (|| -> Result<Value, String> {
            let origin = snapshot.instance["origin"].as_str().unwrap();
            let timeout = Duration::from_secs(3);
            let stats = get_json(origin, "/system_stats", timeout, "Comfy 健康检查失败。")?;
            let info = get_json(origin, "/object_info", timeout, "Comfy 健康检查失败。")?;
            let extensions = get_json(origin, "/extensions", timeout, "Comfy 健康检查失败。")?;
            let html = get(
                origin,
                "/",
                timeout,
                32 * 1024 * 1024,
                "Comfy 健康检查失败。",
            )?;
            if !(200..300).contains(&html.status) {
                return Err("Comfy 健康检查失败。".into());
            }
            let pattern = regex::Regex::new(r#"(?i)<script\b[^>]*\bsrc=["']([^"']+)["']"#).unwrap();
            let script = pattern
                .captures(&html.body)
                .and_then(|captures| captures.get(1))
                .ok_or("Comfy 健康检查失败。")?;
            if !extensions.is_array()
                || ![
                    "KSampler",
                    "SaveImage",
                    "EmptyLatentImage",
                    "CheckpointLoaderSimple",
                ]
                .iter()
                .all(|key| {
                    info.get(*key)
                        .is_some_and(|value| !value.is_null() && *value != false)
                })
            {
                return Err("Comfy 健康检查失败。".into());
            }
            let base = url::Url::parse(origin).map_err(|error| error.to_string())?;
            let asset = base
                .join(script.as_str())
                .map_err(|error| error.to_string())?;
            if asset.origin() != base.origin() {
                return Err("Comfy 健康检查失败。".into());
            }
            let path = format!(
                "{}{}",
                asset.path(),
                asset
                    .query()
                    .map(|query| format!("?{query}"))
                    .unwrap_or_default()
            );
            let resource = get(
                origin,
                &path,
                timeout,
                32 * 1024 * 1024,
                "Comfy 健康检查失败。",
            )?;
            let mime = resource.content_type.to_ascii_lowercase();
            if !(200..300).contains(&resource.status)
                || !(mime.contains("javascript") || mime.contains("ecmascript"))
                || resource.body.trim().is_empty()
            {
                return Err("Comfy 健康检查失败。".into());
            }
            let system = &stats["system"];
            let manifest = &snapshot.manifest;
            let healthy = self.is_current(&snapshot.instance)
                && system["comfyui_version"] == manifest["backend"]["version"]
                && system["required_frontend_version"] == manifest["frontendVersion"]
                && system["python_version"].as_str().is_some_and(|version| {
                    version.starts_with(manifest["python"]["version"].as_str().unwrap())
                });
            let mut health = json!({"healthy":healthy,"instanceId":snapshot.instance["instanceId"],"origin":snapshot.instance["origin"]});
            for (key, field) in [
                ("backendVersion", "comfyui_version"),
                ("frontendVersion", "required_frontend_version"),
                ("pythonVersion", "python_version"),
            ] {
                if let Some(value) = system.get(field) {
                    health[key] = value.clone();
                }
            }
            Ok(health)
        })();
        result.unwrap_or_else(|_| json!({"healthy":false}))
    }
    pub(super) fn stop(self: &Arc<Self>) -> Result<(), String> {
        let _operation = self
            .operation
            .lock()
            .map_err(|_| "Comfy 实例操作锁不可用。")?;
        reap(self);
        let origin = {
            let mut current = self.current.lock().map_err(|_| "Comfy 实例锁不可用。")?;
            let Some(state) = current.as_mut() else {
                return Ok(());
            };
            if state.stopping {
                return Err(state
                    .termination_failed
                    .clone()
                    .unwrap_or_else(|| "Comfy 实例正在停止。".into()));
            }
            state.stopping = true;
            state.instance["origin"].as_str().unwrap().to_string()
        };
        let result = (|| {
            let queue = get_json(
                &origin,
                "/queue",
                Duration::from_secs(3),
                "无法确认 Comfy 队列空闲，拒绝停止。",
            )?;
            if queue["queue_running"]
                .as_array()
                .is_none_or(|value| !value.is_empty())
                || queue["queue_pending"]
                    .as_array()
                    .is_none_or(|value| !value.is_empty())
            {
                return Err("Comfy 有未完成任务，拒绝停止运行环境。".into());
            }
            self.terminate()
        })();
        if result.is_err() {
            if let Ok(mut current) = self.current.lock() {
                if let Some(state) = current.as_mut() {
                    if state.termination_failed.is_none() {
                        state.stopping = false;
                    }
                }
            }
        }
        result
    }
    fn terminate(&self) -> Result<(), String> {
        let (pid, root, alive) = {
            let mut current = self.current.lock().map_err(|_| "Comfy 实例锁不可用。")?;
            let Some(state) = current.as_mut() else {
                return Ok(());
            };
            if let Some(error) = &state.termination_failed {
                return Err(error.clone());
            }
            state.stopping = true;
            (
                state.child.id(),
                state.prepared.root.clone(),
                state
                    .child
                    .try_wait()
                    .map_err(|error| error.to_string())?
                    .is_none(),
            )
        };
        if alive {
            let launcher = self
                .options
                .launcher
                .as_deref()
                .unwrap_or(&SystemRuntimeLauncher);
            if let Err(error) = launcher.stop_tree(pid, &root) {
                if let Some(state) = self
                    .current
                    .lock()
                    .map_err(|_| "Comfy 实例锁不可用。")?
                    .as_mut()
                {
                    state.termination_failed = Some(error.clone());
                }
                return Err(error);
            }
        }
        let mut state = self
            .current
            .lock()
            .map_err(|_| "Comfy 实例锁不可用。")?
            .take()
            .ok_or("Comfy 实例已关闭。")?;
        state.child.wait().map_err(|error| error.to_string())?;
        for reader in state.readers.drain(..) {
            let _ = reader.join();
        }
        remove_owned_lock(&state);
        drop(state);
        Ok(())
    }
    fn snapshot(&self) -> Option<Snapshot> {
        let mut current = self.current.lock().ok()?;
        let state = current.as_mut()?;
        if state.stopping
            || !state.listening.load(Ordering::SeqCst)
            || state.child.try_wait().ok().flatten().is_some()
        {
            return None;
        }
        Some(Snapshot {
            instance: state.instance.clone(),
            manifest: state.prepared.manifest.clone(),
        })
    }
    fn is_current(&self, instance: &Value) -> bool {
        self.current.lock().ok().is_some_and(|current| {
            current
                .as_ref()
                .is_some_and(|state| !state.stopping && state.instance == *instance)
        })
    }
    fn check_snapshot(&self, snapshot: &Snapshot) -> Result<(), String> {
        if self.is_current(&snapshot.instance) {
            Ok(())
        } else {
            Err("Native control instance changed.".into())
        }
    }
    fn post(
        &self,
        snapshot: &Snapshot,
        path: &str,
        value: &Value,
        timeout: Duration,
    ) -> Result<Response, String> {
        let body = javascript_json(value, false);
        let secret = self.options.admission_secret.as_deref().unwrap_or_default();
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
        let message = format!(
            "{}\n{body}",
            snapshot.instance["instanceId"].as_str().unwrap()
        );
        let signature = ring::hmac::sign(&key, message.as_bytes())
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let result = agent(timeout)
            .post(format!(
                "{}{path}",
                snapshot.instance["origin"].as_str().unwrap()
            ))
            .header("Content-Type", "application/json")
            .header("X-Mixcat-Admission", signature)
            .send(body)
            .map_err(|error| error.to_string())?;
        let result = response(
            result,
            8 * 1024 * 1024,
            "Comfy 消息大小超过 8 MiB 或格式不正确。",
        )?;
        self.check_snapshot(snapshot)?;
        Ok(result)
    }
    pub(super) fn submit(&self, payload: &Value) -> Result<Value, String> {
        let snapshot = self.snapshot().ok_or("Comfy 提交实例已关闭。")?;
        let result = self.post(&snapshot, "/prompt", payload, Duration::from_secs(15))?;
        let value = json!({"status":result.status,"body":json_body(&result.body)?});
        crate::comfy_store::validation::bounded(&value)?;
        Ok(value)
    }
    pub(super) fn inspect(&self, prompt_id: &str) -> Result<Value, String> {
        let Some(snapshot) = self.snapshot() else {
            return Ok(json!({}));
        };
        let origin = snapshot.instance["origin"].as_str().unwrap();
        let histories = get_json(
            origin,
            &format!("/history/{}", encoded(prompt_id)),
            Duration::from_secs(5),
            "Native run inspection failed.",
        )?;
        if let Some(history) = histories
            .get(prompt_id)
            .filter(|value| !value.is_null() && **value != false)
        {
            if history["prompt"][1] != prompt_id {
                return Err("Native history identity conflict.".into());
            }
            let mut result = json!({});
            if history["status"]["status_str"] == "error" {
                result["status"] = json!("failed");
                result["error"] = crate::comfy_store::diagnostics::native_execution_error(
                    &history["status"]["messages"],
                    prompt_id,
                );
            } else if history["status"]["completed"] == true {
                result["status"] = json!("succeeded");
            }
            if let Some(outputs) = history.get("outputs") {
                result["outputs"] = outputs.clone();
            }
            self.check_snapshot(&snapshot)?;
            return Ok(result);
        }
        let queue = get_json(
            origin,
            "/queue",
            Duration::from_secs(5),
            "Native run inspection failed.",
        )?;
        self.check_snapshot(&snapshot)?;
        let has = |key: &str| {
            queue[key].as_array().is_some_and(|values| {
                values
                    .iter()
                    .any(|item| item.get(1).is_some_and(|id| id == prompt_id))
            })
        };
        Ok(if has("queue_running") {
            json!({"status":"running"})
        } else if has("queue_pending") {
            json!({"status":"queued"})
        } else {
            json!({})
        })
    }
    pub(super) fn stop_prompt(&self, prompt_id: &str) -> Result<Value, String> {
        let snapshot = self.snapshot().ok_or("Comfy 提交实例已关闭。")?;
        let response = self.post(
            &snapshot,
            "/mixcat/stop",
            &json!({"prompt_id":prompt_id}),
            Duration::from_secs(5),
        )?;
        if !(200..300).contains(&response.status) {
            return Err("Native control request failed.".into());
        }
        let value = json_body(&response.body)?;
        if !value["removed"].is_boolean()
            || !value["interrupted"].is_boolean()
            || value["removed"] == true && value["interrupted"] == true
        {
            return Err("Native stop outcome invalid.".into());
        }
        Ok(
            json!({"promptId":prompt_id,"instanceId":snapshot.instance["instanceId"],"removed":value["removed"],"interrupted":value["interrupted"]}),
        )
    }
    pub(super) fn inspect_nodes(
        &self,
        node_types: &[String],
        expires_at: i64,
    ) -> Result<Value, String> {
        if node_types.is_empty() || node_types.len() > 50 {
            return Err("请提供 1–50 个原生节点类型。".into());
        }
        let snapshot = self
            .snapshot()
            .ok_or("Comfy 节点目录实例已关闭或请求已过期；请在准备完成后重试。")?;
        let mut nodes = Vec::new();
        let mut missing = Vec::new();
        for kind in node_types {
            crate::comfy_store::validation::text(&json!(kind))?;
            if !self.is_current(&snapshot.instance) || expires_at <= now() {
                return Err("Comfy 节点目录实例已关闭或请求已过期；请在准备完成后重试。".into());
            }
            let response = get(
                snapshot.instance["origin"].as_str().unwrap(),
                &format!("/object_info/{}", encoded(kind)),
                Duration::from_millis((expires_at - now()).clamp(1, 10000) as u64),
                8 * 1024 * 1024,
                "Comfy 节点目录超过 8 MiB。",
            )?;
            if !(200..300).contains(&response.status) {
                return Err("Comfy 原生节点目录读取失败。".into());
            }
            let catalog = json_body(&response.body)?;
            crate::comfy_store::validation::object(&catalog)?;
            if let Some(node) = catalog.get(kind) {
                crate::comfy_store::validation::object(node)?;
                crate::comfy_store::validation::object(&node["input"])?;
                if !node["output"]
                    .as_array()
                    .is_some_and(|output| output.iter().all(Value::is_string))
                {
                    return Err("Comfy 原生节点目录格式不正确。".into());
                }
                nodes.push(
                    json!({"classType":kind,"inputs":node["input"],"outputs":node["output"]}),
                );
            } else {
                missing.push(kind.clone());
            }
            crate::comfy_store::validation::bounded(&json!({"nodes":nodes,"missing":missing}))?;
        }
        if !self.is_current(&snapshot.instance) || expires_at <= now() {
            return Err("Comfy 节点目录实例已关闭或请求已过期。".into());
        }
        Ok(json!({"nodes":nodes,"missing":missing}))
    }
    pub(super) fn connections_changed(&self) -> Result<(), String> {
        let snapshot = self.snapshot().ok_or("Comfy 提交实例已关闭。")?;
        let response = self.post(
            &snapshot,
            "/mixcat/connections-changed",
            &json!({}),
            Duration::from_secs(5),
        )?;
        if !(200..300).contains(&response.status) {
            return Err("Native control request failed.".into());
        }
        crate::comfy_store::validation::object(&json_body(&response.body)?)
    }
}
fn check_tree(root: &Path, path: &Path) -> Result<(), String> {
    for entry in fs::read_dir(inside(root, path)?).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = inside(root, &entry.path())?;
        if entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            check_tree(root, &path)?;
        }
    }
    Ok(())
}
fn dead(pid: &Value) -> bool {
    let Some(pid) = pid
        .as_u64()
        .filter(|pid| *pid >= 1 && *pid <= u32::MAX as u64)
    else {
        return false;
    };
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::Threading::{
                GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        };
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32) };
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error() == Some(87);
        }
        let mut code = 0;
        let queried = unsafe { GetExitCodeProcess(handle, &mut code) } != 0;
        unsafe { CloseHandle(handle) };
        queried && code != 259
    }
    #[cfg(unix)]
    {
        (unsafe { libc::kill(pid as libc::pid_t, 0) }) != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
}
pub(super) fn recover_dead_runtime_lock(root: &Path) -> Result<(), String> {
    let root = ensure_root(root)?;
    let lock = inside(&root, &root.join(".mixcat/comfy/instance.lock"))?;
    if !lock.exists() {
        return Ok(());
    }
    let body = fs::read_to_string(&lock).map_err(|error| error.to_string())?;
    let owner: Value =
        serde_json::from_str(&body).map_err(|_| "Comfy 实例锁无法识别；拒绝接管。")?;
    let origin = url::Url::parse(owner["origin"].as_str().unwrap_or_default())
        .map_err(|_| "Comfy 实例所有者仍在运行或身份未知；拒绝接管。")?;
    if origin.scheme() != "http"
        || origin.host_str() != Some("127.0.0.1")
        || origin.port().is_none()
        || !owner["instanceId"]
            .as_str()
            .is_some_and(|id| regex::Regex::new(r"^[a-f0-9-]{36}$").unwrap().is_match(id))
        || !dead(&owner["ownerPid"])
        || !dead(&owner["pid"])
    {
        return Err("Comfy 实例所有者仍在运行或身份未知；拒绝接管。".into());
    }
    let address = SocketAddr::from(([127, 0, 0, 1], origin.port().unwrap()));
    // A one-second Winsock deadline can expire before localhost refusal is reported.
    // Keep the lock unless the bounded probe explicitly reports ConnectionRefused.
    let probe_timeout = if cfg!(windows) {
        Duration::from_secs(3)
    } else {
        Duration::from_secs(1)
    };
    let absent = TcpStream::connect_timeout(&address, probe_timeout)
        .err()
        .is_some_and(|error| error.kind() == std::io::ErrorKind::ConnectionRefused);
    if !absent
        || !dead(&owner["ownerPid"])
        || !dead(&owner["pid"])
        || fs::read_to_string(&lock).map_err(|error| error.to_string())? != body
    {
        return Err("Comfy 原生进程尚未核实退出；保留实例锁。".into());
    }
    let archive = inside(
        &root,
        &directory(&root, Path::new(".mixcat/comfy/logs"))?.join(format!(
            "dead-instance-{}.json",
            owner["instanceId"].as_str().unwrap()
        )),
    )?;
    fs::rename(lock, archive).map_err(|error| error.to_string())
}
