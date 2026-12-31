#[path = "content.rs"]
mod content;
use crate::{
    agent_protocol::{AgentEvent, AgentId, AgentRequestToken, AgentSession},
    commands::Engine,
    mcp::Gateway,
    project::Project,
    workflow_state as state,
};
use chrono::{DateTime, SecondsFormat, Utc};
use mixcat_engine::store::ProjectStore;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Weak},
    thread,
    time::SystemTime,
};

pub fn now() -> String {
    DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true)
}

enum Signal {
    Wake,
    StopSession(String),
    Native(u64, AgentEvent),
    Query(Query, mpsc::Sender<Result<Value, String>>),
    CloseSession(mpsc::Sender<Result<(), String>>),
}

struct Query {
    command: Value,
    action_id: String,
    target_session_id: Option<String>,
    session_stop_epoch: u64,
    project_epoch: u64,
}

const REQUEST_GONE: &str = "原生请求已经结束或连接已断开，请刷新状态。";

struct Request {
    public: Value,
    token: AgentRequestToken,
}

pub struct Workflow {
    store: ProjectStore,
    admitted: HashSet<String>,
    wake: mpsc::Sender<Signal>,
    pub version: u64,
    connected: bool,
    generation: u64,
    stop_epochs: HashMap<String, u64>,
    project_epoch: u64,
    execution_error: Option<String>,
    resetting: bool,
    pending_queries: usize,
    requests: Vec<Request>,
    fresh_threads: HashSet<String>,
}

impl Workflow {
    pub fn can_steer(&self, task: &Value) -> bool {
        self.connected
            && self.execution_error.is_none()
            && state::controls::steering_target(self.state(), task).is_some()
    }

    pub fn pending_requests(&self) -> Vec<&Value> {
        self.requests.iter().map(|r| &r.public).collect()
    }

    pub fn wake_after_login(&self) {
        let _ = self.wake.send(Signal::Wake);
    }

    pub fn state(&self) -> &Value {
        self.store.current()
    }

    fn session_stop_epoch(&self, session_id: &str) -> u64 {
        self.stop_epochs.get(session_id).copied().unwrap_or(0)
    }

    pub fn runtime_status(&self, account_available: bool, active_agent: AgentId) -> Value {
        let mode = crate::project::effective_mode(self.state(), active_agent);
        json!({
            "mode": mode,
            "connected": self.connected,
            "authenticated": self.connected && account_available,
            "error": self.execution_error,
            "accountLabel": null
        })
    }

    pub fn is_busy_for_runtime_switch(&self) -> bool {
        self.resetting
            || self.pending_queries != 0
            || !self.requests.is_empty()
            || crate::project::has_unfinished_work(self.state())
    }

    pub fn request_close_session(&self) -> Option<mpsc::Receiver<Result<(), String>>> {
        if !self.connected {
            return None;
        }
        let (tx, rx) = mpsc::channel();
        self.wake.send(Signal::CloseSession(tx)).ok().map(|_| rx)
    }

    pub fn apply(
        engine: &Arc<Engine>,
        workbench: &Path,
        project: &mut Project,
        command: &Value,
        action_id: &str,
    ) -> Result<(), String> {
        let action = command["type"].as_str().ok_or("命令格式不正确。")?;
        match action {
            "start" | "send_message" | "resume_session" => {
                let target_mode = if action == "resume_session" {
                    project.state()["project"]["mode"]
                        .as_str()
                        .unwrap_or("codex")
                } else {
                    command["mode"].as_str().unwrap_or("codex")
                };
                if let Some(agent) = AgentId::parse(target_mode) {
                    let active = engine.active_agent();
                    if agent != active {
                        return Err(format!(
                            "当前全局 Agent 运行时为 {}，不能执行 {} 任务；请先在设置中切换或处理已有未完成任务。",
                            active.display_name(),
                            agent.display_name()
                        ));
                    }
                    if agent == AgentId::Codex && engine.login_pending() {
                        return Err("正在等待 Codex 登录，请在授权结束后再执行。".into());
                    }
                    if !engine.account_ready(agent) {
                        return Err(match agent {
                            AgentId::Codex => "请先在设置中连接并登录客户端 Codex 账号。".into(),
                            AgentId::Antigravity => {
                                "无法找到 Antigravity CLI（agy），请安装 agy、配置 MIXCAT_AGY 或在设置中指定路径。".into()
                            }
                        });
                    }
                }
            }
            "pause_session"
            | "stop_session"
            | "rename_project"
            | "save_session"
            | "delete_session"
            | "decide_review"
            | "withdraw_review"
            | "cancel_review_task" => {}
            _ => return Err("该旧版工作流命令已下线。".into()),
        }
        match project {
            Project::Owned(workflow) => workflow.submit(action, command, action_id),
            Project::Snapshot(snapshot) => {
                let mut workflow = Self::claim(engine, workbench, snapshot)?;
                workflow.submit(action, command, action_id)?;
                *project = Project::Owned(Box::new(workflow));
                Ok(())
            }
        }
    }

