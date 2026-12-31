use mixcat_engine::codex::{CodexClient, CodexError, CodexEvent, CodexOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    env,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock, Weak,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const LOGIN_REQUIRED: &str = "请先在设置中连接并登录客户端 Codex 账号。";
const ACCOUNT_ERROR: &str = "读取 Codex 登录凭据失败，请在设置中重新登录。";

mod account;
pub use account::AccountController;

struct Credentials {
    value: Value,
    fingerprint: String,
    account_id: String,
    label: Value,
}

struct AccountState {
    client: Option<Arc<CodexClient>>,
    connected: bool,
    events: Option<thread::JoinHandle<()>>,
    stopping: Arc<AtomicBool>,
}

struct AccountOwner {
    workbench: PathBuf,
    executable: PathBuf,
    state: Mutex<AccountState>,
    rejected_host: Arc<Mutex<Option<String>>>,
    status: Mutex<Value>,
    changed: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    reading: Mutex<()>,
    login: Mutex<Option<account::LoginAttempt>>,
    weak: OnceLock<Weak<AccountOwner>>,
    auth_revision: Mutex<u64>,
    closed: AtomicBool,
    suspended: AtomicBool,
    connecting: Mutex<()>,
}

struct AccountRecord {
    owner: Weak<AccountOwner>,
    rejected_host: Arc<Mutex<Option<String>>>,
}

// Native tasks in different projects use the same owner for persisted account refresh.
static ACCOUNT_OWNERS: OnceLock<Mutex<HashMap<PathBuf, AccountRecord>>> = OnceLock::new();

fn account_owners() -> &'static Mutex<HashMap<PathBuf, AccountRecord>> {
    ACCOUNT_OWNERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn auth_source(workbench: &Path) -> Result<(PathBuf, bool), String> {
    crate::paths::check_root(workbench)?;
    let own = workbench.join(".runtime/client/account/auth.json");
    crate::paths::check_path(&own)?;
    if own.try_exists().map_err(|_| ACCOUNT_ERROR)? {
        return Ok((own, true));
    }
    let host = env::var_os("MIXCAT_HOST_CODEX_HOME")
        .or_else(|| env::var_os("CODEX_HOME"))
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|home| PathBuf::from(home).join(".codex"))
        })
        .filter(|home| home.is_absolute())
        .ok_or(LOGIN_REQUIRED)?;
    Ok((host.join("auth.json"), false))
}

