mod removal;
use crate::{
    agent_protocol::{AgentEvent, AgentId, AgentSession, RuntimeManager},
    native_session::AccountController,
    project::Project,
    registration,
    workflow::Workflow,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

struct Entry {
    command: Value,
    receipt: Value,
    completed: Option<Instant>,
}
pub struct Dispatcher {
    root: PathBuf,
    account: Arc<AccountController>,
    runtime_manager: Arc<RuntimeManager>,
    identities: HashMap<String, crate::deletion::DirectoryIdentity>,
    pending: HashMap<String, crate::deletion::ProjectDeletion>,
    deleting: std::collections::HashSet<String>,
    projects: Vec<Project>,
    comfy: HashMap<String, Arc<crate::comfy_host::Slot>>,
    bridge: Arc<crate::comfy_rpc::Bridge>,
    unavailable: Vec<Value>,
    selected: Option<String>,
    entries: HashMap<String, Entry>,
    latest_resets: HashMap<String, String>,
    switching_runtime: bool,
    generation: u64,
    revision: u64,
}

// Worker callbacks and the client connections share one publication order.
// No native RPC or socket write is awaited with the dispatcher locked.
pub struct Engine {
    feed: crate::feed::Feed,
    bridge: Arc<crate::comfy_rpc::Bridge>,
    runtime_manager: Arc<RuntimeManager>,
    dispatcher: Mutex<Dispatcher>,
    changed: Condvar,
}

impl Engine {
    pub fn new(mut dispatcher: Dispatcher) -> Arc<Self> {
        let account = Arc::clone(&dispatcher.account);
        let runtime_manager = Arc::clone(&dispatcher.runtime_manager);
        let feed = crate::feed::Feed::open(&dispatcher.root, Arc::clone(&runtime_manager));
        dispatcher.finish_interrupted(&feed);
        let engine = Arc::new(Self {
            feed,
            bridge: dispatcher.bridge.clone(),
            runtime_manager: Arc::clone(&runtime_manager),
            dispatcher: Mutex::new(dispatcher),
            changed: Condvar::new(),
        });
        let weak = Arc::downgrade(&engine);
        account.set_changed(move || {
            if let Some(engine) = weak.upgrade() {
                if let Ok(mut state) = engine.dispatcher.lock() {
                    state.revision += 1;
                    engine.sync_login(&state);
                    engine.changed.notify_all();
                }
            }
        });
        if runtime_manager.account_ready(runtime_manager.active()) {
            engine.feed.wake();
        }
        engine
    }

    pub fn login_pending(&self) -> bool {
        self.feed.login_pending()
    }

    pub fn active_agent(&self) -> AgentId {
        self.runtime_manager.active()
    }

    pub fn account_ready(&self, agent: AgentId) -> bool {
        self.runtime_manager.account_ready(agent)
    }

    pub fn connect_agent(
        &self,
        project: &Path,
        agent: AgentId,
        on_event: impl Fn(AgentEvent) + Send + 'static,
    ) -> Result<Arc<dyn AgentSession>, String> {
        self.runtime_manager.connect(project, agent, on_event)
    }

    pub(crate) fn comfy(&self, id: &str) -> Result<Arc<crate::comfy_host::Slot>, String> {
        self.dispatcher
            .lock()
            .map_err(|_| "引擎已关闭。")?
            .comfy_slot(id, false)
    }

    fn sync_login(&self, state: &Dispatcher) {
        if !state.account.status()["login"].is_null()
            || state
                .entries
                .values()
                .any(|entry| entry.command["type"] == "login" && entry.completed.is_none())
        {
            return;
        }
        self.feed.finish_login();
        for project in &state.projects {
            if let Project::Owned(owner) = project {
                owner.wake_after_login();
            }
        }
    }

    pub fn request(self: &Arc<Self>, request: &Value) -> Result<Value, String> {
        if let Some(result) = self.bridge.control(request) {
            return result;
        }
        if request["subscribeFeed"] == true {
            return self.feed.subscribe(request);
        }
        let mut state = self
            .dispatcher
            .lock()
            .map_err(|_| "Engine state unavailable")?;
        if let Some(command) = request.get("canvases") {
            return crate::canvases::command(&state.root, command);
        }
        if let Some(input) = request.get("comfyDetach") {
            let epoch = crate::comfy_store::validation::text(&input["generation"])?;
            if self.bridge.generation()? != epoch {
                return Err("Comfy 工作台连接已失效。".into());
            }
            let projects = input["projects"]
                .as_array()
                .ok_or("Comfy 工作区快照格式不正确。")?;
            let mut selected = Vec::new();
            for project in projects {
                let id = crate::comfy_store::validation::text(&project["projectId"])?;
                let slot = state.comfy.get(id).cloned().ok_or("Comfy 工作区已失效。")?;
                selected.push((slot, project));
            }
            drop(state);
            for (slot, project) in selected {
                slot.detach(epoch, project)?;
            }
            return Ok(Value::Null);
        }
        if let Some(input) = request.get("comfyMaintenance") {
            crate::comfy_store::validation::bounded(input)?;
            let id = crate::comfy_store::validation::text(&input["projectId"])?;
            let slot = state.comfy_slot(id, false)?;
            let root = state.root.clone();
            let project = state
                .projects
                .iter_mut()
                .find(|p| p.id() == id)
                .ok_or("找不到项目。")?;
            if input["root"] != project.state()["project"]["root"] {
                return Err("Comfy 维护属于其他项目。".into());
            }
            Workflow::own(self, &root, project)?.begin_comfy_maintenance()?;
            drop(state);
            let result = slot.maintain(input);
            self.update(id, |workflow| {
                workflow.finish_exclusive_operation();
                Ok(())
            })?;
            return result;
        }
        if let Some(guest) = request.get("comfyGuest") {
            let id = crate::comfy_store::validation::text(&guest["projectId"])?;
            let slot = state.comfy.get(id).cloned().ok_or("Comfy 工作区已失效。")?;
            drop(state);
            return slot.guest(guest);
        }
        if let Some(command) = request
            .get("comfyWorkspace")
            .or_else(|| request.get("comfyProviders"))
        {
            let id = crate::comfy_store::validation::text(&command["projectId"])?;
            let hiding = command["type"] == "layout"
                && command.get("bounds") == Some(&Value::Null)
                && request.get("comfyProviders").is_none();
            if !hiding && state.selected.as_deref() != Some(id) {
                return Err("Comfy 工作区已失效，请重新打开项目。".into());
            }
            let slot = state.comfy_slot(id, false)?;
            drop(state);
            let result = slot.command(command, request.get("comfyProviders").is_some())?;
            if hiding {
                return Ok(result);
            }
            let state = self.dispatcher.lock().map_err(|_| "引擎已关闭。")?;
            if state.selected.as_deref() != Some(id)
                || !state
                    .comfy
                    .get(id)
                    .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                return Err("Comfy 工作区已切换。".into());
            }
            return Ok(result);
        }
        if let Some(command) = request.get("documentMedia") {
            let project = if command["source"]["kind"] == "project" {
                let id = command["source"]["projectId"]
                    .as_str()
                    .ok_or("项目编号格式不正确。")?;
                let project = state
                    .projects
                    .iter()
                    .find(|p| p.id() == id)
                    .ok_or("找不到项目。")?;
                if matches!(project,Project::Owned(owner) if owner.resetting()) {
                    return Err("项目正在删除或重置，请稍后操作。".into());
                }
                Some(Path::new(
                    project.state()["project"]["root"]
                        .as_str()
                        .ok_or("项目目录缺失。")?,
                ))
            } else {
                None
            };
            return crate::document_media::command(&state.root, project, command);
        }
        if let Some(envelope) = request.get("envelope") {
            let (id, command) = Dispatcher::validate(envelope)?;
            state.prune();
            while let Some(entry) = state.entries.get(id) {
                if entry.command != *command {
                    return Err("同一命令编号不能用于不同内容。".into());
                }
                if entry.completed.is_some() {
                    return if entry.receipt["status"] == "succeeded" {
                        Ok(entry.receipt["result"].clone())
                    } else {
                        Err(entry.receipt["error"].as_str().unwrap().into())
                    };
                }
                state = self
                    .changed
                    .wait(state)
                    .map_err(|_| "Engine state unavailable")?;
            }
            let previous = state.revision;
            let reply = if crate::feed::is_command(command)
                || matches!(
                    command["type"].as_str(),
                    Some(
                        "connect"
                            | "catalog"
                            | "read_history"
                            | "reset_sessions"
                            | "connect_account"
                            | "login"
                            | "cancel_account_login"
                            | "set_agent_runtime"
                            | "delete_project"
                            | "trust_hooks"
                            | "respond_native"
                            | "steer_session_message"
                            | "retry_task"
                    )
                ) {
                match state.query(self, command, id) {
                    Ok(receiver) => {
                        state.entries.insert(
                            id.into(),
                            Entry {
                                command: command.clone(),
                                receipt: json!({"id":id,"status":"running"}),
                                completed: None,
                            },
                        );
                        drop(state);
                        let mut result = receiver
                            .recv()
                            .unwrap_or_else(|_| Err("项目执行器已停止，请重新打开工作台。".into()));
                        if command["type"] == "delete_project" && result.is_ok() {
                            result = self.complete_removal(command);
                        }
                        state = self
                            .dispatcher
                            .lock()
                            .map_err(|_| "Engine state unavailable")?;
                        if command["type"] == "set_agent_runtime" {
                            state.switching_runtime = false;
                            if result.is_ok() {
                                state.revision += 1;
                            }
                        }
                        result.map(|mut reply| {
                            reply["snapshot"] = state.snapshot(command["projectId"].as_str());
                            reply
                        })
                    }
                    Err(error) => Err(error),
                }
            } else {
                state.apply(command, self, id)
            };
            let had_waiters = state.entries.contains_key(id);
            state.finish(id, command, &reply);
            if matches!(
                command["type"].as_str(),
                Some("login" | "connect_account" | "cancel_account_login")
            ) {
                self.sync_login(&state);
            }
            if had_waiters || state.revision != previous {
                self.changed.notify_all();
            }
            return reply;
        }
        if let Some(id) = request["inspectId"].as_str() {
            return Ok(state.inspect(id));
        }
        if request["subscribe"] != true {
            return Err("Unknown engine request".into());
        }
        let project_id = request
            .get("projectId")
            .map(|v| v.as_str().ok_or("项目编号格式不正确。"))
            .transpose()?;
        if let Some(id) = project_id {
            if !state.projects.iter().any(|project| project.id() == id) {
                return Err("找不到项目。".into());
            }
        }
        let current = |d: &mut Dispatcher| {
            request["generation"] == d.generation && request["revision"] == d.revision
        };
        let (mut state, _) = self
            .changed
            .wait_timeout_while(state, Duration::from_secs(10), current)
            .map_err(|_| "Engine state unavailable")?;
        if current(&mut state) {
            return Ok(Value::Null);
        }
        Ok(json!({"kind":"full","snapshot":state.snapshot(project_id)}))
    }

    fn has_pending_turn(
        state: &Dispatcher,
        project: &str,
        session_id: &str,
        thread: Option<&str>,
    ) -> bool {
        state
            .projects
            .iter()
            .find(|p| p.id() == project)
            .is_some_and(|p| {
                p.state()["tasks"].as_array().unwrap().iter().any(|task| {
                    task["sessionId"] == session_id
                        && thread.is_none_or(|expected| task["nativeThreadId"] == expected)
                        && task["status"] == "running"
                        && task["turnId"].is_null()
                })
            })
    }

    pub fn wait_for_turn(
        &self,
        project: &str,
        session_id: &str,
        thread: &str,
    ) -> Result<(), String> {
        let locked = self
            .dispatcher
            .lock()
            .map_err(|_| "Engine state unavailable")?;
        // MCP is a separate transport. Its first request can reach us before
        // the turn/start response has committed the Turn on the stdio side.
        let (state, _) = self
            .changed
            .wait_timeout_while(locked, Duration::from_secs(10), |s| {
                Self::has_pending_turn(s, project, session_id, Some(thread))
            })
            .map_err(|_| "Engine state unavailable")?;
        if Self::has_pending_turn(&state, project, session_id, Some(thread)) {
            return Err("原生轮次仍在启动。".into());
        }
        Ok(())
    }

    pub fn active_turn_for_session(
        &self,
        project: &str,
        session_id: &str,
    ) -> Result<(String, String), String> {
        let locked = self
            .dispatcher
            .lock()
            .map_err(|_| "Engine state unavailable")?;
        let (state, _) = self
            .changed
            .wait_timeout_while(locked, Duration::from_secs(10), |s| {
                Self::has_pending_turn(s, project, session_id, None)
            })
            .map_err(|_| "Engine state unavailable")?;
        let Some(entry) = state.projects.iter().find(|p| p.id() == project) else {
            return Err("项目已关闭。".into());
        };
        entry.state()["tasks"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|task| {
                task["sessionId"] == session_id
                    && task["status"] == "running"
                    && task["nativeThreadId"]
                        .as_str()
                        .is_some_and(|v| !v.is_empty())
                    && task["turnId"].as_str().is_some_and(|v| !v.is_empty())
            })
            .map(|task| {
                (
                    task["nativeThreadId"].as_str().unwrap().to_owned(),
                    task["turnId"].as_str().unwrap().to_owned(),
                )
            })
            .ok_or_else(|| "来源任务未处于活动轮次。".into())
    }

    pub fn update<T>(
        &self,
        id: &str,
        operation: impl FnOnce(&mut Workflow) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut dispatcher = self
            .dispatcher
            .lock()
            .map_err(|_| "Engine state unavailable")?;
        let Some(Project::Owned(workflow)) = dispatcher.projects.iter_mut().find(|p| p.id() == id)
        else {
            return Err("项目已关闭。".into());
        };
        let before = workflow.version;
        let result = operation(workflow);
        if before != workflow.version {
            dispatcher.revision += 1;
            self.changed.notify_all();
        }
        result
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        if let Ok(state) = self.dispatcher.get_mut() {
            let _ = state.account.close();
        }
    }
}