    pub fn history_pending(&self, thread: &str) -> bool {
        self.fresh_threads.contains(thread)
    }

    pub fn resetting(&self) -> bool {
        self.resetting
    }

    pub fn begin_comfy_maintenance(&mut self) -> Result<(), String> {
        let state = self.state();
        if self.resetting
            || self.pending_queries != 0
            || !self.requests.is_empty()
            || !matches!(
                state["project"]["status"].as_str(),
                Some("idle" | "paused" | "completed")
            )
            || state["tasks"].as_array().is_none_or(|tasks| {
                tasks.iter().any(|t| {
                    !matches!(
                        t["status"].as_str(),
                        Some("completed" | "failed" | "cancelled" | "paused")
                    )
                })
            })
        {
            return Err("项目有活动或待核对的工作，请先在 Mixcat 中安全暂停或完成。".into());
        }
        self.resetting = true;
        Ok(())
    }

    pub fn finish_exclusive_operation(&mut self) {
        self.resetting = false;
    }

    fn idle_for_reset(&self) -> Result<(), String> {
        if self.pending_queries != 0
            || !self.requests.is_empty()
            || self.state()["tasks"].as_array().unwrap().iter().any(|t| {
                !matches!(
                    t["status"].as_str(),
                    Some("completed" | "failed" | "cancelled")
                )
            })
        {
            return Err("项目仍有未完成任务、启动操作或待回应请求，请先停止活动会话并处理待核对状态后再重置。".into());
        }
        Ok(())
    }

    fn preflight_query(
        engine: &Engine,
        project: &Project,
        command: &Value,
    ) -> Result<Option<Value>, String> {
        if command["type"] == "reset_sessions" && command["confirmed"] != true {
            return Err("重置前请明确确认清空全部执行会话，此操作不可撤销。".into());
        }
        if command["type"] == "respond_native"
            && !matches!(
                project,
                Project::Owned(owner)
                    if owner.connected
                        && owner
                            .requests
                            .iter()
                            .any(|r| r.public["key"] == command["requestKey"])
            )
        {
            return Err(REQUEST_GONE.into());
        }
        if command["type"] == "read_history" {
            let state = project.state();
            let session = state["sessions"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|s| s["id"] == command["sessionId"])
                .ok_or("会话不存在。")?;
            let mode = crate::project::effective_mode(state, engine.active_agent());
            if session["threads"][mode].as_str().is_none_or(str::is_empty) {
                return Ok(Some(json!({"historyPending": false})));
            }
        }
        Ok(None)
    }