fn read_credentials(path: &Path, account: &Value) -> Result<Credentials, String> {
    let size = fs::metadata(path).map_err(|_| ACCOUNT_ERROR)?;
    if !size.is_file() || size.len() > 1024 * 1024 {
        return Err(ACCOUNT_ERROR.into());
    }
    let auth: Value = serde_json::from_slice(&fs::read(path).map_err(|_| ACCOUNT_ERROR)?)
        .map_err(|_| ACCOUNT_ERROR)?;
    let access = auth["tokens"]["access_token"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(ACCOUNT_ERROR)?;
    let account_id = auth["tokens"]["account_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(ACCOUNT_ERROR)?;
    Ok(Credentials {
        value: json!({"accessToken":access,"chatgptAccountId":account_id,"chatgptPlanType":account.get("planType").filter(|value| value.is_string()).cloned().unwrap_or(Value::Null)}),
        fingerprint: format!("{:x}", Sha256::digest(access.as_bytes())),
        account_id: account_id.into(),
        label: account
            .get("email")
            .filter(|value| value.is_string())
            .cloned()
            .unwrap_or(json!("Codex 已登录")),
    })
}

pub fn account_available(workbench: &Path) -> bool {
    let Ok((path, own)) = auth_source(workbench) else {
        return false;
    };
    let Ok(credentials) = read_credentials(&path, &Value::Null) else {
        return false;
    };
    if own {
        return true;
    }
    let rejected = workbench.canonicalize().ok().and_then(|root| {
        account_owners()
            .lock()
            .unwrap()
            .get(&root)
            .map(|record| Arc::clone(&record.rejected_host))
    });
    rejected.is_none_or(|rejected| {
        rejected.lock().unwrap().as_deref() != Some(credentials.fingerprint.as_str())
    })
}

impl AccountOwner {
    fn shared(workbench: &Path, executable: &Path) -> Result<Arc<Self>, String> {
        let key = workbench.canonicalize().map_err(|_| ACCOUNT_ERROR)?;
        let mut owners = account_owners().lock().unwrap();
        owners.retain(|_, record| {
            record.owner.strong_count() > 0 || record.rejected_host.lock().unwrap().is_some()
        });
        if let Some(owner) = owners.get(&key).and_then(|record| record.owner.upgrade()) {
            return Ok(owner);
        }
        let rejected_host = owners
            .get(&key)
            .map(|record| Arc::clone(&record.rejected_host))
            .unwrap_or_default();
        let owner = Arc::new(Self {
            workbench: workbench.into(),
            executable: executable.into(),
            state: Mutex::new(AccountState {
                client: None,
                connected: false,
                events: None,
                stopping: Arc::new(AtomicBool::new(false)),
            }),
            rejected_host: Arc::clone(&rejected_host),
            status: Mutex::new(
                json!({"connected":false,"authenticated":false,"accountLabel":null,"error":null,"mode":"codex"}),
            ),
            changed: Mutex::new(None),
            reading: Mutex::new(()),
            login: Mutex::new(None),
            weak: OnceLock::new(),
            auth_revision: Mutex::new(0),
            closed: AtomicBool::new(false),
            suspended: AtomicBool::new(false),
            connecting: Mutex::new(()),
        });
        let _ = owner.weak.set(Arc::downgrade(&owner));
        owners.insert(
            key,
            AccountRecord {
                owner: Arc::downgrade(&owner),
                rejected_host,
            },
        );
        Ok(owner)
    }

    fn account_client(&self) -> Result<Arc<CodexClient>, String> {
        let _connecting = self.connecting.lock().unwrap();
        if self.closed.load(Ordering::Acquire) || self.suspended.load(Ordering::Acquire) {
            return Err("客户端账号连接已关闭。".into());
        }
        let mut state = self.state.lock().unwrap();
        if state.connected {
            return Ok(Arc::clone(state.client.as_ref().unwrap()));
        }
        let old = state.client.take();
        let old_events = state.events.take();
        let stopping = Arc::clone(&state.stopping);
        drop(state);
        if let Some(old) = old {
            old.close().map_err(|_| "旧账号连接关闭失败，请重试。")?;
        }
        if let Some(events) = old_events {
            if events.thread().id() != thread::current().id() {
                events.join().map_err(|_| "账号事件处理异常退出。")?;
            }
        }
        if self.closed.load(Ordering::Acquire) || self.suspended.load(Ordering::Acquire) {
            return Err("客户端账号连接已关闭。".into());
        }
        let client = Arc::new(CodexClient::with_server_requests(CodexOptions {
            executable: self.executable.clone(),
            cwd: self.workbench.clone(),
            home: self.workbench.join(".runtime/client/account"),
        }));
        if client.connect().is_err() {
            if !self.suspended.load(Ordering::Acquire) {
                self.publish(|status| {
                    status["connected"] = json!(false);
                    status["authenticated"] = json!(false);
                    status["error"] = json!("Codex 账号连接失败，请重试连接。");
                });
            }
            return Err("Codex 账号连接失败，请重试连接。".into());
        }
        let events = client.take_events().ok_or(ACCOUNT_ERROR)?;
        let native = Arc::clone(&client);
        let owner = self.weak.get().unwrap().clone();
        let mut state = self.state.lock().unwrap();
        if self.closed.load(Ordering::Acquire) || self.suspended.load(Ordering::Acquire) {
            drop(state);
            let _ = client.close();
            return Err("客户端账号连接已关闭。".into());
        }
        state.client = Some(Arc::clone(&client));
        state.connected = true;
        let worker = thread::Builder::new()
            .name("mixcat-account-events".into())
            .spawn(move || {
                while !stopping.load(Ordering::Acquire) {
                    let event = match events.recv_timeout(Duration::from_millis(100)) {
                        Ok(event) => event,
                        Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    };
                    match event {
                        CodexEvent::ServerRequest { method, token, .. }
                            if method == "currentTime/read" =>
                        {
                            let _ = native.respond(&token, current_time());
                        }
                        CodexEvent::ServerRequest { token, .. } => {
                            let _ = native.reject(
                                &token,
                                json!({"code":-32601,"message":"账号连接不执行项目请求。"}),
                            );
                        }
                        CodexEvent::Disconnected { .. } => {
                            if let Some(owner) = owner.upgrade() {
                                owner.account_disconnected(&native);
                            }
                            break;
                        }
                        CodexEvent::Notification { method, params } => {
                            if let Some(owner) = owner.upgrade() {
                                if owner.current_account_client(&native) {
                                    owner.account_notification(&method, &params);
                                }
                            }
                        }
                    }
                }
            })
            .map_err(|_| ACCOUNT_ERROR)?;
        state.events = Some(worker);
        drop(state);
        self.publish(|status| {
            status["connected"] = json!(true);
            status["error"] = Value::Null;
        });
        Ok(client)
    }

    fn current_account_client(&self, client: &Arc<CodexClient>) -> bool {
        let state = self.state.lock().unwrap();
        !self.closed.load(Ordering::Acquire)
            && !self.suspended.load(Ordering::Acquire)
            && state.connected
            && state
                .client
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, client))
    }

    fn account_disconnected(&self, client: &Arc<CodexClient>) {
        {
            let mut state = self.state.lock().unwrap();
            if self.closed.load(Ordering::Acquire)
                || self.suspended.load(Ordering::Acquire)
                || !state
                    .client
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, client))
            {
                return;
            }
            state.connected = false;
        }
        *self.auth_revision.lock().unwrap() += 1;
        *self.login.lock().unwrap() = None;
        self.publish(|status| {
            status["connected"] = json!(false);
            status["authenticated"] = json!(false);
            status["accountLabel"] = Value::Null;
            status["error"] = json!("Codex 账号连接已断开，请重试连接。");
            status.as_object_mut().unwrap().remove("login");
        });
    }

    fn credentials(&self, refresh: bool, rejected: Option<&str>) -> Result<Credentials, String> {
        let _reading = self.reading.lock().unwrap();
        loop {
            if self.closed.load(Ordering::Acquire) || self.suspended.load(Ordering::Acquire) {
                return Err("客户端账号连接已关闭。".into());
            }
            let revision = *self.auth_revision.lock().unwrap();
            let result = self.read_account(refresh, rejected);
            let current = self.auth_revision.lock().unwrap();
            if self.closed.load(Ordering::Acquire) || self.suspended.load(Ordering::Acquire) {
                return Err("客户端账号连接已关闭。".into());
            }
            if *current != revision {
                continue;
            }
            let changed = self.update_status(|status| match &result {
                Ok(credentials) => {
                    status["connected"] = json!(true);
                    status["authenticated"] = json!(true);
                    status["accountLabel"] = credentials.label.clone();
                    status["error"] = Value::Null;
                }
                Err(error) => {
                    status["authenticated"] = json!(false);
                    status["accountLabel"] = Value::Null;
                    status["error"] = if error == LOGIN_REQUIRED {
                        Value::Null
                    } else {
                        json!("读取 Codex 账号失败，请重试连接或重新登录。")
                    };
                }
            });
            drop(current);
            drop(_reading);
            if changed {
                self.notify_changed();
            }
            return result;
        }
    }

    fn read_account(&self, refresh: bool, rejected: Option<&str>) -> Result<Credentials, String> {
        let (path, own) = auth_source(&self.workbench)?;
        let mut account = Value::Null;
        if own || !path.try_exists().map_err(|_| ACCOUNT_ERROR)? {
            let client = self.account_client()?;
            let result = client
                .rpc("account/read", json!({"refreshToken":refresh}), RPC_TIMEOUT)
                .map_err(|_| ACCOUNT_ERROR)?;
            if !self.current_account_client(&client) {
                return Err("客户端账号连接已关闭或更换。".into());
            }
            account = result["account"].clone();
            if !account.is_object() {
                return Err(LOGIN_REQUIRED.into());
            }
        }
        let credentials = read_credentials(&path, &account)?;
        let mut rejected_host = self.rejected_host.lock().unwrap();
        if !own
            && (rejected == Some(credentials.fingerprint.as_str())
                || rejected_host.as_deref() == Some(credentials.fingerprint.as_str()))
        {
            *rejected_host = Some(credentials.fingerprint);
            return Err("Codex 登录凭据已失效，请在设置中重新登录。".into());
        }
        drop(rejected_host);
        Ok(credentials)
    }

    fn publish(&self, update: impl FnOnce(&mut Value)) {
        if self.update_status(update) {
            self.notify_changed();
        }
    }

    fn update_status(&self, update: impl FnOnce(&mut Value)) -> bool {
        let mut status = self.status.lock().unwrap();
        let before = status.clone();
        update(&mut status);
        *status != before
    }

    fn notify_changed(&self) {
        let callback = self.changed.lock().unwrap().clone();
        if let Some(callback) = callback {
            callback();
        }
    }

    fn close(&self) -> Result<(), String> {
        self.closed.store(true, Ordering::Release);
        let (client, events) = {
            let mut state = self.state.lock().unwrap();
            state.stopping.store(true, Ordering::Release);
            (state.client.clone(), state.events.take())
        };
        let result = client
            .as_ref()
            .map(|client| {
                client
                    .close()
                    .map_err(|_| "客户端账号连接关闭失败。".to_owned())
            })
            .unwrap_or(Ok(()));
        if let Some(events) = events {
            if events.thread().id() != thread::current().id() {
                events.join().map_err(|_| "账号事件处理异常退出。")?;
            }
        }
        result
    }
}