impl Dispatcher {
    fn comfy_slot(
        &mut self,
        id: &str,
        removing: bool,
    ) -> Result<Arc<crate::comfy_host::Slot>, String> {
        let project = self
            .projects
            .iter()
            .find(|p| p.id() == id)
            .ok_or("找不到项目。")?;
        let summary = &project.state()["project"];
        if summary["template"] != "comfyui"
            || (!removing && matches!(project, Project::Owned(owner) if owner.resetting()))
        {
            return Err("Comfy 项目未打开。".into());
        }
        let root = Path::new(summary["root"].as_str().ok_or("项目目录缺失。")?);
        if self.identities.get(id) != Some(&crate::deletion::capture_identity(root)?) {
            return Err("项目目录已变更，请重新打开项目。".into());
        }
        Ok(self
            .comfy
            .entry(id.into())
            .or_insert_with(|| {
                Arc::new(crate::comfy_host::Slot::new(root, id, self.bridge.clone()))
            })
            .clone())
    }

    pub fn open(root: &Path) -> Result<Self, String> {
        let generation = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64;
        let (catalog, identities, pending) = removal::recover(root)?;
        let runtime_manager = Arc::new(RuntimeManager::open(root));
        let active_agent = runtime_manager.active();
        let configured_codex = runtime_manager.configured_executable(AgentId::Codex);
        Ok(Self {
            identities,
            pending,
            deleting: Default::default(),
            root: root.to_owned(),
            account: Arc::new(AccountController::new_for_agent(
                root,
                active_agent,
                configured_codex.as_deref(),
            )),
            runtime_manager,
            projects: catalog.projects,
            comfy: HashMap::new(),
            bridge: Arc::default(),
            unavailable: catalog.unavailable,
            selected: None,
            entries: HashMap::new(),
            latest_resets: HashMap::new(),
            switching_runtime: false,
            generation,
            revision: 0,
        })
    }

