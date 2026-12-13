use crate::{
    commands::Engine,
    mcp::Gateway,
    native_session::{account_available, NativeSession},
    project::Project,
    workflow_state as state,
};
use chrono::{DateTime, SecondsFormat, Utc};
use mixcat_engine::{codex::CodexEvent, store::ProjectStore};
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
    Native(u64, CodexEvent),
    Query(Value, mpsc::Sender<Result<Value, String>>),
}

pub struct Workflow {
    store: ProjectStore,
    admitted: HashSet<String>,
    wake: mpsc::Sender<Signal>,
    pub version: u64,
    connected: bool,
    execution_error: Option<String>,
    resetting: bool,
    pending_queries: usize,
    fresh_threads: HashSet<String>,
}

impl Workflow {
    pub fn state(&self) -> &Value {
        self.store.current()
    }

    pub fn runtime_status(&self, account_available: bool) -> Value {
        let demo = self.state()["project"]["mode"] == "demo";
        json!({"mode":self.state()["project"]["mode"],"connected":demo||self.connected,"authenticated":demo||(self.connected && account_available),
            "error":self.execution_error,"accountLabel":null})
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
                let demo = if matches!(action, "resume" | "resume_node") {
                    project.state()["project"]["mode"] == "demo"
                } else {
                    command["mode"] == "demo"
                };
                if !demo && !account_available(workbench) {
                    return Err("请先在设置中连接并登录客户端 Codex 账号。".into());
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

    fn idle_for_reset(&self) -> Result<(), String> {
        if self.pending_queries != 0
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
    ) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
        let reset = command["type"] == "reset_workflow";
        if reset {
            if project.state()["project"]["template"] == "comfyui" {
                return Err("ComfyUI 项目不能重置协作图；请在原生画布中管理工作流和版本。".into());
            }
            if command["confirmed"] != true {
                return Err("重置前请明确确认清空全部节点会话，此操作不可撤销。".into());
            }
        }
        let (tx, rx) = mpsc::channel();
        if command["type"] == "read_history" {
            let state = project.state();
            let node = ["nodes", "archivedNodes"]
                .iter()
                .flat_map(|f| state[*f].as_array().into_iter().flatten())
                .find(|node| node["id"] == command["nodeId"])
                .ok_or("节点不存在。")?;
            if state["project"]["mode"] == "demo"
                || node["threads"][state["project"]["mode"].as_str().unwrap()]
                    .as_str()
                    .is_none_or(str::is_empty)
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
        if reset {
            owner.idle_for_reset()?;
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
        owner
            .wake
            .send(Signal::Query(command.clone(), tx))
            .map_err(|_| "项目执行器已停止，请重新打开工作台。")?;
        owner.pending_queries += 1;
        owner.resetting = reset;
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
        workbench: &Path,
        mut store: ProjectStore,
    ) -> Result<Self, String> {
        let root = PathBuf::from(
            store.current()["project"]["root"]
                .as_str()
                .ok_or("项目目录缺失。")?,
        );
        let mut recovered = store.candidate();
        if state::recover(&mut recovered) {
            store.commit(recovered).map_err(|e| e.to_string())?;
        }
        let (wake, receiver) = mpsc::channel();
        let worker = Worker {
            engine: Arc::downgrade(engine),
            project: root,
            workbench: workbench.to_owned(),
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
            execution_error: None,
            resetting: false,
            pending_queries: 0,
            fresh_threads: HashSet::new(),
        })
    }

    fn submit(&mut self, action: &str, command: &Value, action_id: &str) -> Result<(), String> {
        if self.resetting {
            return Err("项目正在删除或重置，请稍后操作。".into());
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
        self.admitted.extend(admitted);
        self.wake
            .send(Signal::Wake)
            .map_err(|_| "项目执行器已停止，请重新打开工作台。".to_string())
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
    workbench: PathBuf,
    project: PathBuf,
    id: String,
    session: Option<Arc<NativeSession>>,
    gateway: Option<Gateway>,
    generation: u64,
    interrupted: HashSet<(String, String)>,
}

impl Worker {
    fn reset(&mut self) -> Result<Value, String> {
        self.gateway.take();
        if let Some(session) = self.session.take() {
            session.close()?;
        }
        self.interrupted.clear();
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
        session: &NativeSession,
        command: &Value,
    ) -> Result<Value, String> {
        match command["type"].as_str() {
            Some("connect") => {
                session.ensure_account()?;
                Ok(json!({}))
            }
            Some("catalog") => crate::session_queries::catalog(session, project)
                .map(|catalog| json!({"catalog":catalog})),
            Some("read_history") => {
                let node = command["nodeId"].as_str().ok_or("节点不存在。")?;
                let (mut candidate, version, fresh) = engine.update(id, |owner| {
                    let state = owner.state();
                    let pending = state["nodes"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|n| n["id"] == node)
                        .and_then(|n| n["threads"]["codex"].as_str())
                        .is_some_and(|id| owner.history_pending(id));
                    Ok((state.clone(), owner.version, pending))
                })?;
                if fresh {
                    return Ok(json!({"historyPending":true}));
                }
                let pending = crate::session_queries::history(session, &mut candidate, node)?;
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
        command: Value,
        reply: mpsc::Sender<Result<Value, String>>,
    ) -> Result<(), String> {
        let reset = command["type"] == "reset_workflow";
        let result = if reset {
            self.reset()
        } else {
            self.session().and_then(|session| {
                let engine = self.engine.upgrade().ok_or("引擎已退出。")?;
                let project = self.project.clone();
                let id = self.id.clone();
                let sender = reply.clone();
                // Keep control and native events on the project worker while RPCs wait.
                thread::Builder::new()
                    .name("mixcat-session-query".into())
                    .spawn(move || {
                        let result = Self::read_query(&engine, &id, &project, &session, &command);
                        let status = engine.update(&id, |owner| {
                            owner.pending_queries -= 1;
                            if !owner.connected {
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
        if reset || result.is_err() {
            self.update(|owner| {
                owner.pending_queries -= 1;
                if reset {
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
        if let Signal::Query(command, reply) = signal {
            return self.start_query(command, reply);
        }
        if let Signal::Native(source, event) = signal {
            if self.session.is_none() || self.generation != source {
                return Ok(());
            }
            match event {
                CodexEvent::Notification { method, params } => {
                    self.update(|workflow| {
                        if method == "turn/completed" {
                            if let Some(thread) = params["threadId"].as_str() {
                                workflow.fresh_threads.remove(thread);
                            }
                        }
                        let mut next = workflow.store.candidate();
                        if state::notification(&mut next, &method, &params) {
                            workflow.commit(next)?;
                        }
                        Ok(())
                    })?;
                }
                CodexEvent::Disconnected { .. } => {
                    self.session.take();
                    self.gateway.take();
                    self.interrupted.clear();
                    self.update(|workflow| {
                        workflow.connected = false;
                        workflow.fresh_threads.clear();
                        workflow.version += 1;
                        let mut next = workflow.store.candidate();
                        if state::recover(&mut next) {
                            workflow.commit(next)?;
                        }
                        Ok(())
                    })?;
                }
                CodexEvent::ServerRequest { .. } => unreachable!("handled on the event reader"),
            }
        }
        self.interrupt_pending()?;
        let next = self.update(|workflow| {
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

    fn session(&mut self) -> Result<Arc<NativeSession>, String> {
        if let Some(session) = &self.session {
            return Ok(Arc::clone(session));
        }
        let wake = self.update(|workflow| Ok(workflow.wake.clone()))?;
        self.generation += 1;
        let generation = self.generation;
        let session = Arc::new(NativeSession::connect(
            &self.workbench,
            &self.project,
            move |event| {
                let _ = wake.send(Signal::Native(generation, event));
            },
        )?);
        self.session = Some(Arc::clone(&session));
        self.update(|workflow| {
            workflow.connected = true;
            workflow.version += 1;
            Ok(())
        })?;
        Ok(session)
    }

    fn tools(&mut self, task: &Value) -> Result<Option<crate::mcp::Connection>, String> {
        let (node, edges) = self.update(|workflow| {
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
            Ok((node.clone(), edges))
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
        self.gateway
            .as_ref()
            .unwrap()
            .bind(
                self.engine.clone(),
                &self.id,
                &node,
                edges,
                Arc::downgrade(self.session.as_ref().unwrap()),
                &self.project,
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
        let session = match self.session() {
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
