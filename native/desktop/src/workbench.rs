//! Only authenticated engine replies may establish a project or a session scope.
use serde_json::Value;
use std::sync::Arc;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};

#[derive(Clone, Default)]
pub struct Project {
    pub root: PathBuf,
    pub sessions: HashSet<String>,
}
#[derive(Clone, Default)]
pub struct ProjectScope {
    pub projects: HashMap<String, Project>,
    pub selected: Option<String>,
    pub version: (u64, u64),
}
#[derive(Default)]
pub struct Workbench {
    pub scope: Arc<ProjectScope>,
    unsaved: HashSet<String>,
    pub feed_unsaved: bool,
}
impl ProjectScope {
    pub fn accept_update(&mut self, snapshot: &Value, navigating: bool) -> bool {
        let version = (
            snapshot["generation"].as_u64().unwrap_or(0),
            snapshot["revision"].as_u64().unwrap_or(0),
        );
        if version < self.version {
            return false;
        }
        let Some(catalog) = snapshot["projects"].as_array() else {
            return false;
        };
        // An old subscription or a command scoped to another project can return
        // at the latest global revision. Only navigation changes the live scope.
        if !navigating
            && self.selected.as_ref().is_some_and(|current| {
                snapshot["selected"]["project"]["id"].as_str() != Some(current.as_str())
                    && catalog.iter().any(|entry| {
                        entry["id"] == current.as_str()
                            && (entry["unavailable"].is_null() || entry["unavailable"] == false)
                    })
            })
        {
            return false;
        }
        let mut projects = HashMap::new();
        for entry in catalog
            .iter()
            .filter(|item| item["unavailable"].is_null() || item["unavailable"] == false)
        {
            let (Some(id), Some(root)) = (entry["id"].as_str(), entry["root"].as_str()) else {
                continue;
            };
            let root = PathBuf::from(root);
            let project = self
                .projects
                .remove(id)
                .filter(|p| p.root == root)
                .unwrap_or_else(|| Project {
                    root,
                    ..Project::default()
                });
            projects.insert(id.to_owned(), project);
        }
        let selected = &snapshot["selected"];
        self.selected = selected["project"]["id"].as_str().and_then(|id| {
            let project = projects.get_mut(id)?;
            if selected["project"]["root"].as_str()? != project.root.to_str()? {
                return None;
            }
            project.sessions = selected["sessions"]
                .as_array()?
                .iter()
                .filter_map(|s| s["id"].as_str().map(String::from))
                .collect();
            Some(id.into())
        });
        self.projects = projects;
        self.version = version;
        true
    }
    pub fn known_session(&self, project: &str, session: &str) -> Option<&PathBuf> {
        let scope = self.projects.get(project)?;
        scope.sessions.contains(session).then_some(&scope.root)
    }
}
impl Workbench {
    pub fn accept_update(&mut self, snapshot: &Value, navigating: bool) -> bool {
        Arc::make_mut(&mut self.scope).accept_update(snapshot, navigating)
    }
    #[cfg(test)]
    pub fn root(&self, project: &str, session: &str) -> Result<PathBuf, String> {
        if self.scope.selected.as_deref() != Some(project) {
            return Err("项目已切换。".into());
        }
        self.scope
            .known_session(project, session)
            .cloned()
            .ok_or("面板必须属于已打开项目的执行会话。".into())
    }
    pub fn dirty(&mut self, id: &str, value: bool) -> Result<(), String> {
        if value {
            if !matches!(id, "notes" | "canvases") && !self.scope.projects.contains_key(id) {
                return Err("项目不在当前工作台中。".into());
            }
            self.unsaved.insert(id.into());
        } else {
            self.unsaved.remove(id);
        }
        Ok(())
    }
    pub fn has_unsaved(&self) -> bool {
        self.feed_unsaved || !self.unsaved.is_empty()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn snapshot(id: &str, version: u64) -> Value {
        let project = json!({"id":id,"root":format!("project-{id}")});
        json!({"generation":4,"revision":version,"projects":[{"id":"a","root":"project-a"},{"id":"b","root":"project-b"}],"selected":{"project":project,"sessions":[{"id":"session"}]}})
    }
    #[test]
    fn project_selection_rejects_stale_snapshots_and_closed_session_handles() {
        let mut state = Workbench::default();
        state.accept_update(&snapshot("a", 1), true);
        assert_eq!(
            state.root("a", "session").unwrap(),
            PathBuf::from("project-a")
        );
        assert!(state.root("b", "session").is_err());
        state.accept_update(&snapshot("b", 3), true);
        state.accept_update(&snapshot("a", 2), true);
        assert!(state.root("a", "session").is_err());
        assert!(state.root("b", "session").is_ok());
        let mut removed = snapshot("b", 4);
        removed["selected"]["sessions"] = json!([]);
        state.accept_update(&removed, true);
        assert!(state.root("b", "session").is_err());
    }
    #[test]
    fn late_updates_for_a_previous_project_cannot_change_the_active_panel_scope() {
        let mut state = Workbench::default();
        state.accept_update(&snapshot("b", 3), true);
        // A poll made before navigation can return the old project's snapshot
        // at a newer global revision. A project item request can do the same.
        assert!(!state.accept_update(&snapshot("a", 4), false));
        assert!(state.root("b", "session").is_ok());
        assert!(state.accept_update(&snapshot("b", 4), false));
        assert!(state.accept_update(&snapshot("a", 5), true));
        assert!(state.root("a", "session").is_ok());
        assert!(!state.accept_update(&snapshot("b", 4), true));
    }
    #[test]
    fn an_explicit_available_flag_keeps_the_registered_project_in_scope() {
        let mut state = Workbench::default();
        let mut available = snapshot("a", 1);
        available["projects"][0]["unavailable"] = json!(false);
        assert!(state.accept_update(&available, true));
        assert!(state.root("a", "session").is_ok());
    }
    #[test]
    fn closing_prompts_cover_feed_notes_canvas_and_registered_projects() {
        let mut state = Workbench::default();
        state.accept_update(&snapshot("a", 1), true);
        assert!(!state.has_unsaved());
        assert!(state.dirty("other", true).is_err());
        for id in ["a", "notes", "canvases"] {
            state.dirty(id, true).unwrap();
            assert!(state.has_unsaved());
            state.dirty(id, false).unwrap();
            assert!(!state.has_unsaved());
        }
        state.feed_unsaved = true;
        assert!(state.has_unsaved());
    }
}