    fn validate_catalog_query(state: &Value, command: &Value) -> Result<(), String> {
        if command.get("nodeId").is_some_and(|v| !v.is_null()) {
            return Err("请使用 sessionId 查询会话能力目录。".into());
        }
        if !command["sessionId"].is_null() && !command["sessionId"].is_string() {
            return Err("会话标识格式不正确。".into());
        }
        if command["sessionId"].is_string()
            && !state["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == command["sessionId"])
        {
            return Err("会话不存在。".into());
        }
        Ok(())
    }

    fn validate_owned_query(&self, command: &Value) -> Result<(), String> {
        if self.resetting {
            return Err("项目正在删除或重置，请稍后操作。".into());
        }
        if command["type"] == "steer_session_message" && !self.connected {
            return Err("当前轮次已变化或此消息暂不能引导。".into());
        }
        if command["type"] == "reset_sessions" {
            self.idle_for_reset()?;
        }
        if command["type"] == "delete_project" && self.idle_for_reset().is_err() {
            return Err("项目仍有未完成任务、启动操作或待回应请求，请先处理后再删除。".into());
        }
        if command["type"] == "connect"
            && self.state()["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["status"] == "running")
        {
            return Err("请先停止或等待当前任务结束，再连接原生环境。".into());
        }
        if command["type"] == "catalog" {
            Self::validate_catalog_query(self.state(), command)?;
        }
        Ok(())
    }

    fn resolve_query_target_session(
        &self,
        engine: &Engine,
        command: &Value,
    ) -> Result<Option<String>, String> {
        if command["type"] != "retry_task" {
            return Ok(command["sessionId"].as_str().map(str::to_owned));
        }
        let source = state::controls::retry_source(self.state(), command)?;
        let active = engine.active_agent();
        let effective = crate::project::effective_mode(self.state(), active);
        if let Some(agent) = AgentId::parse(effective).filter(|agent| *agent != active) {
            return Err(format!(
                "当前全局 Agent 运行时为 {}，不能重试 {} 任务；请先切回 {}。",
                active.display_name(),
                agent.display_name(),
                agent.display_name()
            ));
        }
        Ok(source["sessionId"].as_str().map(str::to_owned))
    }

    pub fn query(
        engine: &Arc<Engine>,
        workbench: &Path,
        project: &mut Project,
        command: &Value,
        action_id: &str,
    ) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
        let (tx, rx) = mpsc::channel();
        if let Some(immediate) = Self::preflight_query(engine, project, command)? {
            let _ = tx.send(Ok(immediate));
            return Ok(rx);
        }
        if let Project::Snapshot(snapshot) = project {
            *project = Project::Owned(Box::new(Self::claim(engine, workbench, snapshot)?));
        }
        let Project::Owned(owner) = project else {
            unreachable!()
        };
        owner.validate_owned_query(command)?;
        let target_session_id = owner.resolve_query_target_session(engine, command)?;
        let session_stop_epoch = target_session_id
            .as_deref()
            .map_or(0, |sid| owner.session_stop_epoch(sid));
        owner
            .wake
            .send(Signal::Query(
                Query {
                    command: command.clone(),
                    action_id: action_id.into(),
                    target_session_id,
                    session_stop_epoch,
                    project_epoch: owner.project_epoch,
                },
                tx,
            ))
            .map_err(|_| "项目执行器已停止，请重新打开工作台。")?;
        owner.pending_queries += 1;
        owner.resetting = matches!(
            command["type"].as_str(),
            Some("reset_sessions" | "delete_project")
        );
        Ok(rx)
    }

    fn claim(engine: &Arc<Engine>, workbench: &Path, snapshot: &Value) -> Result<Self, String> {
        let root = PathBuf::from(
            snapshot["project"]["root"]
                .as_str()
                .ok_or("项目目录缺失。")?,
        );
        let store = ProjectStore::open(&root).map_err(|error| error.to_string())?;
        if store.current()["project"]["id"] != snapshot["project"]["id"] {
            return Err("项目登记已发生变化，请重新打开工作台。".into());
        }
        Self::from_store(engine, workbench, store)
    }

    pub fn from_store(
        engine: &Arc<Engine>,
        _workbench: &Path,
        mut store: ProjectStore,
    ) -> Result<Self, String> {
        let root = PathBuf::from(
            store.current()["project"]["root"]
                .as_str()
                .ok_or("项目目录缺失。")?,
        );
        let mut recovered = store.candidate();
        if crate::documents::has_pending(&root)? {
            crate::documents::recover(&root, &recovered)?;
        }
        if state::recover(&mut recovered) {
            store.commit(recovered).map_err(|e| e.to_string())?;
        }
        let (wake, receiver) = mpsc::channel();
        let worker = Worker {
            engine: Arc::downgrade(engine),
            project: root,
            id: store.current()["project"]["id"]
                .as_str()
                .unwrap()
                .to_owned(),
            session: None,
            gateway: None,
            generation: 0,
            interrupted: HashSet::new(),
        };
        thread::Builder::new()
            .name("mixcat-project".into())
            .spawn(move || worker.run(receiver))
            .map_err(|e| e.to_string())?;
        Ok(Self {
            store,
            admitted: HashSet::new(),
            wake,
            version: 0,
            connected: false,
            generation: 0,
            stop_epochs: HashMap::new(),
            project_epoch: 0,
            execution_error: None,
            resetting: false,
            pending_queries: 0,
            requests: vec![],
            fresh_threads: HashSet::new(),
        })
    }

    fn submit(&mut self, action: &str, command: &Value, action_id: &str) -> Result<(), String> {
        if self.resetting {
            return Err("项目正在删除或重置，请稍后操作。".into());
        }
        if action == "delete_session"
            && self
                .requests
                .iter()
                .any(|r| r.public["sessionId"] == command["sessionId"])
        {
            return Err("该会话仍有待回应的原生请求，请先处理或停止会话。".into());
        }
        let mut candidate = self.store.candidate();
        let mut admitted = Vec::new();
        match action {
            "start" | "send_message" => admitted.push(state::enqueue(&mut candidate, command)?),
            "rename_project" => {
                candidate["project"]["name"] = json!(crate::registration::name(&command["name"])?);
                state::update_status(&mut candidate);
            }
            "save_session" => {
                crate::session_model::save_session(&mut candidate, command, &now())?;
                state::update_status(&mut candidate);
            }
            "delete_session" => {
                let sid = command["sessionId"].as_str().ok_or("请选择已有会话。")?;
                crate::session_model::delete_session(&mut candidate, sid)?;
                state::update_status(&mut candidate);
            }
            "decide_review" | "withdraw_review" | "cancel_review_task" => {
                admitted = crate::reviews::edit(&mut candidate, command, action_id)?;
                state::update_status(&mut candidate);
            }
            _ => {
                state::control(&mut candidate, command)?;
                if action == "resume_session" {
                    for task in candidate["tasks"].as_array().unwrap() {
                        if task["sessionId"] != command["sessionId"] {
                            continue;
                        }
                        if !matches!(task["status"].as_str(), Some("paused" | "queued")) {
                            continue;
                        }
                        let id = task["id"].as_str().ok_or("任务编号缺失。")?;
                        state::validate_task(&candidate, id)?;
                        admitted.push(id.to_owned());
                    }
                }
            }
        }
        self.commit(candidate)?;
        self.admitted.extend(admitted);
        if action == "delete_session" {
            if let Some(sid) = command["sessionId"].as_str() {
                self.stop_epochs.remove(sid);
            }
        }
        if action == "stop_session" {
            let sid = command["sessionId"].as_str().unwrap().to_owned();
            *self.stop_epochs.entry(sid.clone()).or_insert(0) += 1;
            return self
                .wake
                .send(Signal::StopSession(sid))
                .map_err(|_| "项目执行器已停止，请重新打开工作台。".to_string());
        }
        self.wake
            .send(Signal::Wake)
            .map_err(|_| "项目执行器已停止，请重新打开工作台。".to_string())
    }

    fn retry(&mut self, command: &Value, action: &str) -> Result<(), String> {
        let mut candidate = self.store.candidate();
        let next = state::controls::retry(&mut candidate, command, action)?;
        self.commit(candidate)?;
        self.admitted.insert(next);
        self.wake
            .send(Signal::Wake)
            .map_err(|_| "项目执行器已停止。".to_owned())
    }

    pub fn commit_mcp_state(&mut self, candidate: Value) -> Result<(), String> {
        self.commit(candidate)
    }

    fn commit(&mut self, candidate: Value) -> Result<(), String> {
        if let Some(error) = &self.execution_error {
            return Err(error.clone());
        }
        self.version += 1;
        if let Err(error) = self.store.commit(candidate) {
            let message = format!("项目保存失败，已停止派发，请重启并核对任务。{error}");
            self.execution_error = Some(message.clone());
            return Err(message);
        }
        let active: HashSet<_> = self.store.current()["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|task| {
                matches!(
                    task["status"].as_str(),
                    Some("queued" | "paused" | "running" | "waiting_review")
                )
            })
            .filter_map(|task| task["id"].as_str())
            .collect();
        self.admitted.retain(|id| active.contains(id.as_str()));
        Ok(())
    }
}

