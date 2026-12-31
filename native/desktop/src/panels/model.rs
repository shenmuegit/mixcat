use super::{files, policy, PanelHost};
use crate::workbench::ProjectScope;
use serde_json::{json, Value};
use std::sync::Arc;
use std::{collections::HashMap, path::PathBuf};

#[derive(Clone)]
pub struct Entry {
    pub panel: Value,
    pub root: PathBuf,
    pub label: String,
    pub media_token: String,
}
#[derive(Clone)]
pub enum Effect {
    Open(Entry),
    Close(String),
    Navigate {
        label: String,
        url: Option<String>,
        action: Option<String>,
    },
    Present {
        label: String,
        bounds: Option<Value>,
    },
}
pub trait Port {
    fn size(&self) -> Result<(u32, u32), String>;
    fn effect(&self, effect: Effect) -> Result<(), String>;
    fn notify(&self, snapshot: &Value);
}
#[derive(Clone)]
pub struct Binding {
    pub project: String,
    pub session: String,
    pub generation: u64,
}
#[derive(Default)]
pub struct Model {
    catalog: Arc<ProjectScope>,
    pub entries: Vec<Entry>,
    active: HashMap<(String, String), String>,
    pub binding: Option<Binding>,
    layout: Option<(String, String, Value)>,
    generation: u64,
    revision: u64,
    pub closed: bool,
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn key(project: &str, session: &str) -> (String, String) {
    (project.into(), session.into())
}
impl Model {
    pub fn scope(&self, project: &str, session: &str) -> Result<PathBuf, String> {
        self.catalog
            .known_session(project, session)
            .cloned()
            .ok_or_else(|| "面板必须属于已打开项目的执行会话。".into())
    }
    pub fn selected(&self, project: &str) -> bool {
        self.catalog.selected.as_deref() == Some(project)
    }
    pub fn entry(&self, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.panel["id"] == id)
    }
    pub fn entry_mut(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries
            .iter_mut()
            .find(|entry| entry.panel["id"] == id)
    }
    fn find(&self, request: &Value) -> Result<&Entry, String> {
        self.entry(text(&request["panelId"]))
            .filter(|entry| {
                entry.panel["projectId"] == request["projectId"]
                    && entry.panel["sessionId"] == request["sessionId"]
            })
            .ok_or_else(|| "面板不属于当前会话。".into())
    }
    pub fn hide(&mut self) {
        self.layout = None;
    }
    pub fn unbind(&mut self) {
        self.binding = None;
        self.hide();
    }
    pub fn snapshot(&mut self, project: &str, session: &str) -> Value {
        self.revision += 1;
        let mut snapshot = json!({"projectId":project,"sessionId":session,"revision":self.revision,"panels":self.entries.iter().filter(|entry|entry.panel["projectId"]==project&&entry.panel["sessionId"]==session).map(|entry|entry.panel.clone()).collect::<Vec<_>>(),"activePanelId":self.active.get(&key(project,session))});
        if let Some(binding) = &self.binding {
            if binding.project == project && binding.session == session {
                snapshot["generation"] = json!(binding.generation);
            }
        }
        snapshot
    }
    pub fn present(&self) -> Vec<Effect> {
        self.entries
            .iter()
            .map(|entry| {
                let visible = self
                    .layout
                    .as_ref()
                    .filter(|(project, session, bounds)| {
                        entry.panel["projectId"] == *project
                            && entry.panel["sessionId"] == *session
                            && self
                                .active
                                .get(&key(project, session))
                                .is_some_and(|id| entry.panel["id"] == *id)
                            && bounds["width"].as_u64().unwrap_or(0) > 0
                            && bounds["height"].as_u64().unwrap_or(0) > 0
                    })
                    .map(|(_, _, bounds)| bounds.clone());
                Effect::Present {
                    label: entry.label.clone(),
                    bounds: visible,
                }
            })
            .collect()
    }
    pub fn observe(&mut self, scope: Arc<ProjectScope>) -> Vec<Effect> {
        if self.closed || scope.version < self.catalog.version {
            return Vec::new();
        }
        self.catalog = scope;
        let mut effects = Vec::new();
        self.entries.retain(|entry| {
            let keep = self
                .catalog
                .projects
                .get(text(&entry.panel["projectId"]))
                .is_some_and(|project| {
                    project.root == entry.root
                        && project.sessions.contains(text(&entry.panel["sessionId"]))
                });
            if !keep {
                effects.push(Effect::Close(entry.label.clone()));
                self.active.remove(&key(
                    text(&entry.panel["projectId"]),
                    text(&entry.panel["sessionId"]),
                ));
            }
            keep
        });
        if self.binding.as_ref().is_some_and(|binding| {
            self.catalog.selected.as_deref() != Some(&binding.project)
                || self.scope(&binding.project, &binding.session).is_err()
        }) {
            self.unbind();
            effects.extend(self.present());
        }
        effects
    }
    fn prepare(
        &mut self,
        request: &Value,
        size: (u32, u32),
    ) -> Result<(Vec<Effect>, bool), String> {
        if self.closed {
            return Err("面板已关闭。".into());
        }
        if !request.is_object() {
            return Err("面板请求不正确。".into());
        }
        let project = text(&request["projectId"]);
        let session = text(&request["sessionId"]);
        let root = self.scope(project, session)?;
        let scope = key(project, session);
        let mut effects = Vec::new();
        match text(&request["type"]) {
            "bind" => {
                if self.selected(project) {
                    self.generation += 1;
                    self.binding = Some(Binding {
                        project: project.into(),
                        session: session.into(),
                        generation: self.generation,
                    });
                    self.hide();
                }
            }
            "open" => {
                let target = &request["target"];
                let kind = text(&target["type"]);
                if !["url", "file"].contains(&kind) {
                    return Err("面板内容不正确。".into());
                }
                let path = if kind == "file" {
                    Some(files::panel_file_path(
                        &root,
                        target["path"].as_str().ok_or("文件路径不正确。")?,
                    )?)
                } else {
                    None
                };
                let url = if kind == "url" {
                    Some(policy::panel_url(&target["url"])?)
                } else {
                    None
                };
                if let Some(previous) = self.entries.iter().find(|entry| {
                    entry.panel["projectId"] == project
                        && entry.panel["sessionId"] == session
                        && if let Some(path) = &path {
                            entry.panel["path"].as_str() == path.to_str()
                        } else {
                            entry.panel["kind"] == "browser"
                                && entry.panel["url"].as_str() == url.as_deref()
                        }
                }) {
                    self.active
                        .insert(scope.clone(), text(&previous.panel["id"]).into());
                } else {
                    let id = files::id()?;
                    let title = if let Some(title) = request["title"].as_str() {
                        String::from_utf16_lossy(
                            &title.encode_utf16().take(160).collect::<Vec<_>>(),
                        )
                    } else if let Some(path) = &path {
                        path.file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned()
                    } else {
                        url::Url::parse(url.as_ref().unwrap())
                            .unwrap()
                            .host_str()
                            .unwrap_or_default()
                            .into()
                    };
                    let mut panel = json!({"id":id,"projectId":project,"sessionId":session,"kind":if path.is_some(){"file"}else{"browser"},"title":title,"loading":true,"canGoBack":false,"canGoForward":false});
                    if let Some(path) = path {
                        panel["path"] = json!(path);
                    }
                    if let Some(url) = url {
                        panel["url"] = json!(url);
                    }
                    let entry = Entry {
                        label: format!("panel-{id}"),
                        panel,
                        root,
                        media_token: String::new(),
                    };
                    self.active.insert(scope.clone(), id);
                    effects.push(Effect::Open(entry.clone()));
                    self.entries.push(entry);
                }
            }
            "activate" => {
                let id = text(&self.find(request)?.panel["id"]).to_owned();
                self.active.insert(scope.clone(), id);
            }
            "close" => {
                let entry = self.find(request)?.clone();
                let id = text(&entry.panel["id"]);
                self.entries.retain(|entry| entry.panel["id"] != id);
                effects.push(Effect::Close(entry.label));
                if self.active.get(&scope).is_some_and(|active| active == id) {
                    self.revision += 1;
                    if let Some(next) = self.entries.iter().rev().find(|entry| {
                        entry.panel["projectId"] == project && entry.panel["sessionId"] == session
                    }) {
                        self.active
                            .insert(scope.clone(), text(&next.panel["id"]).into());
                    } else {
                        self.active.remove(&scope);
                    }
                }
            }
            "navigate" => {
                let entry = self.find(request)?;
                let url = if request.get("url").is_some() {
                    if entry.panel["kind"] != "browser" {
                        return Err("文件预览不能导航到网页。".into());
                    }
                    Some(policy::panel_url(&request["url"])?)
                } else {
                    None
                };
                let action = request["action"].as_str().map(String::from);
                effects.push(Effect::Navigate {
                    label: entry.label.clone(),
                    url,
                    action,
                });
            }
            "layout" => {
                let generation = policy::generation(&request["generation"])?;
                if !self.binding.as_ref().is_some_and(|binding| {
                    binding.project == project
                        && binding.session == session
                        && binding.generation == generation
                }) {
                    return Ok((effects, false));
                }
                if let Some(bounds) = policy::bounds(&request["bounds"], size.0, size.1)? {
                    self.layout = Some((project.into(), session.into(), bounds));
                } else if self
                    .layout
                    .as_ref()
                    .is_some_and(|(p, s, _)| p == project && s == session)
                {
                    self.layout = None;
                }
            }
            "list" => {}
            _ => return Err("不支持的面板操作。".into()),
        };
        effects.extend(self.present());
        Ok((effects, true))
    }
}
impl PanelHost {
    pub fn request(&self, command: &Value, port: &dyn Port) -> Result<Value, String> {
        let size = if command["type"] == "layout" {
            port.size()?
        } else {
            (0, 0)
        };
        let (effects, notify, previous_active) = {
            let mut state = self.inner.lock().map_err(|_| "面板状态不可用。")?;
            let previous = state
                .active
                .get(&key(
                    text(&command["projectId"]),
                    text(&command["sessionId"]),
                ))
                .cloned();
            let (effects, notify) = state.prepare(command, size)?;
            (effects, notify, previous)
        };
        for effect in effects {
            if let Err(error) = port.effect(effect.clone()) {
                if let Effect::Open(entry) = effect {
                    let mut state = self.inner.lock().unwrap();
                    let id = entry.panel["id"].clone();
                    state.entries.retain(|entry| entry.panel["id"] != id);
                    let scope = key(
                        text(&entry.panel["projectId"]),
                        text(&entry.panel["sessionId"]),
                    );
                    if state
                        .active
                        .get(&scope)
                        .is_some_and(|active| Some(active.as_str()) == id.as_str())
                    {
                        if let Some(previous) = previous_active
                            .as_ref()
                            .filter(|previous| state.entry(previous).is_some())
                        {
                            state.active.insert(scope, previous.clone());
                        } else {
                            state.active.remove(&scope);
                        }
                    }
                }
                return Err(error);
            }
        }
        let snapshot = self
            .inner
            .lock()
            .map_err(|_| "面板状态不可用。")?
            .snapshot(text(&command["projectId"]), text(&command["sessionId"]));
        if notify {
            port.notify(&snapshot);
        }
        Ok(snapshot)
    }
    #[cfg(test)]
    pub fn observe_with(&self, snapshot: &Value, port: &dyn Port) -> Result<(), String> {
        let mut scope = self.inner.lock().unwrap().catalog.clone();
        if !Arc::make_mut(&mut scope).accept_update(snapshot, true) {
            return Ok(());
        }
        self.observe_scope(scope, port)
    }
    pub fn observe_scope(
        &self,
        snapshot: Arc<ProjectScope>,
        port: &dyn Port,
    ) -> Result<(), String> {
        let effects = self
            .inner
            .lock()
            .map_err(|_| "面板状态不可用。")?
            .observe(snapshot);
        for effect in effects {
            port.effect(effect)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Driver {
        views: Mutex<HashMap<String, Option<Value>>>,
        events: Mutex<Vec<Value>>,
    }
    impl Port for Driver {
        fn size(&self) -> Result<(u32, u32), String> {
            Ok((800, 600))
        }
        fn effect(&self, effect: Effect) -> Result<(), String> {
            let mut views = self.views.lock().unwrap();
            match effect {
                Effect::Open(entry) => {
                    views.insert(entry.label, None);
                }
                Effect::Close(label) => {
                    views.remove(&label);
                }
                Effect::Present { label, bounds } => {
                    views.insert(label, bounds);
                }
                Effect::Navigate { .. } => {}
            }
            Ok(())
        }
        fn notify(&self, snapshot: &Value) {
            self.events.lock().unwrap().push(snapshot.clone());
        }
    }
    fn observed(root: &std::path::Path, id: &str, revision: u64) -> Value {
        json!({"generation":1,"revision":revision,"projects":[{"id":"a","root":root.join("a")},{"id":"b","root":root.join("b")}],"selected":{"project":{"id":id,"root":root.join(id)},"sessions":[{"id":"s"}]}})
    }
    #[test]
    fn failed_native_creation_restores_the_previously_active_panel() {
        struct Failure<'a>(&'a Driver);
        impl Port for Failure<'_> {
            fn size(&self) -> Result<(u32, u32), String> {
                self.0.size()
            }
            fn effect(&self, effect: Effect) -> Result<(), String> {
                if matches!(effect, Effect::Open(_)) {
                    Err("native creation failed".into())
                } else {
                    self.0.effect(effect)
                }
            }
            fn notify(&self, value: &Value) {
                self.0.notify(value);
            }
        }
        let root = super::super::files::tests::fixture("model-creation-failed");
        std::fs::create_dir(root.join("a")).unwrap();
        let host = PanelHost::default();
        let port = Driver::default();
        host.observe_with(&observed(&root, "a", 1), &port).unwrap();
        let request = |url: &str| json!({"type":"open","projectId":"a","sessionId":"s","target":{"type":"url","url":url}});
        let first = host
            .request(&request("https://example.test/first"), &port)
            .unwrap();
        assert!(host
            .request(&request("https://example.test/failed"), &Failure(&port))
            .is_err());
        let after = host
            .request(
                &json!({"type":"list","projectId":"a","sessionId":"s"}),
                &port,
            )
            .unwrap();
        assert_eq!(after["activePanelId"], first["activePanelId"]);
        assert_eq!(after["panels"].as_array().unwrap().len(), 1);
    }
    #[test]
    fn panel_commands_match_recorded_navigation_and_window_outcomes() {
        let root = super::super::files::tests::fixture("model");
        for project in ["a", "b"] {
            std::fs::create_dir_all(root.join(project)).unwrap();
        }
        std::fs::write(root.join("a/readme.txt"), "test").unwrap();
        let steps: Vec<Value> = serde_json::from_str(include_str!("cases/model.json")).unwrap();
        let host = PanelHost::default();
        let port = Driver::default();
        host.observe_with(&observed(&root, "a", 1), &port).unwrap();
        let mut ids = Vec::<String>::new();
        fn normalize(value: &mut Value, ids: &mut Vec<String>, root: &str) {
            match value {
                Value::String(text) => {
                    if text.len() == 36
                        && text.chars().enumerate().all(|(index, ch)| {
                            if [8, 13, 18, 23].contains(&index) {
                                ch == '-'
                            } else {
                                ch.is_ascii_hexdigit()
                            }
                        })
                    {
                        let index = if let Some(index) = ids.iter().position(|id| id == text) {
                            index
                        } else {
                            ids.push(text.clone());
                            ids.len() - 1
                        };
                        *text = format!("panel-{index}");
                    } else {
                        if let Some(relative) = text.strip_prefix(root) {
                            *text = format!("$ROOT{}", relative.replace('\\', "/"));
                        }
                    }
                }
                Value::Array(values) => {
                    for value in values {
                        normalize(value, ids, root)
                    }
                }
                Value::Object(values) => {
                    for value in values.values_mut() {
                        normalize(value, ids, root)
                    }
                }
                _ => {}
            }
        }
        let mut actual_ids = Vec::<String>::new();
        for step in steps {
            let mut command = step["command"].clone();
            if let Some(index) = command["ref"].as_u64() {
                command["panelId"] = json!(actual_ids[index as usize]);
                command.as_object_mut().unwrap().shift_remove("ref");
            }
            let mut result = match host.request(&command, &port) {
                Ok(value) => {
                    for panel in value["panels"].as_array().unwrap() {
                        let id = panel["id"].as_str().unwrap().to_owned();
                        if !actual_ids.contains(&id) {
                            actual_ids.push(id);
                        }
                    }
                    json!({"value":value})
                }
                Err(error) => json!({"error":error}),
            };
            normalize(&mut result, &mut ids, root.to_str().unwrap());
            assert_eq!(result, step["expected"], "{command}");
        }
    }
    #[test]
    fn panel_binding_open_replay_layout_and_project_switch_keep_scoped_native_views() {
        let root = super::super::files::tests::fixture("panel-model");
        for name in ["a", "b"] {
            std::fs::create_dir(root.join(name)).unwrap();
        }
        let host = PanelHost::default();
        let port = Driver::default();
        host.observe_with(&observed(&root, "a", 1), &port).unwrap();
        let request = |kind: &str| json!({"type":kind,"projectId":"a","sessionId":"s"});
        assert!(host
            .request(&json!({"type":"bind","projectId":"a","nodeId":"s"}), &port)
            .is_err());
        let bound = host.request(&request("bind"), &port).unwrap();
        assert_eq!(bound["generation"], 1);
        assert_eq!(bound["sessionId"], "s");
        let mut open = request("open");
        open["target"] = json!({"type":"url","url":"https://example.test/page"});
        let first = host.request(&open, &port).unwrap();
        assert_eq!(first["panels"].as_array().unwrap().len(), 1);
        assert_eq!(first["panels"][0]["title"], "example.test");
        assert_eq!(first["panels"][0]["sessionId"], "s");
        assert_eq!(
            host.request(&open, &port).unwrap()["activePanelId"],
            first["activePanelId"]
        );
        let next = host.request(&request("bind"), &port).unwrap();
        assert_eq!(next["generation"], 2);
        let mut layout = request("layout");
        layout["generation"] = json!(1);
        layout["bounds"] = json!({"x":5,"y":10,"width":2000,"height":2000});
        host.request(&layout, &port).unwrap();
        assert!(port.views.lock().unwrap().values().all(Option::is_none));
        layout["generation"] = json!(2);
        host.request(&layout, &port).unwrap();
        assert_eq!(
            port.views
                .lock()
                .unwrap()
                .values()
                .find_map(Clone::clone)
                .unwrap(),
            json!({"x":5,"y":10,"width":795,"height":590})
        );
        host.observe_with(&observed(&root, "b", 2), &port).unwrap();
        assert!(port.views.lock().unwrap().values().all(Option::is_none));
        assert!(host.request(&json!({"type":"activate","projectId":"b","sessionId":"s","panelId":first["activePanelId"]}),&port).is_err());
        let old = host.request(&layout, &port).unwrap();
        assert!(old.get("generation").is_none());
        assert!(port.views.lock().unwrap().values().all(Option::is_none));
        let mut removed = observed(&root, "a", 3);
        removed["selected"]["sessions"] = json!([]);
        host.observe_with(&removed, &port).unwrap();
        assert!(port.views.lock().unwrap().is_empty());
    }
}
