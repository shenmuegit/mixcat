use super::*;
use crate::{
    deletion::{self, DirectoryIdentity, ProjectDeletion},
    feed::Feed,
    project::Catalog,
};
use std::fs;

type Identities = HashMap<String, DirectoryIdentity>;
type Pending = HashMap<String, ProjectDeletion>;

fn unavailable(project: &Value, error: &str) -> Value {
    let mut item = project.clone();
    item["status"] = json!("blocked");
    item["mode"] = json!("codex");
    item["updatedAt"] = json!(crate::workflow::now());
    item["unavailable"] = json!(format!("项目删除未完成：{error}"));
    item
}

// The atomic catalog replacement is the commit point, shared with the previous client.
pub(super) fn recover(root: &Path) -> Result<(Catalog, Identities, Pending), String> {
    let roots = registration::catalog(root)?;
    let mut failures = vec![];
    let mut pending = HashMap::new();
    for record in deletion::read_project_deletions(root, None)? {
        if roots
            .iter()
            .any(|p| registration::same_root(p, record.root()))
        {
            if let Err(error) = deletion::roll_back_project_deletion(root, &record) {
                failures.push(unavailable(&record.project, &error));
            }
        } else {
            let id = record.project["id"]
                .as_str()
                .ok_or("待删除项目编号缺失。")?
                .to_owned();
            if pending.insert(id, record).is_some() {
                return Err("存在重复的项目删除记录，请核对。".into());
            }
        }
    }
    let initial: HashMap<_, _> = roots
        .iter()
        .filter_map(|path| {
            deletion::capture_identity(path)
                .ok()
                .map(|identity| (path.clone(), identity))
        })
        .collect();
    let default_mode = RuntimeManager::open(root).active().as_str().to_owned();
    let mut catalog = crate::project::load_projects_with_mode(root, &default_mode)?;
    let mut identities = HashMap::new();
    for project in &catalog.projects {
        let path = Path::new(
            project.state()["project"]["root"]
                .as_str()
                .ok_or("项目目录缺失。")?,
        );
        if let Some(identity) = initial.get(path) {
            if deletion::capture_identity(path).as_ref() != Ok(identity) {
                failures.push(unavailable(
                    &project.state()["project"],
                    "项目目录已被替换，请重新打开并核对。",
                ));
                continue;
            }
            identities.insert(project.id().to_owned(), identity.clone());
        }
    }
    for failure in failures {
        catalog
            .projects
            .retain(|p| p.state()["project"]["root"] != failure["root"]);
        catalog.unavailable.retain(|p| p["root"] != failure["root"]);
        catalog.unavailable.push(failure);
    }
    Ok((catalog, identities, pending))
}

fn finalize(root: &Path, feed: &Feed, record: &mut ProjectDeletion) -> Result<(), String> {
    if record.wait_for_unlock {
        if registration::catalog(root)?
            .iter()
            .any(|path| record.contains(path))
        {
            return Err("待删除目录内还有其他登记的项目，请先处理这些项目。".into());
        }
        feed.assert_directory_unused(record.root())?;
    }
    deletion::complete_project_deletion(root, record)
}

impl Dispatcher {
    pub(super) fn finish_interrupted(&mut self, feed: &Feed) {
        self.pending.retain(|_, record| {
            if let Err(error) = finalize(&self.root, feed, record) {
                self.unavailable.push(unavailable(&record.project, &error));
                true
            } else {
                false
            }
        });
    }

    pub(super) fn check_removal(&self, id: &str, command: &Value) -> Result<bool, String> {
        if self.deleting.contains(id) {
            return Err("项目正在删除，请稍后操作。".into());
        }
        let project = self.projects.iter().find(|p| p.id() == id);
        let summary = project
            .map(|p| &p.state()["project"])
            .or_else(|| self.unavailable.iter().find(|item| item["id"] == id))
            .ok_or("找不到项目。")?;
        if !command["confirmedRoot"].is_string() || summary["root"] != command["confirmedRoot"] {
            return Err("请重新确认要永久删除的项目目录。".into());
        }
        Ok(project.is_none())
    }