impl Drop for AccountOwner {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[derive(Default)]
struct SessionAccount {
    fingerprint: Option<String>,
    account_id: Option<String>,
}

pub struct NativeSession {
    client: Arc<CodexClient>,
    account: Arc<AccountOwner>,
    project: PathBuf,
    root: PathBuf,
    injected: Arc<Mutex<SessionAccount>>,
    account_operation: Mutex<()>,
    efforts: Mutex<HashMap<String, Option<String>>>,
    catalogs: Mutex<HashMap<String, String>>,
    events: Mutex<Option<thread::JoinHandle<()>>>,
    stopping: Arc<AtomicBool>,
}

pub struct PreparedThread {
    pub id: String,
    pub provenance: Value,
    pub configuration: Option<Value>,
}

fn current_time() -> Value {
    json!({"currentTimeAt":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()})
}

fn dispatch_error(message: &str, outcome: &'static str) -> CodexError {
    CodexError {
        message: message.into(),
        outcome: Some(outcome),
        code: None,
        data: None,
    }
}

fn default_effort(models: &[Value], model: &str) -> Option<String> {
    let selected = models.iter().find(|entry| entry["model"] == model)?;
    if selected["supportedReasoningEfforts"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["reasoningEffort"] == "max"))
    {
        return Some("max".into());
    }
    selected["defaultReasoningEffort"]
        .as_str()
        .filter(|effort| !effort.is_empty())
        .map(str::to_owned)
}

impl NativeSession {
    pub fn executable(&self) -> &Path {
        &self.account.executable
    }
    pub fn rpc(&self, method: &str, params: Value) -> Result<Value, CodexError> {
        self.client.rpc(method, params, RPC_TIMEOUT)
    }
    pub fn rpc_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CodexError> {
        self.client.rpc(method, params, timeout)
    }
    fn model_catalog(&self) -> Result<Vec<Value>, String> {
        let mut models = Vec::new();
        let mut cursor = None;
        let mut seen = HashSet::new();
        loop {
            let mut params = json!({"limit":100});
            if let Some(cursor) = &cursor {
                params["cursor"] = json!(cursor);
            }
            let response = self
                .client
                .rpc("model/list", params, RPC_TIMEOUT)
                .map_err(|_| "无法读取模型的思考强度目录。")?;
            let entries = response["data"].as_array().ok_or("模型目录格式不正确。")?;
            for entry in entries {
                if !entry["model"]
                    .as_str()
                    .is_some_and(|model| !model.is_empty())
                {
                    return Err("模型目录格式不正确。".into());
                }
                if let Some(options) = entry.get("supportedReasoningEfforts") {
                    if !options.as_array().is_some_and(|items| {
                        items.iter().all(|item| {
                            item["reasoningEffort"]
                                .as_str()
                                .is_some_and(|value| !value.trim().is_empty())
                        })
                    }) {
                        return Err("模型的思考强度选项格式不正确。".into());
                    }
                }
                if let Some(effort) = entry
                    .get("defaultReasoningEffort")
                    .filter(|value| !value.is_null())
                {
                    if !effort
                        .as_str()
                        .is_some_and(|value| !value.trim().is_empty())
                    {
                        return Err("模型的默认思考强度格式不正确。".into());
                    }
                }
                models.push(entry.clone());
            }
            match response.get("nextCursor") {
                None | Some(Value::Null) => return Ok(models),
                Some(Value::String(next)) if !next.is_empty() && seen.insert(next.clone()) => {
                    cursor = Some(next.clone())
                }
                _ => return Err("模型目录返回了无效或重复的分页游标。".into()),
            }
        }
    }
    #[cfg(test)]
    pub fn connect(
        workbench: &Path,
        project: &Path,
        on_event: impl Fn(CodexEvent) + Send + 'static,
    ) -> Result<Self, String> {
        Self::connect_at_with_executable(
            workbench,
            project,
            &project.join(".mixcat/codex"),
            None,
            on_event,
        )
    }

    #[cfg(test)]
    pub fn connect_at(
        workbench: &Path,
        project: &Path,
        home: &Path,
        on_event: impl Fn(CodexEvent) + Send + 'static,
    ) -> Result<Self, String> {
        Self::connect_at_with_executable(workbench, project, home, None, on_event)
    }

    pub fn connect_at_with_executable(
        workbench: &Path,
        project: &Path,
        home: &Path,
        executable: Option<&Path>,
        on_event: impl Fn(CodexEvent) + Send + 'static,
    ) -> Result<Self, String> {
        Self::open(workbench, project, home, executable, true, on_event)
    }

    pub fn reject_request(
        &self,
        token: &mixcat_engine::codex::CodexServerRequestToken,
        message: &str,
    ) {
        let _ = self
            .client
            .reject(token, json!({"code":-32000,"message":message}));
    }

    pub fn respond(
        &self,
        token: &mixcat_engine::codex::CodexServerRequestToken,
        result: Value,
    ) -> Result<(), CodexError> {
        self.client.respond(token, result)
    }

    fn open(
        workbench: &Path,
        project: &Path,
        home: &Path,
        configured_executable: Option<&Path>,
        interactive: bool,
        on_event: impl Fn(CodexEvent) + Send + 'static,
    ) -> Result<Self, String> {
        crate::paths::check_root(workbench)?;
        crate::paths::check_root(project)?;
        let project_identity = project.canonicalize().map_err(|_| "项目目录不可用。")?;
        let executable = mixcat_connection::codex_executable_with(configured_executable)
            .ok_or("无法找到 Codex，请配置 MIXCAT_CODEX 或系统 PATH。")?;
        let account = AccountOwner::shared(workbench, &executable)?;
        account.credentials(false, None)?;
        let client = Arc::new(CodexClient::with_server_requests(CodexOptions {
            executable,
            cwd: project.into(),
            home: home.into(),
        }));
        client
            .connect()
            .map_err(|_| "Codex 项目连接失败，请重新连接。")?;
        let events = client.take_events().ok_or("无法订阅原生会话。")?;
        let injected = Arc::new(Mutex::new(SessionAccount::default()));
        let native = Arc::clone(&client);
        let account_owner = Arc::clone(&account);
        let account_state = Arc::clone(&injected);
        let stopping = Arc::new(AtomicBool::new(false));
        let event_stop = Arc::clone(&stopping);
        let worker = thread::Builder::new().name("mixcat-native-events".into()).spawn(move || {
            while !event_stop.load(Ordering::Acquire) {
                let event = match events.recv_timeout(Duration::from_millis(100)) {
                    Ok(event) => event,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                };
                if let CodexEvent::ServerRequest { ref params,ref method, .. } = event {
                    if interactive && (matches!(method.as_str(),"item/commandExecution/requestApproval"|"item/fileChange/requestApproval"|"execCommandApproval"|"applyPatchApproval"|"item/tool/requestUserInput"|"item/permissions/requestApproval") ||
                        method=="mcpServer/elicitation/request" && matches!(params["mode"].as_str(),Some("url"|"form"|"openai/form"|"openaiForm"))){
                        on_event(event);
                        continue;
                    }
                    let thread_id = params["threadId"].clone();
                    let turn_id = params["turnId"].clone();
                    if let Err(message) = Self::answer_request(&native, &account_owner, &account_state, event) {
                        on_event(CodexEvent::Notification {
                            method: "error".into(),
                            params: json!({"threadId":thread_id,"turnId":turn_id,"willRetry":false,"error":{"message":message}}),
                        });
                    }
                } else {
                    let disconnected = matches!(event, CodexEvent::Disconnected { .. });
                    on_event(event);
                    if disconnected { break; }
                }
            }
        }).map_err(|_| "无法启动原生会话事件处理。")?;
        let session = Self {
            client,
            account,
            project: project_identity,
            root: project.to_owned(),
            injected,
            account_operation: Mutex::new(()),
            efforts: Mutex::new(HashMap::new()),
            catalogs: Mutex::new(HashMap::new()),
            events: Mutex::new(Some(worker)),
            stopping,
        };
        session.ensure_account()?;
        Ok(session)
    }

