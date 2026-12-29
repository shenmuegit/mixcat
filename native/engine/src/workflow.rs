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
    collections::HashSet,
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
    Native(u64, AgentEvent),
    Query(Query, mpsc::Sender<Result<Value, String>>),
    CloseSession(mpsc::Sender<Result<(), String>>),
}
struct Query {
    command: Value,
    action_id: String,
    stop_epoch: u64,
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
    stop_epoch: u64,
    execution_error: Option<String>,
    resetting: bool,
    pending_queries: usize,
    preparing: bool,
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

    pub fn runtime_status(&self, account_available: bool, active_agent: AgentId) -> Value {
        let mode = crate::project::effective_mode(self.state(), active_agent);
        let demo = mode == "demo";
        json!({"mode":mode,"connected":demo||self.connected,"authenticated":demo||(self.connected && account_available),
            "error":self.execution_error,"accountLabel":null})
    }

    pub fn is_busy_for_runtime_switch(&self) -> bool {
        self.resetting
            || self.preparing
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
            "start" | "send_message" | "resume" | "resume_node" => {
                let target_mode = if matches!(action, "resume" | "resume_node") {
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
            "stop" | "pause" | "pause_node" | "rename_project" | "save_node" | "delete_node"
            | "move_node" | "move_nodes" | "save_group" | "delete_group" | "save_edge"
            | "save_edge_layout" | "delete_edge" | "save_review_policy" | "decide_review"
            | "withdraw_review" | "cancel_review_task" => {}
            _ => return Err("此命令尚未迁入 Rust 引擎。".into()),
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
            || self.preparing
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
            return Err("工作流仍有未完成任务、启动操作或待回应请求，请先停止本轮并处理待核对状态后再重置。".into());
        }
        Ok(())
    }

    pub fn query(
        engine: &Arc<Engine>,
        workbench: &Path,
        project: &mut Project,
        command: &Value,
        action_id: &str,
    ) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
        let delete = command["type"] == "delete_project";
        let reset = command["type"] == "reset_workflow";
        let prepare = matches!(
            command["type"].as_str(),
            Some("template_setup" | "configure_template")
        );
        if reset {
            if project.state()["project"]["template"] == "comfyui" {
                return Err("ComfyUI 项目不能重置协作图；请在原生画布中管理工作流和版本。".into());
            }
            if command["confirmed"] != true {
                return Err("重置前请明确确认清空全部节点会话，此操作不可撤销。".into());
            }
        }
        let (tx, rx) = mpsc::channel();
        if command["type"] == "respond_native"
            && !matches!(project,Project::Owned(owner) if owner.connected && owner.requests.iter().any(|r|r.public["key"]==command["requestKey"]))
        {
            return Err(REQUEST_GONE.into());
        }
        if command["type"] == "read_history" {
            let state = project.state();
            let node = ["nodes", "archivedNodes"]
                .iter()
                .flat_map(|f| state[*f].as_array().into_iter().flatten())
                .find(|node| node["id"] == command["nodeId"])
                .ok_or("节点不存在。")?;
            let mode = crate::project::effective_mode(state, engine.active_agent());
            if mode == "demo"
                || node["threads"][mode].as_str().is_none_or(str::is_empty)
            {
                let _ = tx.send(Ok(json!({"historyPending":false})));
                return Ok(rx);
            }
        }
        if let Project::Snapshot(snapshot) = project {
            *project = Project::Owned(Box::new(Self::claim(engine, workbench, snapshot)?));
        }
        let Project::Owned(owner) = project else {
            unreachable!()
        };
        if owner.resetting {
            return Err("项目正在删除或重置，请稍后操作。".into());
        }
        if command["type"] == "steer_node_message" && !owner.connected {
            return Err("当前轮次已变化或此消息暂不能引导。".into());
        }
        if owner.preparing
            && !matches!(
                command["type"].as_str(),
                Some("catalog" | "read_history" | "respond_native")
            )
        {
            return Err("模板能力正在准备，请等待完成后修改或启动项目。".into());
        }
        if prepare
            && (owner.pending_queries != 0
                || owner.state()["tasks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|task| task["status"] == "running"))
        {
            return Err("项目正在执行，请等待当前操作结束后再准备模板能力。".into());
        }
        if reset {
            owner.idle_for_reset()?;
        }
        if delete && owner.idle_for_reset().is_err() {
            return Err("项目仍有未完成任务、启动操作或待回应请求，请先处理后再删除。".into());
        }
        if command["type"] == "connect"
            && owner.state()["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["status"] == "running")
        {
            return Err("请先停止或等待当前任务结束，再连接原生环境。".into());
        }
        if command["type"] == "catalog"
            && command["nodeId"].is_string()
            && !owner.state()["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["id"] == command["nodeId"])
        {
            return Err("节点不存在。".into());
        }
        if command["type"] == "retry_task" {
            state::controls::retry_source(owner.state(), command)?;
            let persisted = owner.state()["project"]["mode"].as_str().unwrap_or("codex");
            if persisted == "demo" {
                owner.retry(command, action_id)?;
                let _ = tx.send(Ok(json!({})));
                return Ok(rx);
            }
            if let Some(agent) = AgentId::parse(persisted) {
                let active = engine.active_agent();
                if agent != active {
                    return Err(format!(
                        "当前全局 Agent 运行时为 {}，不能重试 {} 任务；请先切回 {}。",
                        active.display_name(),
                        agent.display_name(),
                        agent.display_name()
                    ));
                }
            }
        }
        owner
            .wake
            .send(Signal::Query(
                Query {
                    command: command.clone(),
                    action_id: action_id.into(),
                    stop_epoch: owner.stop_epoch,
                },
                tx,
            ))
            .map_err(|_| "项目执行器已停止，请重新打开工作台。")?;
        owner.pending_queries += 1;
        if prepare {
            owner.preparing = true;
        }
        owner.resetting = reset || delete;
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
            stop_epoch: 0,
            execution_error: None,
            resetting: false,
            pending_queries: 0,
            preparing: false,
            requests: vec![],
            fresh_threads: HashSet::new(),
        })
    }

    fn submit(&mut self, action: &str, command: &Value, action_id: &str) -> Result<(), String> {
        if self.preparing && !matches!(action, "stop" | "pause" | "pause_node") {
            return Err("模板能力正在准备，请等待完成后修改或启动项目。".into());
        }
        if self.resetting {
            return Err("项目正在删除或重置，请稍后操作。".into());
        }
        if action == "delete_node"
            && self
                .requests
                .iter()
                .any(|r| r.public["nodeId"] == command["nodeId"])
        {
            return Err("节点仍有待回应的原生请求。".into());
        }
        let mut candidate = self.store.candidate();
        let mut admitted = Vec::new();
        match action {
            "start" | "send_message" => admitted.push(state::enqueue(&mut candidate, command)?),
            "rename_project" => {
                candidate["project"]["name"] = json!(crate::registration::name(&command["name"])?);
                state::update_status(&mut candidate);
            }
            "save_node" | "delete_node" | "move_node" | "move_nodes" | "save_group"
            | "delete_group" | "save_edge" | "save_edge_layout" | "delete_edge" => {
                crate::graph::edit(&mut candidate, command)?;
                state::update_status(&mut candidate);
            }
            "save_review_policy" | "decide_review" | "withdraw_review" | "cancel_review_task" => {
                admitted = crate::reviews::edit(&mut candidate, command, action_id)?;
                state::update_status(&mut candidate);
            }
            _ => {
                state::control(&mut candidate, command)?;
                if matches!(action, "resume" | "resume_node") {
                    for task in candidate["tasks"].as_array().unwrap() {
                        if action == "resume"
                            && !self.state()["pauseSnapshot"]
                                .as_array()
                                .is_some_and(|ids| ids.contains(&task["nodeId"]))
                        {
                            continue;
                        }
                        if action == "resume_node" && task["nodeId"] != command["nodeId"] {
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
        if action == "stop" {
            self.stop_epoch += 1;
        }
        self.admitted.extend(admitted);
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

    pub fn commit_delivery(
        &mut self,
        candidate: Value,
        recipient: Option<String>,
        artifact: Option<(&str, &Value)>,
    ) -> Result<(), String> {
        if let Some((task_id, result)) = artifact {
            if let Some(error) = &self.execution_error {
                return Err(error.clone());
            }
            self.store
                .artifact(task_id, result)
                .map_err(|error| error.to_string())?;
        }
        self.commit(candidate)?;
        if let Some(id) = recipient {
            self.admitted.insert(id);
            let _ = self.wake.send(Signal::Wake);
        }
        Ok(())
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

// Serialise native events with each task's thread/turn bindings. A native
// notification may already be on the pipe before turn/start replies.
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
            let mut next = workflow.store.candidate();
            for name in ["nodes", "archivedNodes"] {
                for node in next[name].as_array_mut().into_iter().flatten() {
                    node["threads"] = json!({});
                    if name == "nodes" {
                        node["status"] = json!("idle");
                    }
                }
            }
            for field in [
                "tasks",
                "handoffs",
                "conversation",
                "messages",
                "activities",
                "workflowReceipts",
                "humanReviews",
                "pauseSnapshot",
            ] {
                next[field] = json!([]);
            }
            next["runId"] = Value::Null;
            next["stopRequested"] = json!(false);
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
            if owner.connected
                && owner.generation == generation
                && owner.stop_epoch == query.stop_epoch
            {
                Ok(())
            } else {
                Err("启动操作已被停止或连接已结束，请核对后重新操作。".to_owned())
            }
        };
        match command["type"].as_str() {
            Some("steer_node_message") => {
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
                        let mut next = owner.store.candidate();
                        if state::controls::finish_steering(
                            &mut next,
                            &params,
                            result,
                            owner.stop_epoch != query.stop_epoch,
                        )? {
                            let requeue =
                                next["tasks"].as_array().unwrap().iter().any(|t| {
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
                if let Some(thread) = source["threadId"].as_str() {
                    session.check_thread_idle(thread)?;
                    if source["steering"] == "unknown" {
                        let history = Query {
                            command: json!({"type":"read_history","nodeId":source["nodeId"]}),
                            action_id: query.action_id.clone(),
                            stop_epoch: query.stop_epoch,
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
            Some("template_setup" | "configure_template") => {
                let codex = session.as_codex().ok_or(
                    "当前 Agent 运行时暂不支持模板插件自动准备，请切换到 Codex 或在对应 CLI 中管理插件。",
                )?;
                let mut candidate = engine.update(id, |owner| Ok(owner.store.candidate()))?;
                let mut baseline = candidate.clone();
                let mut save = |next: &Value| {
                    engine.update(id, |owner| {
                        if !owner.connected
                            || owner.generation != generation
                            || !owner.preparing
                            || crate::templates::revisions(&baseline)
                                != crate::templates::revisions(owner.state())
                            || baseline["templateSetup"] != owner.state()["templateSetup"]
                        {
                            return Err("项目状态或连接已经变化，请重新核对模板能力。".into());
                        }
                        if next != &baseline {
                            // History and request notifications can arrive during a native prompt.
                            // Merge only fields owned by template setup into the latest project.
                            let mut merged = owner.store.candidate();
                            if next["templateSetup"] != baseline["templateSetup"] {
                                merged["templateSetup"] = next["templateSetup"].clone();
                            }
                            for (node, configured) in merged["nodes"]
                                .as_array_mut()
                                .unwrap()
                                .iter_mut()
                                .zip(next["nodes"].as_array().unwrap())
                            {
                                for field in ["skills", "plugins", "revision"] {
                                    if configured.get(field).is_some() {
                                        node[field] = configured[field].clone();
                                    }
                                }
                            }
                            let start = baseline["activities"].as_array().map_or(0, Vec::len);
                            for entry in next["activities"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .skip(start)
                            {
                                state::activity(
                                    &mut merged,
                                    entry["nodeId"].clone(),
                                    entry["taskId"].clone(),
                                    entry["kind"].as_str().unwrap_or("definition"),
                                    entry["text"].as_str().unwrap_or_default(),
                                );
                            }
                            owner.commit(merged)?;
                            baseline = next.clone();
                        }
                        Ok(())
                    })
                };
                let reply =
                    crate::templates::run(codex, project, &mut candidate, command, &mut save)?;
                save(&candidate)?;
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
                let node = command["nodeId"].as_str().ok_or("节点不存在。")?;
                let (mut candidate, version, fresh) = engine.update(id, |owner| {
                    let state = owner.state();
                    let mode = crate::project::effective_mode(state, engine.active_agent());
                    let pending = state["nodes"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|n| n["id"] == node)
                        .and_then(|n| n["threads"][mode].as_str())
                        .is_some_and(|id| owner.history_pending(id));
                    Ok((state.clone(), owner.version, pending))
                })?;
                if fresh {
                    return Ok(json!({"historyPending":true}));
                }
                let pending = session.read_history(&mut candidate, node)?;
                engine.update(id, |owner| {
                    // Another node may have received a command during native pagination.
                    // Never replace a newer revision with the stale history candidate.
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
        let reset = command["type"] == "reset_workflow";
        let delete = command["type"] == "delete_project";
        let prepare = matches!(
            command["type"].as_str(),
            Some("template_setup" | "configure_template")
        );
        let result = if delete {
            self.close_session().map(|_| json!({}))
        } else if reset {
            self.reset()
        } else {
            let engine = self.engine.upgrade().ok_or("引擎已退出。")?;
            let target_agent = engine.active_agent();
            if matches!(
                command["type"].as_str(),
                Some("retry_task" | "steer_node_message")
            ) {
                let mismatched = self.update(|workflow| {
                    let mode =
                        crate::project::effective_mode(workflow.state(), target_agent);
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
                // Keep control and native events on the project worker while RPCs wait.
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
                            if prepare {
                                owner.preparing = false;
                                let _ = owner.wake.send(Signal::Wake);
                            }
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
                if prepare {
                    owner.preparing = false;
                }
                if delete {
                    owner.connected = false;
                    owner.version += 1;
                }
                if reset || delete && result.is_err() {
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
                    self.update(|workflow|{
                        let node=workflow.state()["nodes"].as_array().unwrap().iter()
                            .find(|n|params["threadId"].is_string() && n["threads"].as_object().is_some_and(|threads|threads.values().any(|v|v==&params["threadId"])))
                            .map(|n|&n["id"]);
                        let mut public=json!({"key":crate::registration::id()?,"projectId":self.id,"nodeId":node,"id":id,"method":method,"params":params});
                        if method=="item/tool/requestUserInput"{public["receivedAt"]=json!(now());}
                        workflow.requests.push(Request{public,token});
                        workflow.version+=1;
                        Ok(())
                    })?;
                }
            }
        }
        self.interrupt_pending()?;
        let next = self.update(|workflow| {
            if workflow.preparing
                || workflow.resetting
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
            if !task["threadId"].is_null() {
                let previous = next["tasks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .rev()
                    .find(|entry| {
                        entry["threadId"] == task["threadId"] && entry["provenance"].is_object()
                    });
                task["previousEffortOverride"] = json!(previous
                    .is_some_and(|entry| entry["nodeSnapshot"]["reasoningEffort"].is_string()
                        || entry["provenance"]["resolvedReasoningEffort"].is_string()));
            }
            workflow.commit(next)?;
            Ok(Some((id, task)))
        })?;
        if let Some((id, task)) = next {
            self.dispatch(&id, &task)?;
            // Other nodes can become runnable while this node awaits its result.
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
        let (node, edges, comfy) = self.update(|workflow| {
            let node = workflow.state()["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|node| node["id"] == task["nodeId"])
                .ok_or("节点不存在。")?;
            let edges = workflow.state()["edges"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|edge| edge["sourceNodeId"] == node["id"])
                .cloned()
                .collect::<Vec<_>>();
            Ok((
                node.clone(),
                edges,
                workflow.state()["project"]["template"] == "comfyui",
            ))
        })?;
        if edges.is_empty()
            && !node["tools"]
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
                &node,
                edges,
                Arc::downgrade(session),
                &self.project,
                comfy,
                requires_native_meta,
            )
            .map(Some)
    }

    fn dispatch(&mut self, id: &str, task: &Value) -> Result<(), String> {
        if task["mode"] == "demo" {
            return self.update(|owner| {
                let mut next = owner.store.candidate();
                if state::halt_before_turn(&mut next, id) {
                    return owner.commit(next);
                }
                let before = next["tasks"].as_array().unwrap().len();
                if let Err(message) = crate::demo::execute(&mut next, id) {
                    let mut original = owner.store.candidate();
                    state::fail(&mut original, id, &message, false);
                    return owner.commit(original);
                }
                let target = next["tasks"]
                    .get(before)
                    .and_then(|task| task["id"].as_str())
                    .map(str::to_owned);
                let result = next["tasks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|t| t["id"] == id && !t["terminal"].is_null())
                    .map(|t| t["result"].clone());
                owner.commit_delivery(next, target, result.as_ref().map(|v| (id, v)))
            });
        }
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
            if task["threadId"].is_null() {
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
                .and_then(|t| t["threadId"].as_str())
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
                            t["threadId"].as_str()?.to_owned(),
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