struct Worker {
    engine: Weak<Engine>,
    project: PathBuf,
    id: String,
    session: Option<Arc<dyn AgentSession>>,
    gateway: Option<Gateway>,
    generation: u64,
    interrupted: HashSet<(String, String)>,
}

impl Worker {
    fn close_session(&mut self) -> Result<(), String> {
        self.gateway.take();
        if let Some(session) = self.session.take() {
            session.close()?;
        }
        self.interrupted.clear();
        Ok(())
    }

    fn reset(&mut self) -> Result<Value, String> {
        self.close_session()?;
        self.update(|workflow| {
            workflow.connected = false;
            workflow.fresh_threads.clear();
            workflow.requests.clear();
            workflow.stop_epochs.clear();
            workflow.project_epoch += 1;
            let mut next = workflow.store.candidate();
            for session_rec in next["sessions"].as_array_mut().into_iter().flatten() {
                session_rec["threads"] = json!({});
                session_rec["status"] = json!("idle");
            }
            for field in ["tasks", "conversation", "activities", "humanReviews"] {
                next[field] = json!([]);
            }
            state::update_status(&mut next);
            workflow
                .store
                .commit(next)
                .map_err(|error| error.to_string())?;
            workflow.version += 1;
            workflow.admitted.clear();
            Ok(json!({}))
        })
    }