    pub fn ensure_account(&self) -> Result<(), String> {
        let _operation = self.account_operation.lock().unwrap();
        let credentials = self.account.credentials(false, None)?;
        let changed = {
            let injected = self.injected.lock().unwrap();
            injected.fingerprint.as_deref() != Some(credentials.fingerprint.as_str())
                || injected.account_id.as_deref() != Some(credentials.account_id.as_str())
        };
        if changed {
            let mut input = credentials.value;
            input["type"] = json!("chatgptAuthTokens");
            self.client
                .rpc("account/login/start", input, RPC_TIMEOUT)
                .map_err(|_| "当前 Codex 版本无法接入共享账号，请核对原生协议兼容性。")?;
            let mut injected = self.injected.lock().unwrap();
            injected.fingerprint = Some(credentials.fingerprint);
            injected.account_id = Some(credentials.account_id);
        }
        let result = self
            .client
            .rpc("account/read", json!({"refreshToken":false}), RPC_TIMEOUT)
            .map_err(|_| "读取项目 Codex 账号失败，请重新连接。")?;
        if !result["account"].is_object() {
            return Err(LOGIN_REQUIRED.into());
        }
        Ok(())
    }

    pub fn prepare(
        &self,
        task: &Value,
        project: &Path,
        tools: Option<&crate::mcp::Connection>,
    ) -> Result<PreparedThread, String> {
        self.prepare_session(task, project, tools, false)
    }

    pub fn prepare_feed(
        &self,
        run: &Value,
        workspace: &Path,
        tools: &crate::mcp::Connection,
    ) -> Result<PreparedThread, String> {
        self.prepare_session(run, workspace, Some(tools), true)
    }