    fn stage_removal(
        &mut self,
        feed: &Feed,
        id: &str,
        command: &Value,
    ) -> Result<Option<ProjectDeletion>, String> {
        if self.check_removal(id, command)? {
            if let Some(record) = self.pending.get(id) {
                return Ok(Some(record.clone()));
            }
            let root = Path::new(command["confirmedRoot"].as_str().unwrap());
            if !matches!(fs::symlink_metadata(root),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
            {
                return Err("项目状态不可用，请先恢复访问并核对未完成的任务。".into());
            }
            registration::remove_registration(&self.root, root)?;
            self.unavailable.retain(|p| p["id"] != id);
            return Ok(None);
        }
        let index = self
            .projects
            .iter()
            .position(|p| p.id() == id)
            .ok_or("找不到项目。")?;
        let project = &self.projects[index];
        let root = Path::new(command["confirmedRoot"].as_str().unwrap());
        feed.assert_directory_unused(root)?;
        let roots = registration::catalog(&self.root)?;
        if !roots.iter().any(|path| registration::same_root(path, root)) {
            return Err("项目索引已发生变化，请重新核对。".into());
        }
        let registered = self.identities.get(id).ok_or("无法确认项目原始目录。")?;
        let mut record = deletion::prepare_project_deletion(
            &self.root,
            &project.state()["project"],
            root.to_str().unwrap(),
            &roots,
            None,
            registered,
        )?;
        let saved = project.state().clone();
        // Release SQLite and the writer lease before moving the confirmed directory.
        drop(self.projects.remove(index));
        let result =
            deletion::stage_or_defer_project_deletion(&self.root, &record).and_then(|next| {
                record = next;
                registration::remove_registration(&self.root, root)
            });
        if let Err(error) = result {
            match deletion::roll_back_project_deletion(&self.root, &record) {
                Ok(()) => self.projects.insert(index, Project::Snapshot(saved)),
                Err(recovery) => {
                    self.unavailable
                        .push(unavailable(&record.project, &recovery));
                    if self.selected.as_deref() == Some(id) {
                        self.selected = None;
                    }
                    return Err(format!(
                        "项目删除未完成，原始文件需要核对。{error}；{recovery}"
                    ));
                }
            }
            return Err(error);
        }
        if self.selected.as_deref() == Some(id) {
            self.selected = None;
        }
        self.identities.remove(id);
        self.comfy.remove(id);
        self.latest_resets.remove(id);
        Ok(Some(record))
    }
}

impl Engine {
    pub(super) fn complete_removal(&self, command: &Value) -> Result<Value, String> {
        let id = command["projectId"].as_str().ok_or("必须指定项目。")?;
        // The workflow's deletion fence prevents new users of the slot. Drain
        // the host outside the dispatcher so native callbacks can still finish.
        let slot = {
            let mut state = self.dispatcher.lock().map_err(|_| "引擎已关闭。")?;
            let comfy = state
                .projects
                .iter()
                .any(|p| p.id() == id && p.state()["project"]["template"] == "comfyui");
            comfy.then(|| state.comfy_slot(id, true)).transpose()
        };
        let closed = slot.and_then(|slot| {
            if let Some(slot) = slot {
                if std::sync::Arc::strong_count(&slot) > 2 {
                    return Err("Comfy 仍有活动操作，请等待后重试。".into());
                }
                slot.close(true)?;
            }
            Ok(())
        });
        let (root, mut record) = {
            let mut state = self.dispatcher.lock().map_err(|_| "引擎已关闭。")?;
            let result = closed.and_then(|()| state.stage_removal(&self.feed, id, command));
            state.revision += 1;
            self.changed.notify_all();
            if result.is_err() {
                if let Some(Project::Owned(owner)) =
                    state.projects.iter_mut().find(|p| p.id() == id)
                {
                    owner.finish_exclusive_operation();
                }
            }
            let Some(record) = result? else {
                return Ok(json!({}));
            };
            state.deleting.insert(id.into());
            state.pending.insert(id.into(), record.clone());
            (state.root.clone(), record)
        };
        // Directory cleanup may be slow. Keep other clients and projects responsive.
        let result = finalize(&root, &self.feed, &mut record);
        let mut state = self.dispatcher.lock().map_err(|_| "引擎已关闭。")?;
        state.deleting.remove(id);
        state.unavailable.retain(|p| p["id"] != id);
        if let Err(error) = &result {
            state.unavailable.push(unavailable(&record.project, error));
            state.pending.insert(id.into(), record);
        } else {
            state.pending.remove(id);
        }
        state.revision += 1;
        self.changed.notify_all();
        result.map(|_| json!({}))
    }
}
