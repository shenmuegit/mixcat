use crate::project::{load_projects, Project};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

struct Entry {
    command: Value,
    receipt: Value,
    completed: Instant,
}
pub struct Dispatcher {
    projects: Vec<Project>,
    unavailable: Vec<Value>,
    selected: Option<String>,
    entries: HashMap<String, Entry>,
    generation: u64,
    revision: u64,
}

impl Dispatcher {
    pub fn open(root: &Path) -> Result<Self, String> {
        let generation = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64;
        let catalog = load_projects(root)?;
        Ok(Self {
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

    pub fn command(&mut self, envelope: &Value) -> Result<Value, String> {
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
        let result = self.apply(command);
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

    fn apply(&mut self, command: &Value) -> Result<Value, String> {
        if command["type"] != "snapshot" {
            return Err("当前 Rust 引擎只支持读取项目快照。".into());
        }
        let requested = command
            .get("projectId")
            .map(|value| value.as_str().ok_or("项目编号格式不正确。"))
            .transpose()?;
        if let Some(id) = requested {
            if !self.projects.iter().any(|project| project.id() == id) {
                return Err("找不到项目。".into());
            }
            if command["background"] != true {
                self.selected = Some(id.into());
            }
        }
        let selected_id = requested.or(self.selected.as_deref());
        let selected = self
            .projects
            .iter()
            .find(|project| Some(project.id()) == selected_id)
            .map(Project::snapshot)
            .unwrap_or(Value::Null);
        let mut projects: Vec<_> = self.projects.iter().map(Project::summary).collect();
        projects.extend(self.unavailable.iter().cloned());
        projects.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
        self.revision += 1;
        Ok(
            json!({"snapshot":{"generation":self.generation,"revision":self.revision,"projects":projects,"selected":selected,"runtime":null,
            "account":{"connected":false,"authenticated":false,"accountLabel":null,"error":null,"mode":"codex"}}}),
        )
    }
}