    fn read_query(
        engine: &Engine,
        id: &str,
        project: &Path,
        session: &dyn AgentSession,
        query: &Query,
        generation: u64,
    ) -> Result<Value, String> {
        let command = &query.command;
        let current = |owner: &Workflow| {
            let session_unchanged = query
                .target_session_id
                .as_deref()
                .is_none_or(|sid| owner.session_stop_epoch(sid) == query.session_stop_epoch);
            if owner.connected
                && owner.generation == generation
                && owner.project_epoch == query.project_epoch
                && session_unchanged
            {
                Ok(())
            } else {
                Err("操作已被停止或连接已结束，请核对后重新操作。".to_owned())
            }
        };
        match command["type"].as_str() {
            Some("steer_session_message") => {
                let reserved = engine.update(id, |owner| {
                    current(owner)?;
                    let mut next = owner.store.candidate();
                    let reservation = state::controls::reserve(&mut next, command)?;
                    if reservation.is_some() {
                        owner.commit(next)?;
                    }
                    Ok(reservation)
                })?;
                if let Some(params) = reserved {
                    let result = session.steer_turn(&params);
                    engine.update(id, |owner| {
                        if generation != owner.generation {
                            return Ok(());
                        }
                        let stopped = owner.project_epoch != query.project_epoch
                            || query.target_session_id.as_deref().is_some_and(|sid| {
                                owner.session_stop_epoch(sid) != query.session_stop_epoch
                            });
                        let mut next = owner.store.candidate();
                        if state::controls::finish_steering(&mut next, &params, result, stopped)? {
                            let requeue = next["tasks"].as_array().unwrap().iter().any(|t| {
                                t["id"] == command["taskId"] && t["status"] == "queued"
                            });
                            owner.commit(next)?;
                            if requeue {
                                owner
                                    .admitted
                                    .insert(command["taskId"].as_str().unwrap().into());
                            }
                            let _ = owner.wake.send(Signal::Wake);
                        }
                        Ok(())
                    })?;
                }
                Ok(json!({}))
            }
            Some("retry_task") => {
                let source = engine.update(id, |owner| {
                    current(owner)?;
                    Ok(state::controls::retry_source(owner.state(), command)?.clone())
                })?;
                session.ensure_account()?;
                if let Some(thread) = source["nativeThreadId"].as_str() {
                    session.check_thread_idle(thread)?;
                    if source["steering"] == "unknown" {
                        let history = Query {
                            command: json!({
                                "type": "read_history",
                                "sessionId": source["sessionId"]
                            }),
                            action_id: query.action_id.clone(),
                            target_session_id: query.target_session_id.clone(),
                            session_stop_epoch: query.session_stop_epoch,
                            project_epoch: query.project_epoch,
                        };
                        if Self::read_query(engine, id, project, session, &history, generation)?
                            ["historyPending"]
                            == true
                        {
                            return Err("原生历史仍在生成，请等待可核对的记录。".into());
                        }
                    }
                }
                engine.update(id, |owner| {
                    current(owner)?;
                    if state::controls::retry_source(owner.state(), command)? != &source {
                        return Err("任务状态已变化，请重新核对后重试。".into());
                    }
                    owner.retry(command, &query.action_id)
                })?;
                Ok(json!({}))
            }
            Some("respond_native") => {
                let (request, token) = engine.update(id, |owner| {
                    owner
                        .requests
                        .iter()
                        .find(|r| r.public["key"] == command["requestKey"])
                        .map(|r| (r.public.clone(), r.token.clone()))
                        .ok_or_else(|| REQUEST_GONE.to_owned())
                })?;
                let result = crate::native_responses::validate(
                    request["method"].as_str().unwrap(),
                    &request["params"],
                    &command["result"],
                )?;
                let sent = session.respond(&token, result);
                engine.update(id, |owner| {
                    let count = owner.requests.len();
                    owner.requests.retain(|r| r.token != token);
                    if count != owner.requests.len() {
                        owner.version += 1;
                    }
                    Ok(())
                })?;
                sent.map(|_| json!({})).map_err(|_| REQUEST_GONE.into())
            }
            Some("trust_hooks") => {
                let codex = session.as_codex().ok_or(
                    "当前 Agent 运行时暂不支持通过 Mixcat 信任项目 hooks，请切换到 Codex 或在对应 CLI 中配置。",
                )?;
                let reply = crate::capabilities::trust_hooks(codex, project, command)?;
                engine.update(id, |owner| {
                    if !owner.connected || owner.generation != generation {
                        return Err("原生连接已结束，请重新查看 Hook 状态。".into());
                    }
                    let mut next = owner.store.candidate();
                    state::activity(
                        &mut next,
                        Value::Null,
                        Value::Null,
                        "capability",
                        &format!(
                            "用户已通过原生配置接口信任 {} 个项目 hooks。",
                            command["hooks"].as_array().unwrap().len()
                        ),
                    );
                    owner.commit(next)
                })?;
                Ok(reply)
            }
            Some("connect") => {
                session.ensure_account()?;
                Ok(json!({}))
            }
            Some("catalog") => session
                .catalog(project, false)
                .map(|catalog| json!({"catalog":catalog})),
            Some("read_history") => {
                let session_id = command["sessionId"].as_str().ok_or("会话不存在。")?;
                let (mut candidate, version, fresh) = engine.update(id, |owner| {
                    let state = owner.state();
                    let mode = crate::project::effective_mode(state, engine.active_agent());
                    let pending = state["sessions"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|s| s["id"] == session_id)
                        .and_then(|s| s["threads"][mode].as_str())
                        .is_some_and(|id| owner.history_pending(id));
                    Ok((state.clone(), owner.version, pending))
                })?;
                if fresh {
                    return Ok(json!({"historyPending":true}));
                }
                let pending = session.read_history(&mut candidate, session_id)?;
                engine.update(id, |owner| {
                    if owner.version != version {
                        return Ok(json!({"historyPending":true}));
                    }
                    if !pending && candidate != *owner.state() {
                        state::update_status(&mut candidate);
                        owner.commit(candidate)?;
                        let _ = owner.wake.send(Signal::Wake);
                    }
                    Ok(json!({"historyPending":pending}))
                })
            }
            _ => Err("未知原生会话操作。".into()),
        }
    }