    fn prepare_session(
        &self,
        task: &Value,
        project: &Path,
        tools: Option<&crate::mcp::Connection>,
        feed: bool,
    ) -> Result<PreparedThread, String> {
        if project.canonicalize().map_err(|_| "项目目录不可用。")? != self.project {
            return Err("原生会话属于不同项目。".into());
        }
        let node = &task[if feed {
            "capabilitiesSnapshot"
        } else {
            "sessionSnapshot"
        }];
        if !node.is_object() {
            return Err("任务缺少执行会话配置快照。".into());
        }
        if has_selections(node) {
            crate::capabilities::inputs(self, project, node)?;
        } else {
            self.ensure_account()?;
        }
        let mut effort = node["reasoningEffort"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let requested_effort = effort.clone();
        let model = node["model"].as_str().filter(|value| !value.is_empty());
        let explicit_effort = effort.is_some();
        let models = if feed && model.is_some() {
            self.model_catalog()?
        } else if explicit_effort {
            Vec::new()
        } else {
            self.model_catalog().unwrap_or_default()
        };
        if feed {
            if let Some(id) = model {
                let selected = models
                    .iter()
                    .find(|m| m["model"] == id)
                    .ok_or("所选模型不在原生目录中。")?;
                if let Some(ref value) = effort {
                    if !selected["supportedReasoningEfforts"]
                        .as_array()
                        .is_some_and(|options| {
                            options
                                .iter()
                                .any(|item| item["reasoningEffort"] == value.as_str())
                        })
                    {
                        return Err("所选思考强度不在模型能力目录中。".into());
                    }
                } else {
                    effort = selected["defaultReasoningEffort"]
                        .as_str()
                        .map(str::to_owned);
                }
            } else if explicit_effort {
                return Err("请为思考强度选择原生模型。".into());
            }
        } else if !explicit_effort {
            effort = model.and_then(|model| default_effort(&models, model));
        }
        let mut config = json!({});
        if let Some(connection) = tools {
            let server = if feed { "mixcat_feed" } else { "mixcat" };
            config["mcp_servers"] = json!({(server):connection.config});
            if feed {
                if let Some(servers) = task["feedServers"].as_object() {
                    config["mcp_servers"]
                        .as_object_mut()
                        .unwrap()
                        .extend(servers.clone());
                }
            }
        }
        if let Some(effort) = &effort {
            config["model_reasoning_effort"] = json!(effort);
        }
        if cfg!(windows) {
            let readiness = self
                .client
                .rpc("windowsSandbox/readiness", json!({}), RPC_TIMEOUT)
                .map_err(|_| "无法核对原生 Windows 执行环境。")?;
            if readiness["status"] == "notConfigured" {
                config["windows.sandbox"] = json!("unelevated");
            }
        }
        let mut params = json!({"cwd":project,"config":config,"sandbox":"workspace-write","approvalPolicy":"on-request",
            "developerInstructions":format!("你是 Mixcat 项目执行会话「{}」。\n职责：{}\n用户可自由与本会话交流，正常回复即可完成本轮。普通会话结束只完成当前执行，不表示整个项目或关联 Issue 已验收。",node["name"].as_str().unwrap_or(""),node["instructions"].as_str().unwrap_or(""))});
        if let Some(model) = model {
            params["model"] = json!(model);
        }
        if feed {
            params["developerInstructions"] =
                json!(crate::agent_protocol::FEED_DEVELOPER_INSTRUCTIONS);
        } else {
            if let Some(issue) = node.get("issueContext").filter(|v| v.is_object()) {
                let instructions = params["developerInstructions"].as_str().unwrap_or_default();
                params["developerInstructions"] = json!(format!(
                    "{instructions}\n当前会话 1:1 绑定主 Issue：@{} {}（状态：{}，类型：{}，优先级：{}）\nIssue 正文：\n{}\n验收条件：\n{}",
                    issue["identifier"].as_str().unwrap_or("I-0"),
                    issue["title"].as_str().unwrap_or(""),
                    issue["status"].as_str().unwrap_or("open"),
                    issue["issueType"].as_str().unwrap_or("task"),
                    issue["priority"].as_str().unwrap_or("normal"),
                    issue["body"].as_str().unwrap_or(""),
                    issue["acceptance"].as_str().unwrap_or("")
                ));
            }
            if tools.is_some() {
                let instructions = params["developerInstructions"].as_str().unwrap_or_default();
                params["developerInstructions"] = json!(format!("{instructions}\n按需使用可用的 get_project_context 查询当前项目、会话与关联 Issue；使用 search_project_items/get_project_item/update_project_item 维护共享 Issue 与 Markdown 文档；需要用户确认或回答时调用 request_review（kind 为 question 或 review，可选稳定 review_key），提交后正常结束本轮等待用户在当前会话继续。"));
            }
            if node["tools"].as_array().is_some_and(|tools| {
                tools.iter().any(|tool| {
                    tool.as_str()
                        .is_some_and(|name| crate::state::COMFY_TOOLS.contains(&name))
                })
            }) {
                let instructions = params["developerInstructions"].as_str().unwrap_or_default();
                params["developerInstructions"] = json!(format!(
                    "{instructions}\n{}",
                    include_str!("../comfy-instructions.txt").trim_end()
                ));
            }
        }
        let thread_field = if feed { "threadId" } else { "nativeThreadId" };
        let existing = task[thread_field].as_str().filter(|id| !id.is_empty());
        let catalog = tools
            .map(|connection| connection.catalog.as_str())
            .unwrap_or_default();
        let method = if let Some(id) = existing {
            let changed = self
                .catalogs
                .lock()
                .unwrap()
                .get(id)
                .is_some_and(|previous| previous != catalog);
            if changed {
                self.client
                    .rpc("thread/unsubscribe", json!({"threadId":id}), RPC_TIMEOUT)
                    .map_err(|_| "无法更新原生会话的节点工具目录。")?;
            }
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            "thread/start"
        };
        let result = self
            .client
            .rpc(method, params, RPC_TIMEOUT)
            .map_err(|_| "原生会话准备失败，请核对已保存的 Thread。")?;
        let thread_id = result["thread"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("Codex 没有返回会话标识。")?;
        if existing.is_some_and(|expected| expected != thread_id) {
            return Err("原生会话返回了不同的 Thread，请先核对。".into());
        }
        self.catalogs
            .lock()
            .unwrap()
            .insert(thread_id.to_owned(), catalog.to_owned());
        if !explicit_effort {
            if let Some(actual) = result["model"].as_str() {
                effort = if feed {
                    models
                        .iter()
                        .find(|m| m["model"] == actual)
                        .and_then(|m| m["defaultReasoningEffort"].as_str())
                        .map(str::to_owned)
                } else {
                    default_effort(&models, actual)
                };
            }
            if effort.is_none() && task["previousEffortOverride"] == true {
                return Err(
                    "无法确认模型的默认思考强度，请刷新模型目录或明确选择思考强度后重试。".into(),
                );
            }
        }
        self.efforts
            .lock()
            .unwrap()
            .insert(thread_id.into(), effort.clone());
        self.ensure_account()?;
        let native = self.client.info();
        let actual_model = result["model"].as_str();
        let selections = crate::capabilities::provenance(project, node);
        let provenance = json!({
            "requestedModel":model,"actualModel":actual_model,
            "requestedReasoningEffort":requested_effort,"resolvedReasoningEffort":effort,
            "native":{"executable":native.executable,"version":native.version,"initialize":native.initialize},
            "skills":selections["skills"],"plugins":selections["plugins"]
        });
        let configuration = result.get("sandbox").filter(|sandbox| !sandbox.is_null()).map(|sandbox| {
            let policy = result["approvalPolicy"].as_str().unwrap_or("原生默认");
            let text = if sandbox["type"] == "readOnly" {
                "原生会话当前仍为只读；文件修改能力尚未启用。".into()
            } else {
                format!("原生会话权限：{}；审批策略：{policy}",sandbox["type"].as_str().unwrap_or("未知"))
            };
            json!({
                "type":"sessionConfiguration","text":text,
                "cwd":result.get("cwd").filter(|value| value.is_string()).cloned().unwrap_or_else(|| json!(project)),
                "model":actual_model.or(model),"sandbox":sandbox,
                "approvalPolicy":result.get("approvalPolicy").cloned().unwrap_or(Value::Null),
                "activePermissionProfile":result.get("activePermissionProfile").cloned().unwrap_or(Value::Null)
            })
        });
        Ok(PreparedThread {
            id: thread_id.into(),
            provenance,
            configuration,
        })
    }

    pub fn start_turn(&self, task: &Value, thread_id: &str) -> Result<String, CodexError> {
        let continuing = task["previousTurnIds"]
            .as_array()
            .is_some_and(|ids| !ids.is_empty());
        let mut input = if continuing {
            vec![
                json!({"type":"text","text":"用户已继续这个暂停的会话。请基于当前会话历史继续尚未完成的任务，先核对已经执行的步骤和结果；不要从头重做，不要重复已经完成的工具或外部操作。","text_elements":[]}),
            ]
        } else if let Some(input) = task["nativeInput"]
            .as_array()
            .filter(|input| !input.is_empty())
        {
            input.clone()
        } else {
            vec![
                json!({"type":"text","text":task["instruction"].as_str().unwrap_or(""),"text_elements":[]}),
            ]
        };
        if !continuing && task["retryOfTaskId"].is_string() {
            input.push(json!({"type":"text","text":crate::workflow_state::RETRY_INSTRUCTION,"text_elements":[]}));
        }
        if has_selections(&task["sessionSnapshot"]) {
            let selected =
                crate::capabilities::inputs(self, &self.root, &task["sessionSnapshot"])
                    .map_err(|e| dispatch_error(&e, "not-sent"))?;
            for item in selected {
                if !input
                    .iter()
                    .any(|part| part["type"] == item["type"] && part["path"] == item["path"])
                {
                    input.push(item);
                }
            }
        }
        for part in &mut input {
            let Some(part) = part.as_object_mut() else {
                return Err(dispatch_error("消息内容块格式不正确。", "not-sent"));
            };
            part.remove("mixcatAttachment");
        }
        self.launch(thread_id, input, &task["sessionSnapshot"]["model"])
    }

    pub fn launch(
        &self,
        thread_id: &str,
        input: Vec<Value>,
        model: &Value,
    ) -> Result<String, CodexError> {
        let mut params = json!({"threadId":thread_id,"input":input});
        if let Some(model) = model.as_str().filter(|model| !model.is_empty()) {
            params["model"] = json!(model);
        }
        if let Some(Some(effort)) = self.efforts.lock().unwrap().get(thread_id) {
            params["effort"] = json!(effort);
        }
        let response = self.client.rpc("turn/start", params, RPC_TIMEOUT)?;
        response["turn"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| dispatch_error("原生启动结果缺少轮次，需要核对。", "unknown"))
    }

    pub fn interrupt(&self, thread_id: &str, turn_id: &str) -> Result<(), CodexError> {
        self.client.rpc(
            "turn/interrupt",
            json!({"threadId":thread_id,"turnId":turn_id}),
            RPC_TIMEOUT,
        )?;
        Ok(())
    }

    fn answer_request(
        client: &CodexClient,
        account: &AccountOwner,
        injected: &Mutex<SessionAccount>,
        event: CodexEvent,
    ) -> Result<(), String> {
        let CodexEvent::ServerRequest {
            method,
            params,
            token,
            ..
        } = event
        else {
            return Err("仅能答复原生请求。".into());
        };
        if method == "currentTime/read" {
            return client
                .respond(&token, current_time())
                .map_err(|error| error.message);
        }
        if method == "account/chatgptAuthTokens/refresh" {
            let prior = {
                let injected = injected.lock().unwrap();
                (injected.fingerprint.clone(), injected.account_id.clone())
            };
            let previous = params["previousAccountId"].as_str();
            let rejected = if params["reason"] == "unauthorized"
                && previous.is_none_or(|id| Some(id) == prior.1.as_deref())
            {
                prior.0.as_deref()
            } else {
                None
            };
            match account.credentials(true, rejected) {
                Ok(credentials) if previous.is_none_or(|id| id == credentials.account_id) => {
                    let mut injected = injected.lock().unwrap();
                    if injected.account_id != prior.1 || injected.fingerprint != prior.0 {
                        let _ = client.reject(
                            &token,
                            json!({"code":-32000,"message":"账号已更新，请重新核对当前原生请求。"}),
                        );
                        return Ok(());
                    }
                    client
                        .respond(&token, credentials.value)
                        .map_err(|error| error.message)?;
                    injected.fingerprint = Some(credentials.fingerprint);
                    injected.account_id = Some(credentials.account_id);
                    return Ok(());
                }
                _ => {
                    let _ = client.reject(&token, json!({"code":-32000,"message":"共享账号刷新失败，请在设置中核对登录状态。"}));
                    return Err("共享账号刷新失败，请在设置中核对登录状态。".into());
                }
            }
        }
        client
            .reject(
                &token,
                json!({"code":-32601,"message":"此原生审批或交互请求尚未迁移到 Rust 工作台。"}),
            )
            .map_err(|error| error.message)?;
        Err(format!("原生请求尚未接入：{method}"))
    }

    pub fn close(&self) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        self.client.close().map_err(|error| error.message)?;
        if let Some(events) = self.events.lock().unwrap().take() {
            events.join().map_err(|_| "原生会话事件处理异常退出。")?;
        }
        Ok(())
    }
}

fn has_selections(node: &Value) -> bool {
    ["skills", "plugins"]
        .iter()
        .any(|key| node[*key].as_array().is_some_and(|v| !v.is_empty()))
}

impl Drop for NativeSession {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        env,
        ffi::OsString,
        fs,
        path::PathBuf,
        sync::{
            atomic::{AtomicUsize, Ordering},
            mpsc, Mutex, MutexGuard,
        },
        time::Instant,
    };