    fn prune(&mut self) {
        let protected = |id: &String, entry: &Entry| {
            entry.command["type"] == "reset_sessions"
                && entry.command["projectId"]
                    .as_str()
                    .and_then(|key| self.latest_resets.get(key))
                    == Some(id)
        };
        self.entries.retain(|id, entry| {
            protected(id, entry)
                || entry
                    .completed
                    .is_none_or(|at| at.elapsed() <= Duration::from_secs(120))
        });
        if self.entries.len() > 32 {
            let mut completed: Vec<_> = self
                .entries
                .iter()
                .filter(|(id, entry)| !protected(id, entry))
                .filter_map(|(id, entry)| entry.completed.map(|at| (id.clone(), at)))
                .collect();
            completed.sort_by_key(|(_, at)| *at);
            let extra = completed.len().saturating_sub(32);
            for (id, _) in completed.into_iter().take(extra) {
                self.entries.remove(&id);
            }
        }
    }

    pub fn inspect(&mut self, id: &str) -> Value {
        self.prune();
        self.entries
            .get(id)
            .map(|entry| entry.receipt.clone())
            .unwrap_or_else(|| json!({"id":id,"status":"unknown"}))
    }

    fn validate(envelope: &Value) -> Result<(&str, &Value), String> {
        let id = envelope
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 128
                    && id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            })
            .ok_or("命令编号或内容不正确。")?;
        let command = envelope
            .get("command")
            .filter(|command| {
                command.is_object() && command.to_string().encode_utf16().count() <= 1_000_000
            })
            .ok_or("命令编号或内容不正确。")?;
        Ok((id, command))
    }

    fn query(
        &mut self,
        engine: &Arc<Engine>,
        command: &Value,
        action_id: &str,
    ) -> Result<std::sync::mpsc::Receiver<Result<Value, String>>, String> {
        if command["type"] == "set_agent_runtime" {
            if self.switching_runtime {
                return Err("正在切换全局 Agent 运行时，请稍后再试。".into());
            }
            let agent = command["agent"]
                .as_str()
                .and_then(AgentId::parse)
                .ok_or("不支持的 Agent 运行时类型。")?;
            let executable = match command.get("executable") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(Value::String(text)) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        Some(None)
                    } else {
                        crate::agent_protocol::validate_executable_override(agent, trimmed)?;
                        Some(Some(trimmed.to_owned()))
                    }
                }
                _ => return Err("CLI 可执行文件路径格式不正确。".into()),
            };
            if engine.login_pending()
                || self
                    .projects
                    .iter()
                    .any(|p| p.is_busy_for_runtime_switch())
            {
                return Err(
                    "请先完成、停止或处理所有未完成的项目任务、待核对事项及正在执行的操作后，再切换全局 Agent 运行时。"
                        .into(),
                );
            }
            engine.feed.begin_runtime_switch()?;
            let closers: Vec<_> = self
                .projects
                .iter()
                .filter_map(|p| match p {
                    Project::Owned(owner) => owner.request_close_session(),
                    Project::Snapshot(_) => None,
                })
                .collect();
            let (tx, rx) = std::sync::mpsc::channel();
            let manager = Arc::clone(&self.runtime_manager);
            let previous_agent = manager.active();
            let feed = engine.feed.clone();
            let account = Arc::clone(&self.account);
            let spawned = std::thread::Builder::new()
                .name("mixcat-runtime-switch".into())
                .spawn(move || {
                    let outcome = (|| {
                        for closer in closers {
                            closer
                                .recv()
                                .map_err(|_| "关闭已有项目原生会话失败，请重试。".to_owned())??;
                        }
                        feed.close_all_runtimes()?;
                        let disconnected_codex = agent != AgentId::Codex;
                        if disconnected_codex {
                            account.disconnect_idle()?;
                        }
                        let exe_arg = executable.as_ref().map(|opt| opt.as_deref());
                        if let Err(error) = manager.update(agent, exe_arg) {
                            if disconnected_codex && previous_agent == AgentId::Codex {
                                account.restore_if_saved();
                            }
                            return Err(error);
                        }
                        if agent == AgentId::Codex {
                            account.restore_if_saved();
                        }
                        Ok(json!({}))
                    })();
                    feed.finish_runtime_switch(outcome.is_ok());
                    let _ = tx.send(outcome);
                });
            if let Err(error) = spawned {
                engine.feed.finish_runtime_switch(false);
                return Err(error.to_string());
            }
            self.switching_runtime = true;
            return Ok(rx);
        }
        if self.switching_runtime {
            return Err("正在切换全局 Agent 运行时，请稍后再试。".into());
        }
        if crate::feed::is_command(command) {
            let (tx, rx) = std::sync::mpsc::channel();
            let (feed, account, command) =
                (engine.feed.clone(), self.account.clone(), command.clone());
            std::thread::Builder::new()
                .name("mixcat-feed-command".into())
                .spawn(move || {
                    let _ = tx.send(feed.command(&command, &account));
                })
                .map_err(|e| e.to_string())?;
            return Ok(rx);
        }
        if matches!(
            command["type"].as_str(),
            Some("connect_account" | "login" | "cancel_account_login")
        ) {
            let active = self.runtime_manager.active();
            if active != AgentId::Codex {
                return Err(format!(
                    "当前全局 Agent 运行时为 {}，仅在切回 Codex 后管理 Codex 账号。",
                    active.display_name()
                ));
            }
            if command["type"] == "login"
                && self.projects.iter().any(|p| {
                    p.state()["tasks"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|t| t["status"] == "running" && t["mode"] == "codex")
                })
            {
                return Err("请先暂停或等待正在执行的 Codex 任务结束，再登录账号。".into());
            }
            if command["type"] == "login" {
                engine.feed.begin_login()?;
            }
            let (tx, rx) = std::sync::mpsc::channel();
            let (account, command, id) = (
                Arc::clone(&self.account),
                command.clone(),
                action_id.to_owned(),
            );
            std::thread::Builder::new()
                .name("mixcat-account-command".into())
                .spawn(move || {
                    let _ = tx.send(account.command(&command, &id));
                })
                .map_err(|e| e.to_string())?;
            return Ok(rx);
        }
        let id = command["projectId"].as_str().ok_or("必须指定项目。")?;
        if command["type"] == "delete_project" && self.check_removal(id, command)? {
            let (tx, rx) = std::sync::mpsc::channel();
            let _ = tx.send(Ok(json!({})));
            return Ok(rx);
        }
        let project = self
            .projects
            .iter_mut()
            .find(|item| item.id() == id)
            .ok_or("找不到项目。")?;
        if command["type"] == "retry_task"
            && project.state()["project"]["mode"] == "codex"
            && engine.login_pending()
        {
            return Err("正在等待 Codex 登录，请在授权结束后再执行。".into());
        }
        Workflow::query(engine, &self.root, project, command, action_id)
    }

    fn finish(&mut self, id: &str, command: &Value, result: &Result<Value, String>) {
        if command["type"] == "reset_sessions" {
            if let Some(project) = command["projectId"].as_str() {
                if self.projects.iter().any(|p| p.id() == project) {
                    self.latest_resets.insert(project.into(), id.into());
                }
            }
        }
        let receipt = match result {
            Ok(value) => json!({"id":id,"status":"succeeded","result":value}),
            Err(error) => json!({"id":id,"status":"failed","error":error}),
        };
        self.entries.insert(
            id.into(),
            Entry {
                command: command.clone(),
                receipt,
                completed: Some(Instant::now()),
            },
        );
    }

    fn create(&mut self, command: &Value, engine: &Arc<Engine>) -> Result<Value, String> {
        let root = registration::directory(&self.root, command)?;
        if self.pending.values().any(|record| record.contains(&root)) {
            return Err("该目录的项目删除尚未完成，请先重试删除。".into());
        }
        let identity = crate::deletion::capture_identity(&root)?;
        let matches_root = |record: &Value| {
            record["root"]
                .as_str()
                .is_some_and(|p| registration::same_root(Path::new(p), &root))
        };
        let mut created = false;
        let id = if let Some(project) = self
            .projects
            .iter()
            .find(|p| matches_root(&p.state()["project"]))
        {
            project.id().to_string()
        } else {
            let default_mode = self.runtime_manager.active().as_str();
            let (store, new) = registration::register(
                &root,
                command,
                self.unavailable.iter().any(matches_root),
                default_mode,
            )?;
            let id = store.current()["project"]["id"]
                .as_str()
                .ok_or("缺少项目编号。")?
                .to_owned();
            if self.projects.iter().any(|p| p.id() == id) {
                return Err("该项目编号已经登记在其他目录。".into());
            }
            let owner = Workflow::from_store(engine, &self.root, store)?;
            if crate::deletion::capture_identity(&root)? != identity {
                return Err("项目目录已经发生变化，请重新核对。".into());
            }
            registration::write_catalog(&self.root, &root)?;
            self.identities.insert(id.clone(), identity);
            self.unavailable.retain(|record| !matches_root(record));
            self.projects.push(Project::Owned(Box::new(owner)));
            created = new;
            id
        };
        self.selected = Some(id);
        self.revision += 1;
        if !created {
            let project = self
                .projects
                .iter_mut()
                .find(|p| Some(p.id()) == self.selected.as_deref())
                .unwrap();
            Workflow::settle_documents(engine, &self.root, project)?;
        }
        let mut result = json!({"snapshot":self.snapshot(None)});
        result["projectCreated"] = json!(created);
        Ok(result)
    }

    fn apply(
        &mut self,
        command: &Value,
        engine: &Arc<Engine>,
        action_id: &str,
    ) -> Result<Value, String> {
        if command["type"] == "create_project" {
            return self.create(command, engine);
        }
        if command["type"] == "create_demo" {
            return Err("该旧版工作流命令已下线。".into());
        }
        if matches!(command["type"].as_str(), Some("get_notes" | "update_note")) {
            let mut reply = crate::notes::command(&self.root, command)?;
            reply["snapshot"] = self.snapshot(None);
            return Ok(reply);
        }
        if matches!(
            command["type"].as_str(),
            Some("get_personal_todos" | "save_personal_todo" | "delete_personal_todo")
        ) {
            let mut reply = crate::personal_todos::command(&self.root, command)?;
            reply["snapshot"] = self.snapshot(None);
            return Ok(reply);
        }
        let requested = command
            .get("projectId")
            .map(|value| value.as_str().ok_or("项目编号格式不正确。"))
            .transpose()?;
        if command["type"] != "snapshot" {
            if self.switching_runtime
                && matches!(
                    command["type"].as_str(),
                    Some("start" | "send_message" | "resume_session")
                )
            {
                return Err("正在切换全局 Agent 运行时，请稍后再试。".into());
            }
            let id = requested.ok_or("必须指定项目。")?;
            let project = self
                .projects
                .iter_mut()
                .find(|p| p.id() == id)
                .ok_or("找不到项目。")?;
            if matches!(
                command["type"].as_str(),
                Some("search_project_items" | "get_project_item" | "update_project_item")
            ) {
                let owner = Workflow::own(engine, &self.root, project)?;
                let version = owner.version;
                let result = owner.project_items(command);
                if owner.version != version {
                    self.revision += 1;
                }
                let mut reply = result?;
                reply["snapshot"] = self.snapshot(requested);
                return Ok(reply);
            }
            Workflow::apply(engine, &self.root, project, command, action_id)?;
            self.revision += 1;
        } else if let Some(id) = requested {
            if !self.projects.iter().any(|project| project.id() == id) {
                return Err("找不到项目。".into());
            }
            if command["background"] != true {
                let project = self.projects.iter_mut().find(|p| p.id() == id).unwrap();
                Workflow::settle_documents(engine, &self.root, project)?;
                self.selected = Some(id.into());
                self.revision += 1;
            }
        }
        Ok(json!({"snapshot":self.snapshot(requested)}))
    }

    fn snapshot(&self, requested: Option<&str>) -> Value {
        let selected_id = requested.or(self.selected.as_deref());
        let selected = self
            .projects
            .iter()
            .find(|project| Some(project.id()) == selected_id);
        let active_agent = self.runtime_manager.active();
        let runtime = match selected {
            Some(Project::Owned(workflow)) => {
                let mode = crate::project::effective_mode(workflow.state(), active_agent);
                let ready = AgentId::parse(mode)
                    .map(|agent| self.runtime_manager.account_ready(agent))
                    .unwrap_or(true);
                workflow.runtime_status(ready, active_agent)
            }
            _ => Value::Null,
        };
        let selected = selected
            .map(|project| project.snapshot_for(active_agent))
            .unwrap_or(Value::Null);
        let mut projects: Vec<_> = self
            .projects
            .iter()
            .map(|project| project.summary_for(active_agent))
            .collect();
        projects.extend(self.unavailable.iter().cloned());
        projects.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
        json!({"generation":self.generation,"revision":self.revision,"projects":projects,"selected":selected,"runtime":runtime,
            "account":self.account.status(),"agentRuntime":self.runtime_manager.status(&self.account)})
    }
}
