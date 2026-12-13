use crate::{
    native_session::account_available,
    project::{load_projects, Project},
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
    completed: Instant,
}
pub struct Dispatcher {
    root: PathBuf,
    projects: Vec<Project>,
    unavailable: Vec<Value>,
    selected: Option<String>,
    entries: HashMap<String, Entry>,
    generation: u64,
    revision: u64,
}

// Worker callbacks and the client connections share one publication order.
// No native RPC or socket write is awaited with the dispatcher locked.
pub struct Engine {
    feed: crate::feed::Feed,
    dispatcher: Mutex<Dispatcher>,
    changed: Condvar,
}

impl Engine {
    pub fn new(dispatcher: Dispatcher) -> Self {
        Self {
            feed: crate::feed::Feed::open(&dispatcher.root),
            dispatcher: Mutex::new(dispatcher),
            changed: Condvar::new(),
        }
    }

    pub fn request(self: &Arc<Self>, request: &Value) -> Result<Value, String> {
        if request["subscribeFeed"] == true {
            return self.feed.subscribe(request);
        }
        let mut state = self
            .dispatcher
            .lock()
            .map_err(|_| "Engine state unavailable")?;
        if let Some(envelope) = request.get("envelope") {
            let previous = state.revision;
            let reply = state.command(envelope, self);
            if state.revision != previous {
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

impl Dispatcher {
    pub fn open(root: &Path) -> Result<Self, String> {
        let generation = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64;
        let catalog = load_projects(root)?;
        Ok(Self {
            root: root.to_owned(),
            projects: catalog.projects,
            unavailable: catalog.unavailable,
            selected: None,
            entries: HashMap::new(),
            generation,
            revision: 0,
        })
    }

    fn prune(&mut self) {
        self.entries
            .retain(|_, entry| entry.completed.elapsed() <= Duration::from_secs(120));
        if self.entries.len() > 32 {
            let mut completed: Vec<_> = self
                .entries
                .iter()
                .map(|(id, entry)| (id.clone(), entry.completed))
                .collect();
            completed.sort_by_key(|(_, at)| *at);
            for (id, _) in completed.into_iter().take(self.entries.len() - 32) {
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

    fn command(&mut self, envelope: &Value, engine: &Arc<Engine>) -> Result<Value, String> {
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
        self.prune();
        if let Some(entry) = self.entries.get(id) {
            if entry.command != *command {
                return Err("同一命令编号不能用于不同内容。".into());
            }
            return if entry.receipt["status"] == "succeeded" {
                Ok(entry.receipt["result"].clone())
            } else {
                Err(entry.receipt["error"].as_str().unwrap().into())
            };
        }
        let result = self.apply(command, engine);
        let receipt = match &result {
            Ok(value) => json!({"id":id,"status":"succeeded","result":value}),
            Err(error) => json!({"id":id,"status":"failed","error":error}),
        };
        self.entries.insert(
            id.into(),
            Entry {
                command: command.clone(),
                receipt,
                completed: Instant::now(),
            },
        );
        result
    }

    fn apply(&mut self, command: &Value, engine: &Arc<Engine>) -> Result<Value, String> {
        if matches!(
            command["type"].as_str(),
            Some(
                "feed_snapshot"
                    | "list_feed_runs"
                    | "list_feed_results"
                    | "read_feed_history"
                    | "get_feed_entry"
            )
        ) {
            let feed = engine.feed.command(command)?;
            return Ok(json!({"snapshot":self.snapshot(None),"feed":feed}));
        }
        let requested = command
            .get("projectId")
            .map(|value| value.as_str().ok_or("项目编号格式不正确。"))
            .transpose()?;
        if command["type"] != "snapshot" {
            let id = requested.ok_or("必须指定项目。")?;
            let project = self
                .projects
                .iter_mut()
                .find(|p| p.id() == id)
                .ok_or("找不到项目。")?;
            Workflow::apply(engine, &self.root, project, command)?;
            self.revision += 1;
        } else if let Some(id) = requested {
            if !self.projects.iter().any(|project| project.id() == id) {
                return Err("找不到项目。".into());
            }
            if command["background"] != true {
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
        let available = account_available(&self.root);
        let runtime = match selected {
            Some(Project::Owned(workflow)) => workflow.runtime_status(available),
            _ => Value::Null,
        };
        let selected = selected.map(Project::snapshot).unwrap_or(Value::Null);
        let mut projects: Vec<_> = self.projects.iter().map(Project::summary).collect();
        projects.extend(self.unavailable.iter().cloned());
        projects.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
        json!({"generation":self.generation,"revision":self.revision,"projects":projects,"selected":selected,"runtime":runtime,
            "account":{"connected":available,"authenticated":available,"accountLabel":if available {Some("Codex 已登录")}else{None},"error":null,"mode":"codex"}})
    }
}