    pub(crate) static ENVIRONMENT: Mutex<()> = Mutex::new(());
    static NEXT_FIXTURE: AtomicUsize = AtomicUsize::new(0);

    struct Fixture {
        root: PathBuf,
        workbench: PathBuf,
        project: PathBuf,
        host: PathBuf,
        previous: Vec<(&'static str, Option<OsString>)>,
        _environment: MutexGuard<'static, ()>,
    }

    impl Fixture {
        fn new() -> Self {
            let environment = ENVIRONMENT.lock().unwrap_or_else(|e| e.into_inner());
            let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.runtime/issue501");
            crate::paths::check_root(&parent).unwrap();
            fs::create_dir_all(&parent).unwrap();
            let root = parent.join(format!(
                "native-session-{}-{}",
                std::process::id(),
                NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).unwrap();
            let root = fs::canonicalize(root).unwrap();
            #[cfg(windows)]
            let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
            let workbench = root.join("workbench");
            let project = workbench.join("project");
            let host = root.join("host");
            fs::create_dir_all(&project).unwrap();
            fs::create_dir(&host).unwrap();
            for cwd in [&workbench, &project] {
                fs::write(cwd.join("app-server"), SERVER).unwrap();
            }
            let node = env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into());
            let previous = ["MIXCAT_CODEX", "MIXCAT_HOST_CODEX_HOME"]
                .into_iter()
                .map(|key| (key, env::var_os(key)))
                .collect();
            env::set_var("MIXCAT_CODEX", node);
            env::set_var("MIXCAT_HOST_CODEX_HOME", &host);
            let fixture = Self {
                root,
                workbench,
                project,
                host,
                previous,
                _environment: environment,
            };
            fixture.host_tokens("host-access");
            fixture
        }
        fn host_tokens(&self, value: &str) {
            fs::write(self.host.join("auth.json"), json!({"tokens":{"access_token":value,"account_id":"fixture-account","refresh_token":"host-owned-refresh"}}).to_string()).unwrap();
        }
        fn calls(&self, cwd: &Path) -> Vec<Value> {
            fs::read_to_string(cwd.join("calls.jsonl"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }
        fn task(&self) -> Value {
            json!({"id":"task-1","sessionId":"session-1","instruction":"检查文档","input":null,
                "nativeThreadId":"existing-thread","sessionSnapshot":{"id":"session-1","name":"审阅","instructions":"Read documents","tools":[],"model":"fixture-model","reasoningEffort":"high","skills":[],"plugins":[]}})
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for (key, previous) in &self.previous {
                match previous {
                    Some(value) => env::set_var(key, value),
                    None => env::remove_var(key),
                }
            }
            let parent = fs::canonicalize(
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.runtime/issue501"),
            )
            .unwrap();
            assert!(fs::canonicalize(&self.root).unwrap().starts_with(parent));
            crate::paths::check_path(&self.root).unwrap();
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    const SERVER: &str = r#"
import {createInterface} from 'node:readline';
import {appendFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
const write=v=>process.stdout.write(JSON.stringify(v)+'\n');
 let tokens;
 const requests = new Map();
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(!m.method){
  const waiting=requests.get(m.id);
  if(waiting){requests.delete(m.id);write(waiting);return;}
  write({method:'fixture/reply',params:m});return;
 }
 if(m.method==='initialized')return;
 appendFileSync('calls.jsonl',JSON.stringify({method:m.method,params:m.params})+'\n');
 let result={};
 if(m.method==='initialize') result={userAgent:'native-session-fixture'};
 if(m.method==='account/login/start') tokens=m.params;
 if(m.method==='account/read'){
  const auth=process.env.CODEX_HOME+'/auth.json';
  if(existsSync(auth)){
   if(m.params.refreshToken && existsSync('refresh-token.txt')){
    const state=JSON.parse(readFileSync(auth,'utf8'));state.tokens.access_token=readFileSync('refresh-token.txt','utf8');writeFileSync(auth,JSON.stringify(state));
   }
   result={account:{email:'own@fixture.invalid',planType:'plus'}};
  }else result={account:tokens?{email:'project@fixture.invalid'}:null};
 }
 if(m.method==='model/list'){
  if(existsSync('fail-model-list')){write({id:m.id,error:{code:-32601,message:'Catalog unavailable'}});return;}
  result=existsSync('models.json')?JSON.parse(readFileSync('models.json','utf8')):{data:[],nextCursor:null};
 }
 if(m.method==='thread/resume'||m.method==='thread/start') {
  result={thread:{id:m.params.threadId??'created-thread'},model:existsSync('session-model.txt')?readFileSync('session-model.txt','utf8'):'fixture-model'};
  if(existsSync('thread-result.json'))Object.assign(result,JSON.parse(readFileSync('thread-result.json','utf8')));
 }
 if(m.method==='turn/start') result={turn:{id:'turn-1'}};
 if(m.method==='probe/request'){
  write({id:m.id,result:{}});
  write({id:'host-request',method:m.params.method,params:m.params.params??{}});return;
 }
 if(m.method==='account/read' && existsSync('pause-account-read')){
  writeFileSync('account-read-pending','');
  const timer=setInterval(()=>{if(existsSync('release-account-read')){clearInterval(timer);write({id:m.id,result});}},10);return;
 }
 if(m.method==='account/read' && existsSync('require-time-request')){
  requests.set('clock-check',{id:m.id,result});
  write({id:'clock-check',method:'currentTime/read',params:{}});return;
 }
 write({id:m.id,result});
});
"#;

    #[test]
    fn native_session_resumes_the_existing_thread_and_keeps_the_original_input() {
        let fixture = Fixture::new();
        assert!(account_available(&fixture.workbench));
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        let mut task = fixture.task();
        task["nativeInput"] = json!([{"type":"text","text":"Hello","text_elements":[],"mixcatAttachment":{"private":"local"}}]);
        let prepared = session.prepare(&task, &fixture.project, None).unwrap();
        assert_eq!(prepared.id, "existing-thread");
        assert_eq!(session.start_turn(&task, &prepared.id).unwrap(), "turn-1");
        session.interrupt(&prepared.id, "turn-1").unwrap();
        let calls = fixture.calls(&fixture.project);
        let login = calls
            .iter()
            .find(|call| call["method"] == "account/login/start")
            .unwrap();
        assert_eq!(login["params"]["type"], "chatgptAuthTokens");
        assert_eq!(login["params"]["accessToken"], "host-access");
        assert!(login["params"].get("refresh_token").is_none());
        let resume = calls
            .iter()
            .find(|call| call["method"] == "thread/resume")
            .unwrap();
        assert_eq!(resume["params"]["threadId"], "existing-thread");
        assert_eq!(resume["params"]["model"], "fixture-model");
        assert_eq!(resume["params"]["config"]["model_reasoning_effort"], "high");
        let turn = calls
            .iter()
            .find(|call| call["method"] == "turn/start")
            .unwrap();
        assert_eq!(
            turn["params"]["input"],
            json!([{"type":"text","text":"Hello","text_elements":[]}])
        );
        assert_eq!(turn["params"]["effort"], "high");
        assert!(!fixture.project.join(".mixcat/codex/auth.json").exists());
    }

    #[test]
    fn native_time_requests_are_answered_while_connection_authentication_is_pending() {
        let fixture = Fixture::new();
        fs::write(fixture.project.join("require-time-request"), "").unwrap();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        session.ensure_account().unwrap();
        session.close().unwrap();
    }

    fn server_reply(events: &mpsc::Receiver<CodexEvent>) -> Value {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            let event = events
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .unwrap();
            if let CodexEvent::Notification { method, params } = event {
                if method == "fixture/reply" {
                    return params;
                }
            }
        }
    }

    fn refresh_request(session: &NativeSession) {
        session.client.rpc("probe/request", json!({"method":"account/chatgptAuthTokens/refresh","params":{"reason":"unauthorized","previousAccountId":"fixture-account"}}), Duration::from_secs(5)).unwrap();
    }

    #[test]
    fn host_refresh_rejects_the_delivered_token_until_the_host_file_changes() {
        let fixture = Fixture::new();
        let original = fs::read(fixture.host.join("auth.json")).unwrap();
        let (send, events) = mpsc::channel();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, move |event| {
            let _ = send.send(event);
        })
        .unwrap();
        refresh_request(&session);
        let rejected = server_reply(&events);
        assert_eq!(rejected["error"]["code"], -32000);
        assert!(!account_available(&fixture.workbench));
        assert!(session.ensure_account().is_err());
        assert_eq!(fs::read(fixture.host.join("auth.json")).unwrap(), original);
        fixture.host_tokens("replacement-access");
        assert!(account_available(&fixture.workbench));
        refresh_request(&session);
        assert_eq!(
            server_reply(&events)["result"]["accessToken"],
            "replacement-access"
        );
        assert!(session.ensure_account().is_ok());
        refresh_request(&session);
        assert_eq!(server_reply(&events)["error"]["code"], -32000);
        assert!(!account_available(&fixture.workbench));
        session.close().unwrap();
        drop(session);
        assert!(
            !account_available(&fixture.workbench),
            "closing a rejected project session cannot restore the same credentials"
        );
        assert!(NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).is_err());
    }

