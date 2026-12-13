use crate::{engine_connection::allow_workbench, workbench::Workbench};
use model::Port;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State, Webview};
pub(crate) mod files;
mod media;
mod media_server;
mod model;
mod native;
mod policy;
mod preview;

#[derive(Clone, Default)]
pub struct PanelHost {
    inner: Arc<Mutex<model::Model>>,
    views: Arc<native::Views>,
    permissions: Arc<native::Permissions>,
    server: Arc<Mutex<Option<media_server::Server>>>,
    operations: Arc<Mutex<()>>,
}
impl PanelHost {
    pub fn observe(
        &self,
        app: &AppHandle,
        snapshot: Arc<crate::workbench::ProjectScope>,
    ) -> Result<(), String> {
        self.observe_scope(
            snapshot,
            &native::NativePort {
                app: app.clone(),
                host: self.clone(),
            },
        )
    }
    pub fn hide(&self, app: &AppHandle) -> Result<(), String> {
        let effects = {
            let mut state = self.inner.lock().map_err(|_| "面板状态不可用。")?;
            state.hide();
            state.present()
        };
        let port = native::NativePort {
            app: app.clone(),
            host: self.clone(),
        };
        for effect in effects {
            port.effect(effect)?;
        }
        Ok(())
    }
    /// A main-workbench document reload invalidates the previous React binding.
    pub fn unbind(&self, app: &AppHandle) -> Result<(), String> {
        {
            self.inner.lock().map_err(|_| "面板状态不可用。")?.unbind();
        }
        self.hide(app)
    }
    pub fn close(&self, app: &AppHandle) -> Result<(), String> {
        let labels = {
            let mut state = self.inner.lock().map_err(|_| "面板状态不可用。")?;
            state.closed = true;
            state.unbind();
            state
                .entries
                .drain(..)
                .map(|entry| entry.label)
                .collect::<Vec<_>>()
        };
        self.server.lock().map_err(|_| "预览服务不可用。")?.take();
        self.permissions
            .lock()
            .map_err(|_| "权限状态不可用。")?
            .clear();
        let port = native::NativePort {
            app: app.clone(),
            host: self.clone(),
        };
        let mut result = Ok(());
        for label in labels {
            if let Err(error) = port.effect(model::Effect::Close(label)) {
                result = Err(error);
            }
        }
        result
    }
    fn binding(&self, project: &str, node: &str, generation: u64) -> Result<bool, String> {
        let state = self.inner.lock().map_err(|_| "面板状态不可用。")?;
        Ok(!state.closed
            && state.selected(project)
            && state.scope(project, node).is_ok()
            && state.binding.as_ref().is_some_and(|binding| {
                binding.project == project
                    && binding.node == node
                    && binding.generation == generation
            }))
    }
    fn media_url(&self, id: &str, uri: &str) -> Result<(String, String), String> {
        let mut server = self.server.lock().map_err(|_| "预览服务不可用。")?;
        let entry = {
            let mut state = self.inner.lock().map_err(|_| "面板状态不可用。")?;
            if state.closed {
                return Err("面板已关闭。".into());
            }
            let entry = state.entry_mut(id).ok_or("Not found")?;
            if entry.media_token.is_empty() {
                entry.media_token = files::id()?;
            }
            entry.clone()
        };
        if server.is_none() {
            *server = Some(media_server::Server::new(Arc::downgrade(&self.inner))?);
        }
        let server = server.as_ref().unwrap();
        Ok((server.url(&entry, uri)?, server.origin.clone()))
    }
    fn known_root(&self, project: &str, node: &str) -> Result<std::path::PathBuf, String> {
        let state = self.inner.lock().map_err(|_| "面板状态不可用。")?;
        if state.closed {
            return Err("面板已关闭。".into());
        }
        state.scope(project, node)
    }
}
fn known_root(
    workbench: &Mutex<Workbench>,
    project: &str,
    node: &str,
) -> Result<std::path::PathBuf, String> {
    workbench
        .lock()
        .map_err(|_| "工作台状态不可用。")?
        .scope
        .known_node(project, node)
        .cloned()
        .ok_or("面板必须属于已打开项目的会话节点。".into())
}
fn same_root(
    workbench: &Mutex<Workbench>,
    project: &str,
    node: &str,
    root: &std::path::Path,
) -> Result<(), String> {
    if known_root(workbench, project, node)? != root {
        return Err("项目已切换。".into());
    }
    Ok(())
}
fn current_root(
    workbench: &Mutex<Workbench>,
    project: &str,
    node: &str,
) -> Result<std::path::PathBuf, String> {
    let state = workbench.lock().map_err(|_| "工作台状态不可用。")?;
    if state.scope.selected.as_deref() != Some(project) {
        return Err("附件预览必须属于当前项目。".into());
    }
    state
        .scope
        .known_node(project, node)
        .cloned()
        .ok_or("面板必须属于已打开项目的会话节点。".into())
}
pub fn preview_protocol<R: tauri::Runtime>(
    context: tauri::UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let host = context
        .app_handle()
        .try_state::<PanelHost>()
        .map(|state| state.inner().clone());
    let label = context.webview_label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let response = host
            .map(|host| preview::response(&host, &label, request))
            .unwrap_or_else(|| preview::error(404));
        responder.respond(response);
    });
}
#[tauri::command]
pub async fn panel_command(
    webview: Webview,
    app: AppHandle,
    state: State<'_, PanelHost>,
    workbench: State<'_, Mutex<Workbench>>,
    command: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    if !command.is_object() {
        return Err("面板请求不正确。".into());
    }
    let project = command["projectId"].as_str().unwrap_or_default();
    let node = command["nodeId"].as_str().unwrap_or_default();
    let root = known_root(&workbench, project, node)?;
    if state.known_root(project, node)? != root {
        return Err("项目已切换。".into());
    }
    if app.state::<crate::verification::Verification>().enabled() {
        if let Some(action @ ("open" | "activate" | "navigate" | "close" | "layout")) =
            command["type"].as_str()
        {
            println!("workbench panel {action}");
        }
    }
    let host = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        host.request(
            &command,
            &native::NativePort {
                app,
                host: host.clone(),
            },
        )
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn choose_panel_file(
    webview: Webview,
    app: AppHandle,
    state: State<'_, PanelHost>,
    workbench: State<'_, Mutex<Workbench>>,
    project_id: String,
    node_id: String,
    generation: Value,
) -> Result<Option<String>, String> {
    allow_workbench(&webview)?;
    let root = known_root(&workbench, &project_id, &node_id)?;
    let generation = policy::generation(&generation)?;
    if !state.binding(&project_id, &node_id, generation)? {
        return Ok(None);
    }
    state.hide(&app)?;
    let window = app.get_window("main").ok_or("主工作台已关闭。")?;
    let selection = rfd::AsyncFileDialog::new()
        .set_title("打开项目文件")
        .set_directory(&root)
        .set_parent(&window)
        .pick_file()
        .await;
    if !state.binding(&project_id, &node_id, generation)?
        || known_root(&workbench, &project_id, &node_id).ok().as_ref() != Some(&root)
    {
        return Ok(None);
    }
    selection
        .map(|selection| {
            files::panel_file_path(&root, &selection.path().to_string_lossy())
                .map(|path| path.to_string_lossy().into_owned())
        })
        .transpose()
}
#[tauri::command]
pub async fn choose_attachments(
    webview: Webview,
    app: AppHandle,
    state: State<'_, PanelHost>,
    workbench: State<'_, Mutex<Workbench>>,
    project_id: String,
    node_id: String,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let root = known_root(&workbench, &project_id, &node_id)?;
    state.hide(&app)?;
    let window = app.get_window("main").ok_or("主工作台已关闭。")?;
    let selection = rfd::AsyncFileDialog::new()
        .set_title("添加节点会话附件")
        .set_directory(&root)
        .set_parent(&window)
        .pick_files()
        .await;
    let Some(selection) = selection else {
        return Ok(json!([]));
    };
    same_root(&workbench, &project_id, &node_id, &root)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut inputs = Vec::new();
        for selected in selection {
            same_root(
                &app.state::<Mutex<Workbench>>(),
                &project_id,
                &node_id,
                &root,
            )?;
            inputs.push(files::import_attachment(&root, selected.path(), &node_id)?);
        }
        Ok::<_, String>(json!(inputs))
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn preview_attachment(
    webview: Webview,
    _app: AppHandle,
    _state: State<'_, PanelHost>,
    workbench: State<'_, Mutex<Workbench>>,
    project_id: String,
    node_id: String,
    artifact_id: Value,
    thumbnail: Value,
) -> Result<Value, String> {
    allow_workbench(&webview)?;
    let root = current_root(&workbench, &project_id, &node_id)?;
    let checked = root.clone();
    let node = node_id.clone();
    let preview = tauri::async_runtime::spawn_blocking(move || {
        files::attachment_preview(&checked, &node, &artifact_id, thumbnail == true)
    })
    .await
    .map_err(|error| error.to_string())??;
    if current_root(&workbench, &project_id, &node_id)? != root {
        return Err("附件预览必须属于当前项目。".into());
    }
    Ok(preview)
}