    fn start_query(
        &mut self,
        query: Query,
        reply: mpsc::Sender<Result<Value, String>>,
    ) -> Result<(), String> {
        let command = &query.command;
        let reset = command["type"] == "reset_sessions";
        let delete = command["type"] == "delete_project";
        let result = if delete {
            self.close_session().map(|_| json!({}))
        } else if reset {
            self.reset()
        } else {
            let engine = self.engine.upgrade().ok_or("引擎已退出。")?;
            let target_agent = engine.active_agent();
            if matches!(
                command["type"].as_str(),
                Some("retry_task" | "steer_session_message")
            ) {
                let mismatched = self.update(|workflow| {
                    let mode = crate::project::effective_mode(workflow.state(), target_agent);
                    Ok(AgentId::parse(mode).filter(|agent| *agent != target_agent))
                })?;
                if let Some(other) = mismatched {
                    return Err(format!(
                        "当前全局 Agent 运行时为 {}，不能操作 {} 未完成任务；请先切回 {}。",
                        target_agent.display_name(),
                        other.display_name(),
                        other.display_name()
                    ));
                }
            }
            self.session(target_agent).and_then(|session| {
                let project = self.project.clone();
                let id = self.id.clone();
                let generation = self.generation;
                let sender = reply.clone();
                thread::Builder::new()
                    .name("mixcat-session-query".into())
                    .spawn(move || {
                        let result = Self::read_query(
                            &engine,
                            &id,
                            &project,
                            session.as_ref(),
                            &query,
                            generation,
                        );
                        let status = engine.update(&id, |owner| {
                            owner.pending_queries -= 1;
                            if !owner.connected || owner.generation != generation {
                                return Err("原生连接已结束，请重新读取。".into());
                            }
                            Ok(())
                        });
                        let _ = sender.send(status.and(result));
                    })
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            })
        };
        if reset || delete || result.is_err() {
            self.update(|owner| {
                owner.pending_queries -= 1;
                if delete {
                    owner.connected = false;
                    owner.version += 1;
                }
                if reset || (delete && result.is_err()) {
                    owner.resetting = false;
                }
                Ok(())
            })?;
            let _ = reply.send(result);
        }
        Ok(())
    }

    fn update<T>(
        &self,
        change: impl FnOnce(&mut Workflow) -> Result<T, String>,
    ) -> Result<T, String> {
        self.engine
            .upgrade()
            .ok_or("引擎已退出。")?
            .update(&self.id, change)
    }

    fn run(mut self, receiver: mpsc::Receiver<Signal>) {
        while let Ok(signal) = receiver.recv() {
            if let Err(error) = self.handle(signal) {
                let _ = self.update(|workflow| {
                    workflow.connected = false;
                    workflow.version += 1;
                    workflow.execution_error.get_or_insert_with(|| {
                        format!("项目执行已停止，请重新打开工作台并核对任务。{error}")
                    });
                    Ok(())
                });
                break;
            }
        }
        if let Some(session) = self.session.take() {
            let _ = session.close();
        }
    }