    #[test]
    fn saved_mixcat_credentials_refresh_through_one_account_owner_for_both_projects() {
        let fixture = Fixture::new();
        let home = fixture.workbench.join(".runtime/client/account");
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("auth.json"), json!({"tokens":{"access_token":"own-access","account_id":"fixture-account","refresh_token":"own-refresh"}}).to_string()).unwrap();
        fs::write(fixture.workbench.join("require-time-request"), "").unwrap();
        let host_before = fs::read(fixture.host.join("auth.json")).unwrap();
        let (send, events) = mpsc::channel();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, move |event| {
            let _ = send.send(event);
        })
        .unwrap();
        let other = fixture.workbench.join("other-project");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("app-server"), SERVER).unwrap();
        let second = NativeSession::connect(&fixture.workbench, &other, |_| {}).unwrap();
        fs::write(
            fixture.workbench.join("refresh-token.txt"),
            "refreshed-own-access",
        )
        .unwrap();
        refresh_request(&session);
        let reply = server_reply(&events);
        assert_eq!(reply["result"]["accessToken"], "refreshed-own-access");
        assert_eq!(reply["result"]["chatgptPlanType"], "plus");
        assert!(reply["result"].get("refresh_token").is_none());
        let account_calls = fixture.calls(&fixture.workbench);
        assert_eq!(
            account_calls
                .iter()
                .filter(|call| call["method"] == "initialize")
                .count(),
            1
        );
        assert!(
            account_calls
                .iter()
                .any(|call| call["method"] == "account/read"
                    && call["params"]["refreshToken"] == true)
        );
        assert_eq!(
            fs::read(fixture.host.join("auth.json")).unwrap(),
            host_before
        );
        second.close().unwrap();
        session.close().unwrap();
    }

    #[test]
    fn account_availability_does_not_wait_for_an_in_progress_account_rpc() {
        let fixture = Fixture::new();
        let home = fixture.workbench.join(".runtime/client/account");
        fs::create_dir_all(&home).unwrap();
        fs::write(
            home.join("auth.json"),
            json!({"tokens":{"access_token":"own-access","account_id":"fixture-account"}})
                .to_string(),
        )
        .unwrap();
        let session =
            Arc::new(NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap());
        fs::write(fixture.workbench.join("pause-account-read"), "").unwrap();
        let account = Arc::clone(&session);
        let reading = thread::spawn(move || account.ensure_account());
        let until = Instant::now() + Duration::from_secs(5);
        while !fixture.workbench.join("account-read-pending").exists() && Instant::now() < until {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(fixture.workbench.join("account-read-pending").exists());
        let (send, reply) = mpsc::channel();
        let root = fixture.workbench.clone();
        let checking = thread::spawn(move || send.send(account_available(&root)).unwrap());
        let available = reply.recv_timeout(Duration::from_secs(2));
        fs::write(fixture.workbench.join("release-account-read"), "").unwrap();
        assert!(reading.join().unwrap().is_ok());
        checking.join().unwrap();
        assert_eq!(available.unwrap(), true);
        session.close().unwrap();
    }

    #[test]
    fn a_new_thread_and_paused_continuation_do_not_replay_the_original_input() {
        let fixture = Fixture::new();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        let mut task = fixture.task();
        task["nativeThreadId"] = Value::Null;
        task["nativeInput"] = json!([{"type":"text","text":"original user input"}]);
        task["previousTurnIds"] = json!(["paused-turn"]);
        let prepared = session.prepare(&task, &fixture.project, None).unwrap();
        assert_eq!(prepared.id, "created-thread");
        session.start_turn(&task, &prepared.id).unwrap();
        let calls = fixture.calls(&fixture.project);
        let turn = calls
            .iter()
            .find(|call| call["method"] == "turn/start")
            .unwrap();
        let input = turn["params"]["input"][0]["text"].as_str().unwrap();
        assert!(input.contains("不要从头重做"));
        assert!(!input.contains("original user input"));
        task["sessionSnapshot"]["skills"] = json!([{"name":"some-skill","path":"somewhere"}]);
        let prepared = session.prepare(&task, &fixture.project, None).unwrap();
        session.start_turn(&task, &prepared.id).unwrap();
        let calls = fixture.calls(&fixture.project);
        let input = &calls
            .iter()
            .rev()
            .find(|call| call["method"] == "turn/start")
            .unwrap()["params"]["input"];
        assert_eq!(input.as_array().unwrap().len(), 2);
        assert_eq!(
            input[1],
            json!({"type":"skill","name":"some-skill","path":"somewhere"})
        );
        assert!(!input.to_string().contains("original user input"));
        session.close().unwrap();
    }

    #[test]
    fn reverting_a_reused_thread_to_an_unknown_default_requires_a_new_selection() {
        let fixture = Fixture::new();
        fs::write(fixture.project.join("fail-model-list"), "").unwrap();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        let mut task = fixture.task();
        task["sessionSnapshot"]["reasoningEffort"] = Value::Null;
        task["previousEffortOverride"] = json!(true);
        let error = session
            .prepare(&task, &fixture.project, None)
            .err()
            .expect("an unresolved default must not reuse the old Thread override");
        assert!(error.contains("默认思考强度"));
        assert!(!fixture
            .calls(&fixture.project)
            .iter()
            .any(|call| call["method"] == "turn/start"));
        session.close().unwrap();
    }

    #[test]
    fn a_legacy_node_uses_the_actual_session_model_default_after_thread_resume() {
        let fixture = Fixture::new();
        fs::write(fixture.project.join("session-model.txt"), "actual-model").unwrap();
        fs::write(fixture.project.join("models.json"), json!({"data":[
            {"model":"catalog-default","isDefault":true,"defaultReasoningEffort":"low"},
            {"model":"actual-model","defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"max"}]}
        ]}).to_string()).unwrap();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        let mut task = fixture.task();
        task["sessionSnapshot"]["model"] = Value::Null;
        task["sessionSnapshot"]["reasoningEffort"] = Value::Null;
        task["previousEffortOverride"] = json!(true);
        let prepared = session.prepare(&task, &fixture.project, None).unwrap();
        assert_eq!(prepared.provenance["requestedReasoningEffort"], Value::Null);
        assert_eq!(prepared.provenance["resolvedReasoningEffort"], "max");
        assert_eq!(prepared.provenance["actualModel"], "actual-model");
        session.start_turn(&task, &prepared.id).unwrap();
        let calls = fixture.calls(&fixture.project);
        let resume = calls
            .iter()
            .find(|call| call["method"] == "thread/resume")
            .unwrap();
        assert!(
            resume["params"]["config"]
                .get("model_reasoning_effort")
                .is_none(),
            "the catalog default is not yet the actual Thread model"
        );
        let turn = calls
            .iter()
            .find(|call| call["method"] == "turn/start")
            .unwrap();
        assert_eq!(turn["params"]["effort"], "max");
        session.close().unwrap();
    }

    #[test]
    fn prepared_threads_return_the_requested_and_actual_execution_sources() {
        let fixture = Fixture::new();
        fs::write(
            fixture.project.join("thread-result.json"),
            json!({
                "model":"actual-model","cwd":fixture.project,"sandbox":{"type":"readOnly"},
                "approvalPolicy":"on-request","activePermissionProfile":"review-profile"
            })
            .to_string(),
        )
        .unwrap();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        let prepared = session
            .prepare(&fixture.task(), &fixture.project, None)
            .unwrap();
        assert_eq!(prepared.provenance["requestedModel"], "fixture-model");
        assert_eq!(prepared.provenance["actualModel"], "actual-model");
        assert_eq!(prepared.provenance["requestedReasoningEffort"], "high");
        assert_eq!(prepared.provenance["resolvedReasoningEffort"], "high");
        assert_eq!(
            prepared.provenance["native"]["initialize"]["userAgent"],
            "native-session-fixture"
        );
        let version = prepared.provenance["native"]["version"].as_str().unwrap();
        assert!(version
            .split('.')
            .take(3)
            .all(|part| part.parse::<u32>().is_ok()));
        let executable = PathBuf::from(
            prepared.provenance["native"]["executable"]
                .as_str()
                .unwrap(),
        );
        assert_eq!(
            executable.file_name().unwrap(),
            if cfg!(windows) { "node.exe" } else { "node" }
        );
        assert_eq!(prepared.provenance["skills"], json!([]));
        assert_eq!(prepared.provenance["plugins"], json!([]));
        let configuration = prepared.configuration.unwrap();
        assert_eq!(configuration["type"], "sessionConfiguration");
        assert_eq!(configuration["cwd"], json!(fixture.project));
        assert_eq!(configuration["model"], "actual-model");
        assert_eq!(configuration["sandbox"]["type"], "readOnly");
        assert_eq!(configuration["approvalPolicy"], "on-request");
        assert_eq!(configuration["activePermissionProfile"], "review-profile");
        assert!(configuration["text"].as_str().unwrap().contains("只读"));
        session.close().unwrap();
    }

    #[test]
    fn absent_native_receipts_are_recorded_as_unknown() {
        let fixture = Fixture::new();
        fs::write(
            fixture.project.join("thread-result.json"),
            json!({"model":null}).to_string(),
        )
        .unwrap();
        let session = NativeSession::connect(&fixture.workbench, &fixture.project, |_| {}).unwrap();
        let prepared = session
            .prepare(&fixture.task(), &fixture.project, None)
            .unwrap();
        assert_eq!(prepared.provenance["requestedModel"], "fixture-model");
        assert_eq!(prepared.provenance["actualModel"], Value::Null);
        assert!(prepared.configuration.is_none());
        session.close().unwrap();
    }
}
