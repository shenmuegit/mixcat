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
}

pub struct Workflow {
    store: ProjectStore,
    admitted: HashSet<String>,
    wake: mpsc::Sender<Signal>,
    pub version: u64,
    connected: bool,
    execution_error: Option<String>,
}

impl Workflow {
    pub fn state(&self) -> &Value {
        self.store.current()
    }

    pub fn runtime_status(&self, account_available: bool) -> Value {
        json!({"mode":"codex","connected":self.connected,"authenticated":self.connected && account_available,
            "error":self.execution_error,"accountLabel":null})
    }

    pub fn apply(
        engine: &Arc<Engine>,
        workbench: &Path,
        project: &mut Project,
        command: &Value,
    ) -> Result<(), String> {
        let action = command["type"].as_str().ok_or("命令格式不正确。")?;
        match action {
            "start" | "send_message" | "resume" | "resume_node" => {
                if !account_available(workbench) {
                    return Err("请先在设置中连接并登录客户端 Codex 账号。".into());
                }
            }
            "stop" | "pause" | "pause_node" => {}
            _ => return Err("此命令尚未迁入 Rust 引擎。".into()),
        }
        match project {
            Project::Owned(workflow) => workflow.submit(action, command),
            Project::Snapshot(snapshot) => {
                let mut workflow = Self::claim(engine, workbench, snapshot)?;
                workflow.submit(action, command)?;
                *project = Project::Owned(Box::new(workflow));
                Ok(())
            }
        }
    }

    fn claim(engine: &Arc<Engine>, workbench: &Path, snapshot: &Value) -> Result<Self, String> {
        let root = PathBuf::from(
            snapshot["project"]["root"]
                .as_str()
                .ok_or("项目目录缺失。")?,
        );
        let mut store = ProjectStore::open(&root).map_err(|error| error.to_string())?;
        if store.current()["project"]["id"] != snapshot["project"]["id"] {
            return Err("项目登记已发生变化，请重新打开工作台。".into());
        }
        let mut recovered = store.candidate();
        if state::recover(&mut recovered) {
            store.commit(recovered).map_err(|e| e.to_string())?;
        }
        let (wake, receiver) = mpsc::channel();
        let worker = Worker {
            engine: Arc::downgrade(engine),
            project: root,
            workbench: workbench.to_owned(),
            id: snapshot["project"]["id"].as_str().unwrap().to_owned(),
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
        })
    }

    fn submit(&mut self, action: &str, command: &Value) -> Result<(), String> {
        let mut candidate = self.store.candidate();
        let mut admitted = Vec::new();
        if matches!(action, "start" | "send_message") {
            admitted.push(state::enqueue(&mut candidate, command)?);
        } else {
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
        if let Signal::Native(source, event) = signal {
            if self.session.is_none() || self.generation != source {
                return Ok(());
            }
            match event {
                CodexEvent::Notification { method, params } => {
                    self.update(|workflow| {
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
        let node = &task["nodeSnapshot"];
        let edges = self.update(|workflow| {
            Ok(workflow.state()["edges"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|edge| edge["sourceNodeId"] == node["id"])
                .cloned()
                .collect::<Vec<_>>())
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
            .bind(self.engine.clone(), &self.id, node, edges)
            .map(Some)
    }

    fn dispatch(&mut self, id: &str, task: &Value) -> Result<(), String> {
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
            state::record_session(&mut next, id, prepared.provenance, prepared.configuration)?;
            let halted = state::halt_before_turn(&mut next, id);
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