    fn handle(&mut self, signal: Signal) -> Result<(), String> {
        if let Signal::CloseSession(reply) = signal {
            let result = self.close_session();
            let _ = self.update(|workflow| {
                workflow.connected = false;
                workflow.requests.clear();
                workflow.fresh_threads.clear();
                workflow.version += 1;
                Ok(())
            });
            let _ = reply.send(result);
            return Ok(());
        }
        if let Signal::Query(command, reply) = signal {
            return self.start_query(command, reply);
        }
        if let Signal::StopSession(ref stopped_session_id) = signal {
            let tokens = self.update(|workflow| {
                let mut cancelled = Vec::new();
                let before = workflow.requests.len();
                let mut remaining = Vec::with_capacity(before);
                for req in workflow.requests.drain(..) {
                    if req.public["sessionId"] == stopped_session_id.as_str() {
                        cancelled.push(req.token);
                    } else {
                        remaining.push(req);
                    }
                }
                workflow.requests = remaining;
                if workflow.requests.len() != before {
                    workflow.version += 1;
                }
                Ok(cancelled)
            })?;
            if let Some(session) = &self.session {
                for token in tokens {
                    session.reject_request(&token, "用户已停止当前会话。");
                }
            }
        }
        if let Signal::Native(source, event) = signal {
            if self.session.is_none() || self.generation != source {
                return Ok(());
            }
            match event {
                AgentEvent::Notification { method, params } => {
                    self.update(|workflow| {
                        let count = workflow.requests.len();
                        if method == "serverRequest/resolved" {
                            workflow
                                .requests
                                .retain(|r| r.public["id"] != params["requestId"]);
                        }
                        if method == "turn/completed" {
                            workflow.requests.retain(|r| {
                                r.public["params"]["threadId"] != params["threadId"]
                                    || r.public["params"]["turnId"] != params["turn"]["id"]
                            });
                            if let Some(thread) = params["threadId"].as_str() {
                                workflow.fresh_threads.remove(thread);
                            }
                        }
                        if count != workflow.requests.len() {
                            workflow.version += 1;
                        }
                        let mut next = workflow.store.candidate();
                        if state::notification(&mut next, &method, &params) {
                            if method == "turn/completed" {
                                let failures =
                                    state::unavailable_materials(&next, &workflow.admitted);
                                if !failures.is_empty() {
                                    state::hold_for_materials(&mut next, failures);
                                }
                            }
                            workflow.commit(next)?;
                            if method == "turn/completed" {
                                if let Err(error) = workflow.observe_documents() {
                                    eprintln!("更新文档索引失败，{error}");
                                }
                            }
                        }
                        Ok(())
                    })?;
                }
                AgentEvent::Disconnected { .. } => {
                    self.session.take();
                    self.gateway.take();
                    self.interrupted.clear();
                    self.update(|workflow| {
                        workflow.connected = false;
                        workflow.requests.clear();
                        workflow.fresh_threads.clear();
                        workflow.version += 1;
                        let mut next = workflow.store.candidate();
                        if state::recover(&mut next) {
                            workflow.commit(next)?;
                        }
                        Ok(())
                    })?;
                }
                AgentEvent::ServerRequest {
                    id,
                    method,
                    params,
                    token,
                } => {
                    self.update(|workflow| {
                        let session_id = workflow.state()["sessions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|s| {
                                params["threadId"].is_string()
                                    && s["threads"].as_object().is_some_and(|threads| {
                                        threads.values().any(|v| v == &params["threadId"])
                                    })
                            })
                            .map(|s| s["id"].clone())
                            .or_else(|| {
                                workflow.state()["tasks"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .find(|t| {
                                        params["threadId"].is_string()
                                            && t["nativeThreadId"] == params["threadId"]
                                            && t["status"] == "running"
                                    })
                                    .map(|t| t["sessionId"].clone())
                            })
                            .unwrap_or(Value::Null);
                        let mut public = json!({
                            "key": crate::registration::id()?,
                            "projectId": self.id,
                            "sessionId": session_id,
                            "id": id,
                            "method": method,
                            "params": params
                        });
                        if method == "item/tool/requestUserInput" {
                            public["receivedAt"] = json!(now());
                        }
                        workflow.requests.push(Request { public, token });
                        workflow.version += 1;
                        Ok(())
                    })?;
                }
            }
        }
        self.interrupt_pending()?;
        let next = self.update(|workflow| {
            if workflow.resetting
                || (workflow.state()["project"]["mode"] == "codex"
                    && self
                        .engine
                        .upgrade()
                        .is_none_or(|engine| engine.login_pending()))
            {
                return Ok(None);
            }
            let failures = state::unavailable_materials(workflow.state(), &workflow.admitted);
            if !failures.is_empty() {
                let mut next = workflow.store.candidate();
                state::hold_for_materials(&mut next, failures);
                workflow.commit(next)?;
            }
            let Some(id) = state::next_task(workflow.state(), &workflow.admitted) else {
                return Ok(None);
            };
            let mut next = workflow.store.candidate();
            state::begin(&mut next, &id)?;
            let mut task = next["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == id)
                .unwrap()
                .clone();
            if !task["nativeThreadId"].is_null() {
                let previous = next["tasks"].as_array().unwrap().iter().rev().find(|entry| {
                    entry["nativeThreadId"] == task["nativeThreadId"]
                        && entry["provenance"].is_object()
                });
                task["previousEffortOverride"] = json!(previous.is_some_and(|entry| {
                    entry["sessionSnapshot"]["reasoningEffort"].is_string()
                        || entry["provenance"]["resolvedReasoningEffort"].is_string()
                }));
            }
            workflow.commit(next)?;
            Ok(Some((id, task)))
        })?;
        if let Some((id, task)) = next {
            self.dispatch(&id, &task)?;
            self.update(|workflow| {
                let _ = workflow.wake.send(Signal::Wake);
                Ok(())
            })?;
        }
        Ok(())
    }

    fn session(&mut self, agent: AgentId) -> Result<Arc<dyn AgentSession>, String> {
        if let Some(session) = &self.session {
            if session.agent_id() == agent {
                return Ok(Arc::clone(session));
            }
            self.close_session()?;
            self.update(|workflow| {
                workflow.connected = false;
                workflow.requests.clear();
                workflow.fresh_threads.clear();
                workflow.version += 1;
                Ok(())
            })?;
        }
        let engine = self.engine.upgrade().ok_or("引擎已退出。")?;
        let wake = self.update(|workflow| Ok(workflow.wake.clone()))?;
        self.generation += 1;
        let generation = self.generation;
        let session = engine.connect_agent(&self.project, agent, move |event| {
            let _ = wake.send(Signal::Native(generation, event));
        })?;
        self.session = Some(Arc::clone(&session));
        self.update(|workflow| {
            workflow.connected = true;
            workflow.generation = generation;
            workflow.version += 1;
            Ok(())
        })?;
        Ok(session)
    }

    fn tools(&mut self, task: &Value) -> Result<Option<crate::mcp::Connection>, String> {
        let (session_record, comfy) = self.update(|workflow| {
            let session_record = workflow.state()["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] == task["sessionId"])
                .ok_or("会话不存在。")?;
            Ok((
                session_record.clone(),
                workflow.state()["project"]["template"] == "comfyui",
            ))
        })?;
        if !session_record["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty())
        {
            return Ok(None);
        }
        if self.gateway.is_none() {
            self.gateway = Some(Gateway::new()?);
        }
        let session = self.session.as_ref().unwrap();
        let requires_native_meta = session.capabilities().requires_mcp_turn_metadata;
        self.gateway
            .as_ref()
            .unwrap()
            .bind(
                self.engine.clone(),
                &self.id,
                &session_record,
                Arc::downgrade(session),
                &self.project,
                comfy,
                requires_native_meta,
            )
            .map(Some)
    }

    fn dispatch(&mut self, id: &str, task: &Value) -> Result<(), String> {
        let active = self
            .engine
            .upgrade()
            .map(|e| e.active_agent())
            .unwrap_or(AgentId::Codex);
        let agent = task["mode"]
            .as_str()
            .and_then(AgentId::parse)
            .unwrap_or(active);
        if agent != active {
            return self.failure(
                id,
                &format!(
                    "当前全局 Agent 运行时为 {}，已拒绝执行 {} 任务。",
                    active.display_name(),
                    agent.display_name()
                ),
                false,
            );
        }
        let session = match self.session(agent) {
            Ok(session) => session,
            Err(error) => return self.failure(id, &error, false),
        };
        let tools = match self.tools(task) {
            Ok(tools) => tools,
            Err(error) => return self.failure(id, &error, false),
        };
        let prepared = match session.prepare(task, &self.project, tools.as_ref()) {
            Ok(thread) => thread,
            Err(error) => return self.failure(id, &error, false),
        };
        let halted = self.update(|workflow| {
            let mut next = workflow.store.candidate();
            state::bind_thread(&mut next, id, &prepared.id)?;
            if task["nativeThreadId"].is_null() {
                workflow.fresh_threads.insert(prepared.id.clone());
            }
            state::record_session(&mut next, id, prepared.provenance, prepared.configuration)?;
            let halted = state::halt_before_turn(&mut next, id);
            if halted {
                workflow.fresh_threads.remove(&prepared.id);
            }
            workflow.commit(next)?;
            Ok(halted)
        })?;
        if halted {
            return Ok(());
        }
        match session.start_turn(task, &prepared.id) {
            Ok(turn_id) => self.update(|workflow| {
                let mut next = workflow.store.candidate();
                state::bind_turn(&mut next, id, &turn_id)?;
                workflow.commit(next)
            }),
            Err(error) => self.failure(id, &error.message, error.outcome == Some("unknown")),
        }
    }

    fn failure(&self, id: &str, error: &str, unknown: bool) -> Result<(), String> {
        self.update(|workflow| {
            let mut next = workflow.store.candidate();
            if let Some(thread) = next["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == id)
                .and_then(|t| t["nativeThreadId"].as_str())
            {
                workflow.fresh_threads.remove(thread);
            }
            state::fail(&mut next, id, error, unknown);
            workflow.commit(next)
        })
    }

    fn interrupt_pending(&mut self) -> Result<(), String> {
        let Some(session) = &self.session else {
            return Ok(());
        };
        let pending = self.update(|workflow| {
            Ok(workflow.state()["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|t| {
                    t["status"] == "running"
                        && (t["pauseRequested"] == true || t["stopRequested"] == true)
                })
                .filter_map(|t| {
                    Some((
                        t["id"].as_str()?.to_owned(),
                        (
                            t["nativeThreadId"].as_str()?.to_owned(),
                            t["turnId"].as_str()?.to_owned(),
                        ),
                    ))
                })
                .collect::<Vec<_>>())
        })?;
        self.interrupted
            .retain(|key| pending.iter().any(|(_, turn)| key == turn));
        for (id, turn) in pending {
            if self.interrupted.insert(turn.clone()) {
                if let Err(error) = session.interrupt(&turn.0, &turn.1) {
                    self.failure(&id, &error.message, true)?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_query_rejects_non_string_session_id_and_unknown_sessions() {
        let state = json!({
            "sessions": [{"id": "default-session"}]
        });
        assert!(Workflow::validate_catalog_query(&state, &json!({"type": "catalog"})).is_ok());
        assert!(Workflow::validate_catalog_query(
            &state,
            &json!({"type": "catalog", "sessionId": null})
        )
        .is_ok());
        assert!(Workflow::validate_catalog_query(
            &state,
            &json!({"type": "catalog", "sessionId": "default-session"})
        )
        .is_ok());
        assert!(Workflow::validate_catalog_query(
            &state,
            &json!({"type": "catalog", "sessionId": "missing-session"})
        )
        .is_err());
        for bad in [json!(123), json!(true), json!({}), json!([])] {
            assert!(Workflow::validate_catalog_query(
                &state,
                &json!({"type": "catalog", "sessionId": bad})
            )
            .is_err());
        }
    }
}
