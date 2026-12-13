use super::protocol::{canonical_origin, is_workflow_key, saved_paths, trusted_guest, UNTRUSTED};
#[path = "preview.rs"]
mod preview;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
pub const CLOSED: &str = "Comfy 工作台连接已失效。";
pub const BUSY: &str = "Comfy 工作流仍在处理，请稍后重试。";
pub type Native = Arc<dyn Fn(Value, Duration) -> Result<Value, String> + Send + Sync>;
pub trait Surface: Send + Sync {
    fn open(&self, page: Arc<Page>) -> Result<(), String>;
    fn navigate(&self, page: &Page, path: &str) -> Result<(), String>;
    fn deliver(&self, page: &Page, packet: &Value) -> Result<(), String>;
    fn present(&self, page: &Page, bounds: Option<Value>) -> Result<(), String>;
    fn close(&self, page: &Page) -> Result<(), String>;
    fn size(&self) -> Result<(f64, f64), String>;
}
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn id() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(format!("{:032x}", u128::from_ne_bytes(bytes)))
}
pub fn bounded(value: &Value) -> Result<(), String> {
    if serde_json::to_vec(value).map_err(|e| e.to_string())?.len() > 8 * 1024 * 1024 {
        Err("Comfy 消息大小超过 8 MiB。".into())
    } else {
        Ok(())
    }
}
fn text(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 1000 && !s.contains('\0'))
        .ok_or_else(|| "Comfy 标识格式不正确。".into())
}
pub struct Page {
    pub project: String,
    pub instance: String,
    pub label: String,
    pub nonce: String,
    pub origin: String,
    pub root: PathBuf,
    pub browser: PathBuf,
    pub generation_id: String,
    workspace: Value,
    state: Mutex<PageState>,
    changed: Condvar,
    operation: Mutex<()>,
    preview: preview::Scope,
}
#[derive(Default)]
struct PageState {
    epoch: String,
    connected: bool,
    ready: bool,
    preflight: bool,
    storage: Option<Value>,
    storage_ready: bool,
    error: Option<String>,
    pending: HashMap<String, mpsc::Sender<Result<Value, String>>>,
    queue: Option<(String, i64)>,
    layout: u64,
    closed: bool,
}
impl Page {
    pub fn config(&self) -> Value {
        let state = self.state.lock().unwrap();
        json!({"nonce":self.nonce,"generation":state.epoch,"projectId":self.project,"instanceId":self.instance,"origin":self.origin,"generationId":self.generation_id})
    }
    pub fn navigation(&self) {
        if let Ok(state) = self.state.lock() {
            if state.connected {
                drop(state);
                self.fail("Comfy 页面已重新导航，请重新打开画布。");
            }
        }
    }
    pub fn navigation_failed(&self, url: &url::Url) {
        // CEF cancels its temporary data: document when it starts the real
        // navigation. The storage page may also finish after its handoff.
        if url.origin().ascii_serialization() != self.origin {
            return;
        }
        if url.path() == "/system_stats" && self.state.lock().is_ok_and(|s| s.storage_ready) {
            return;
        }
        self.fail("Comfy 页面加载失败，请重新打开画布。")
    }
    pub fn fail(&self, error: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.error = Some(error.into());
            state.ready = false;
            for (_, pending) in state.pending.drain() {
                let _ = pending.send(Err(error.into()));
            }
            self.changed.notify_all();
        }
        self.preview.release();
    }
    fn preview_alive(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|state| state.connected && !state.closed && state.error.is_none())
    }
    pub fn input_blocked(&self) -> bool {
        self.state.lock().map_or(true, |s| {
            s.closed || s.error.is_some() || !s.pending.is_empty()
        })
    }
    fn wait(&self, storage: bool, deadline: i64) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| CLOSED)?;
        loop {
            if let Some(error) = &state.error {
                return Err(error.clone());
            }
            if state.closed {
                return Err(CLOSED.into());
            }
            if if storage {
                state.storage_ready
            } else {
                state.ready
            } {
                return Ok(());
            }
            if deadline <= now() {
                return Err("Comfy 原生画布握手超时。".into());
            }
            state = self
                .changed
                .wait_timeout(
                    state,
                    Duration::from_millis((deadline - now()).max(1) as u64),
                )
                .map_err(|_| CLOSED)?
                .0;
        }
    }
}
#[derive(Default)]
struct State {
    generation: String,
    pages: HashMap<String, Arc<Page>>,
    projects: HashMap<String, PathBuf>,
    selected: Option<String>,
    version: (u64, u64),
    quiescing: bool,
}
pub struct Coordinator {
    native: Native,
    surface: Arc<dyn Surface>,
    state: Mutex<State>,
    connected: Condvar,
    presentation: Mutex<()>,
    running: AtomicBool,
    stopped: AtomicBool,
    codec: preview::CodecCell,
}
impl Coordinator {
    /// Wait for the already-running native subscription loop. Never issues a
    /// second comfyConnect or replays a graph/maintenance operation.
    pub fn wait_connected(&self, timeout: Duration) -> Result<(), String> {
        let state = self.state.lock().map_err(|_| CLOSED)?;
        let (state, _) = self
            .connected
            .wait_timeout_while(state, timeout, |state| {
                state.generation.is_empty() && !self.stopped.load(Ordering::Acquire)
            })
            .map_err(|_| CLOSED)?;
        if self.stopped.load(Ordering::Acquire) {
            return Err(CLOSED.into());
        }
        if state.generation.is_empty() {
            return Err("Comfy 原生桥握手超时。".into());
        }
        Ok(())
    }
    pub fn new(native: Native, surface: Arc<dyn Surface>) -> Arc<Self> {
        Arc::new(Self {
            native,
            surface,
            state: Mutex::new(State::default()),
            connected: Condvar::new(),
            presentation: Mutex::new(()),
            running: false.into(),
            stopped: false.into(),
            codec: Arc::new(Mutex::new(None)),
        })
    }
    fn native(&self, mut request: Value, timeout: Duration) -> Result<Value, String> {
        request["id"] = json!(id()?);
        (self.native)(request, timeout)
    }
    pub fn start(self: &Arc<Self>) -> Result<(), String> {
        if self.running.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let weak = Arc::downgrade(self);
        std::thread::Builder::new()
            .name("mixcat-comfy-loop".into())
            .spawn(move || loop {
                let Some(this) = weak.upgrade() else { return };
                if this.stopped.load(Ordering::Acquire) {
                    return;
                }
                let result = this.native(json!({"comfyConnect":true}), Duration::from_secs(8));
                match result.and_then(|v| text(&v["generation"]).map(String::from)) {
                    Ok(epoch) => {
                        this.state.lock().unwrap().generation = epoch.clone();
                        this.connected.notify_all();
                        drop(this);
                        loop {
                            let Some(this) = weak.upgrade() else { return };
                            if this.stopped.load(Ordering::Acquire) {
                                return;
                            }
                            match this
                                .native(json!({"subscribeComfy":epoch}), Duration::from_secs(20))
                            {
                                Ok(message) if !message.is_null() => {
                                    let worker = this.clone();
                                    std::thread::spawn(move || {
                                        worker.dispatch(message);
                                    });
                                }
                                Ok(_) => {}
                                Err(_) => {
                                    {
                                        let mut state = this.state.lock().unwrap();
                                        if state.generation == epoch {
                                            state.generation.clear();
                                        }
                                    }
                                    this.connected.notify_all();
                                    let pages = this.pages();
                                    for page in pages {
                                        if let Ok(mut state) = page.state.lock() {
                                            for (_, pending) in state.pending.drain() {
                                                let _ = pending.send(Err(CLOSED.into()));
                                            }
                                            state.queue = None;
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                    }
                    Err(_) => {
                        drop(this);
                        std::thread::sleep(Duration::from_millis(500));
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    fn pages(&self) -> Vec<Arc<Page>> {
        self.state
            .lock()
            .map(|s| s.pages.values().cloned().collect())
            .unwrap_or_default()
    }
    pub fn observe(&self, scope: &crate::workbench::ProjectScope) -> Result<(), String> {
        {
            let mut state = self.state.lock().map_err(|_| CLOSED)?;
            if scope.version < state.version {
                return Ok(());
            }
            state.projects = scope
                .projects
                .iter()
                .map(|(id, project)| (id.clone(), project.root.clone()))
                .collect();
            state.selected = scope.selected.clone();
            state.version = scope.version;
        }
        let _guard = self.presentation.lock().map_err(|_| CLOSED)?;
        let selected = self.state.lock().map_err(|_| CLOSED)?.selected.clone();
        for page in self.pages() {
            if selected.as_deref() != Some(&page.project) {
                self.surface.present(&page, None)?;
            }
        }
        Ok(())
    }
    pub fn hide_all(&self) -> Result<(), String> {
        let _guard = self.presentation.lock().map_err(|_| CLOSED)?;
        for page in self.pages() {
            self.surface.present(&page, None)?;
        }
        Ok(())
    }
    fn page(&self, project: &str) -> Result<Arc<Page>, String> {
        self.state
            .lock()
            .map_err(|_| CLOSED)?
            .pages
            .get(project)
            .cloned()
            .ok_or_else(|| CLOSED.into())
    }
    fn call(
        &self,
        page: &Page,
        mut packet: Value,
        call_id: &str,
        deadline: i64,
    ) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel();
        {
            let mut state = page.state.lock().map_err(|_| CLOSED)?;
            if state.closed || state.error.is_some() {
                return Err(state.error.clone().unwrap_or(CLOSED.into()));
            }
            if state.pending.contains_key(call_id) {
                return Err(BUSY.into());
            }
            state.pending.insert(call_id.into(), tx);
        }
        if packet["kind"] == "control" || packet["kind"] == "rebind" {
            packet["callId"] = json!(call_id);
        }
        let outcome = self.surface.deliver(page, &packet).and_then(|_| {
            rx.recv_timeout(Duration::from_millis((deadline - now()).max(1) as u64))
                .map_err(|_| "Comfy 页面操作超时，已受理操作需核对持久记录。".to_owned())?
        });
        page.state
            .lock()
            .map_err(|_| CLOSED)?
            .pending
            .remove(call_id);
        outcome
    }
    fn control(&self, page: &Page, mut packet: Value, deadline: i64) -> Result<Value, String> {
        packet["kind"] = json!("control");
        packet["expiresAt"] = json!(deadline);
        self.call(page, packet, &id()?, deadline)
    }
    fn open(&self, message: &Value) -> Result<Value, String> {
        let request = &message["request"];
        let project = text(&message["projectId"])?;
        let instance = text(&message["instanceId"])?;
        let epoch = text(&message["generation"])?;
        let deadline = message["expiresAt"].as_i64().ok_or(CLOSED)?;
        let origin = canonical_origin(text(&request["origin"])?)?;
        let root = PathBuf::from(text(&request["root"])?);
        let browser = PathBuf::from(text(&request["browser"])?);
        let generation_id = text(&request["generationId"])?;
        {
            let state = self.state.lock().map_err(|_| CLOSED)?;
            if state.quiescing
                || state.generation != epoch
                || state.projects.get(project) != Some(&root)
            {
                return Err(CLOSED.into());
            }
        }
        if !root.is_absolute()
            || !browser.is_absolute()
            || !browser.starts_with(&root)
            || browser
                .components()
                .any(|p| p == std::path::Component::ParentDir)
        {
            return Err("Comfy 浏览器目录必须位于项目内。".into());
        }
        if let Ok(existing) = self.page(project) {
            let _guard = existing.operation.try_lock().map_err(|_| BUSY)?;
            let same = existing.instance == instance
                && existing.origin == origin
                && existing.browser == browser
                && existing.generation_id == generation_id;
            let (ready, old_epoch) = existing
                .state
                .lock()
                .map(|s| (s.ready && s.error.is_none(), s.epoch.clone()))
                .map_err(|_| CLOSED)?;
            if same && ready {
                if old_epoch != epoch {
                    existing.state.lock().unwrap().epoch = epoch.into();
                    self.call(
                        &existing,
                        json!({"kind":"rebind","generation":epoch}),
                        &id()?,
                        deadline,
                    )?;
                }
                return Ok(json!({"ready":true,"instanceId":instance}));
            }
            if ready {
                self.control(
                    &existing,
                    json!({"op":"capture","closing":true,"hold":true}),
                    deadline,
                )?;
            }
            self.surface.close(&existing)?;
            existing.state.lock().unwrap().closed = true;
            existing.preview.release();
            self.state.lock().unwrap().pages.remove(project);
        }
        let label = format!("comfy-{}", id()?);
        let page = Arc::new(Page {
            project: project.into(),
            instance: instance.into(),
            label: label.clone(),
            nonce: id()?,
            origin,
            root,
            browser,
            generation_id: generation_id.into(),
            workspace: request["workspace"].clone(),
            state: Mutex::new(PageState {
                epoch: epoch.into(),
                preflight: true,
                ..Default::default()
            }),
            changed: Condvar::new(),
            operation: Mutex::new(()),
            preview: preview::Scope::new(self.codec.clone(), &label),
        });
        self.state
            .lock()
            .map_err(|_| CLOSED)?
            .pages
            .insert(project.into(), page.clone());
        let result: Result<Value, String> = (|| {
            self.surface.open(page.clone())?;
            page.wait(true, deadline)?;
            {
                let mut state = page.state.lock().map_err(|_| CLOSED)?;
                state.preflight = false;
            }
            self.surface.navigate(&page, "/")?;
            page.wait(false, deadline)?;
            let backup = page
                .state
                .lock()
                .map_err(|_| CLOSED)?
                .storage
                .clone()
                .unwrap_or(Value::Null);
            let saved = request
                .get("savedTabs")
                .filter(|v| v.is_object())
                .cloned()
                .or_else(|| saved_paths(&backup));
            self.control(
                &page,
                json!({"op":"finish_open","workspace":request["workspace"],"savedTabs":saved}),
                deadline,
            )?;
            Ok(json!({"ready":true,"instanceId":instance,"legacyBackup":backup}))
        })();
        if let Err(error) = &result {
            page.fail(error);
            let _ = self.surface.present(&page, None);
            // A page that never connected has no editable graph to capture.
            // In particular it cannot respond to a shutdown request.
            let unopened = {
                let mut state = page.state.lock().map_err(|_| CLOSED)?;
                if !state.connected {
                    state.closed = true;
                }
                !state.connected
            };
            if unopened && self.surface.close(&page).is_ok() {
                let mut state = self.state.lock().map_err(|_| CLOSED)?;
                if state
                    .pages
                    .get(project)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &page))
                {
                    state.pages.remove(project);
                }
            }
        }
        result
    }
    fn handle(&self, message: &Value) -> Result<Value, String> {
        bounded(message)?;
        let epoch = text(&message["generation"])?;
        text(&message["id"])?;
        let project = text(&message["projectId"])?;
        let instance = text(&message["instanceId"])?;
        let deadline = message["expiresAt"]
            .as_i64()
            .filter(|deadline| *deadline > now())
            .ok_or("Comfy 请求已过期。")?;
        {
            let state = self.state.lock().map_err(|_| CLOSED)?;
            if state.generation != epoch || state.quiescing {
                return Err(CLOSED.into());
            }
        }
        if message["request"]["type"] == "open_project" {
            return self.open(message);
        }
        let page = self.page(project)?;
        {
            let state = page.state.lock().map_err(|_| CLOSED)?;
            if state.epoch != epoch
                || page.instance != instance
                || state.closed
                || !state.ready
                || state.error.is_some()
            {
                return Err(CLOSED.into());
            }
        }
        let request = &message["request"];
        if request["type"] == "layout" {
            let _guard = self.presentation.lock().map_err(|_| CLOSED)?;
            let generation = request["generation"]
                .as_u64()
                .filter(|v| *v > 0 && *v <= 9_007_199_254_740_991)
                .ok_or("Comfy 布局版本不正确。")?;
            {
                let mut state = page.state.lock().map_err(|_| CLOSED)?;
                if generation < state.layout {
                    return Ok(Value::Null);
                }
                state.layout = generation;
            }
            let selected =
                self.state.lock().map_err(|_| CLOSED)?.selected.as_deref() == Some(project);
            let bounds = if selected && !request["bounds"].is_null() {
                let size = self.surface.size()?;
                let number = |name: &str| {
                    request["bounds"][name]
                        .as_f64()
                        .filter(|n| n.is_finite())
                        .ok_or("Comfy 布局格式不正确。")
                };
                let x = number("x")?.round().clamp(0., size.0);
                let y = number("y")?.round().clamp(0., size.1);
                let width = number("width")?.round().clamp(0., (size.0 - x).max(0.));
                let height = number("height")?.round().clamp(0., (size.1 - y).max(0.));
                if width < 1. || height < 1. {
                    None
                } else {
                    Some(
                        json!({"x":x as i64,"y":y as i64,"width":width as i64,"height":height as i64}),
                    )
                }
            } else {
                None
            };
            self.surface.present(&page, bounds)?;
            return Ok(Value::Null);
        }
        if !matches!(
            request["type"].as_str(),
            Some(
                "read_graph"
                    | "apply_graph"
                    | "native_queue"
                    | "snapshot_workspace"
                    | "close_project"
                    | "restore_context"
                    | "restore_workspace"
                    | "flush_graph"
            )
        ) {
            return Err("Comfy 图操作不受支持。".into());
        }
        let _guard = page.operation.try_lock().map_err(|_| BUSY)?;
        if request["type"] == "native_queue" {
            let session = text(&request["sessionId"])?;
            let expires = request["expiresAt"]
                .as_i64()
                .filter(|v| *v > now())
                .ok_or(CLOSED)?;
            page.state.lock().map_err(|_| CLOSED)?.queue =
                Some((session.into(), expires.min(deadline)));
        }
        let result = self.call(
            &page,
            json!({"kind":"request","message":message}),
            text(&message["id"])?,
            deadline,
        );
        if request["type"] == "native_queue" {
            page.state.lock().map_err(|_| CLOSED)?.queue = None;
        }
        result
    }
    fn dispatch(&self, message: Value) {
        let result = self.handle(&message);
        let mut reply = json!({"type":"comfy_reply","id":message["id"],"projectId":message["projectId"],"generation":message["generation"]});
        match result {
            Ok(value) => reply["result"] = value,
            Err(error) => reply["error"] = json!(error),
        }
        let accepted = self.native(json!({"comfyReply":reply}), Duration::from_secs(8));
        if message["request"]["type"] == "close_project" {
            if let Ok(page) = self.page(message["projectId"].as_str().unwrap_or_default()) {
                if reply.get("result").is_some() && accepted == Ok(json!(true)) {
                    if self.surface.close(&page).is_ok() {
                        page.state.lock().unwrap().closed = true;
                        page.preview.release();
                        self.state.lock().unwrap().pages.remove(&page.project);
                    }
                } else {
                    let _ = self
                        .surface
                        .deliver(&page, &json!({"kind":"freeze","blocked":false}));
                }
            }
        }
    }
    pub fn guest(&self, label: &str, url: &str, payload: Value) -> Result<Value, String> {
        bounded(&payload)?;
        let page = self
            .pages()
            .into_iter()
            .find(|p| p.label == label)
            .ok_or(UNTRUSTED)?;
        trusted_guest(
            label,
            url,
            &page.label,
            &page.origin,
            text(&payload["nonce"])?,
            &page.nonce,
        )?;
        let parsed = url::Url::parse(url).map_err(|_| UNTRUSTED)?;
        let op = text(&payload["op"])?;
        let epoch = page.state.lock().map_err(|_| CLOSED)?.epoch.clone();
        if self.state.lock().map_err(|_| CLOSED)?.generation != epoch {
            return Err(CLOSED.into());
        }
        if op == "page_error" {
            if !matches!(parsed.path(), "/" | "/system_stats") {
                return Err(UNTRUSTED.into());
            }
            page.fail(text(&payload["message"])?);
            return Ok(json!(true));
        }
        if matches!(op, "storage" | "storage_ready") {
            if parsed.path() != "/system_stats" {
                return Err(UNTRUSTED.into());
            }
            let state = page.state.lock().map_err(|_| CLOSED)?;
            if !state.preflight || state.closed || state.error.is_some() {
                return Err(CLOSED.into());
            }
            drop(state);
            if op == "storage_ready" {
                let mut state = page.state.lock().map_err(|_| CLOSED)?;
                if state.storage.is_none() || state.storage_ready {
                    return Err(CLOSED.into());
                }
                state.storage_ready = true;
                page.changed.notify_all();
                return Ok(json!(true));
            }
            let acquired = &payload["acquired"];
            for name in ["local", "session"] {
                let fields = acquired[name]
                    .as_object()
                    .ok_or("Comfy 工作区缓存格式不正确。")?;
                if fields
                    .iter()
                    .any(|(key, value)| !is_workflow_key(key) || !value.is_string())
                {
                    return Err("Comfy 工作区缓存格式不正确。".into());
                }
            }
            if !payload["imported"].is_null() {
                text(&payload["imported"])?;
            }
            if page.state.lock().map_err(|_| CLOSED)?.storage.is_some() {
                return Err(CLOSED.into());
            }
            let ack=self.native(json!({"comfyGuest":{"type":"storage","generation":epoch,"projectId":page.project,"instanceId":page.instance,"generationId":page.generation_id,"acquired":acquired}}),Duration::from_secs(12))?;
            if ack["ok"] != true {
                return Err("未能保留 Comfy 旧工作流缓存。".into());
            }
            page.state.lock().map_err(|_| CLOSED)?.storage = Some(acquired.clone());
            return Ok(if page.workspace.is_object() {
                json!({"local":page.workspace["local"],"session":page.workspace["session"],"generationId":page.generation_id})
            } else {
                Value::Null
            });
        }
        if parsed.path() != "/" {
            return Err(UNTRUSTED.into());
        }
        match op {
            "preview" => {
                let state = page.state.lock().map_err(|_| CLOSED)?;
                if state.preflight || !state.connected || state.closed || state.error.is_some() {
                    return Err(CLOSED.into());
                }
                drop(state);
                let source = payload["url"].as_str().ok_or(UNTRUSTED)?;
                let weak = Arc::downgrade(&page);
                page.preview.prepare(
                    &preview::Context {
                        root: page.root.clone(),
                        project: page.project.clone(),
                        instance: page.instance.clone(),
                        generation: page.generation_id.clone(),
                        browser: page.browser.clone(),
                        origin: page.origin.clone(),
                    },
                    source,
                    Arc::new(move || weak.upgrade().is_some_and(|page| page.preview_alive())),
                )
            }
            "connect" => {
                let mut state = page.state.lock().map_err(|_| CLOSED)?;
                if state.preflight
                    || state.closed
                    || state.error.is_some()
                    || !state.storage_ready
                    || state.connected
                    || payload["instanceId"] != page.instance
                {
                    return Err("Comfy 实例握手不正确。".into());
                }
                state.connected = true;
                Ok(
                    json!({"projectId":page.project,"instanceId":page.instance,"initializeGraph":true}),
                )
            }
            "ready" => {
                let mut state = page.state.lock().map_err(|_| CLOSED)?;
                if !state.connected || state.closed || state.error.is_some() {
                    return Err(CLOSED.into());
                }
                state.ready = true;
                page.changed.notify_all();
                Ok(json!(true))
            }
            "reply" | "page_reply" => {
                let message = if op == "reply" {
                    &payload["message"]
                } else {
                    &payload
                };
                if op == "reply"
                    && (message["type"] != "comfy_reply"
                        || message["generation"] != epoch
                        || message["projectId"] != page.project)
                {
                    return Err(CLOSED.into());
                }
                let key = if op == "reply" { "id" } else { "callId" };
                let call_id = text(&message[key])?;
                let result = match (message.get("result"), message.get("error")) {
                    (Some(result), None) => Ok(result.clone()),
                    (None, Some(error)) => Err(text(error)?.to_owned()),
                    _ => return Err("Comfy 回复格式不正确。".into()),
                };
                let sender = page
                    .state
                    .lock()
                    .map_err(|_| CLOSED)?
                    .pending
                    .remove(call_id)
                    .ok_or(CLOSED)?;
                sender.send(result).map_err(|_| CLOSED)?;
                Ok(json!(true))
            }
            "queue" | "admit" => {
                let state = page.state.lock().map_err(|_| CLOSED)?;
                if !state.connected || !state.ready || state.closed || state.error.is_some() {
                    return Err(CLOSED.into());
                }
                let mut command = json!({"type":op,"generation":epoch,"projectId":page.project,"instanceId":page.instance});
                if op == "queue" {
                    if !state.pending.is_empty() || self.state.lock().map_err(|_| CLOSED)?.quiescing
                    {
                        return Err(BUSY.into());
                    }
                    if payload["request"]["type"] != "queue_graph"
                        || payload["request"]["expected"]["projectId"] != page.project
                        || payload["request"]["expected"]["instanceId"] != page.instance
                    {
                        return Err(UNTRUSTED.into());
                    }
                    command["request"] = payload["request"].clone();
                    command["queue"] = payload["queue"].clone();
                } else {
                    let session = text(&payload["sessionId"])?;
                    if !state
                        .queue
                        .as_ref()
                        .is_some_and(|(id, deadline)| id == session && *deadline > now())
                        || payload["source"]["projectId"] != page.project
                        || payload["source"]["instanceId"] != page.instance
                    {
                        return Err(UNTRUSTED.into());
                    }
                    command["sessionId"] = json!(session);
                    command["source"] = payload["source"].clone();
                    command["payload"] = payload["payload"].clone();
                }
                drop(state);
                self.native(json!({"comfyGuest":command}), Duration::from_secs(40))
            }
            _ => Err(UNTRUSTED.into()),
        }
    }
    pub fn prepare_shutdown(&self) -> Result<(), String> {
        let (epoch, pages) = {
            let mut state = self.state.lock().map_err(|_| CLOSED)?;
            if state.quiescing {
                return if state.pages.is_empty() {
                    Ok(())
                } else {
                    Err(BUSY.into())
                };
            }
            state.quiescing = true;
            (
                state.generation.clone(),
                state.pages.values().cloned().collect::<Vec<_>>(),
            )
        };
        let result = (|| {
            let mut projects = Vec::new();
            for page in &pages {
                let _guard = page.operation.try_lock().map_err(|_| BUSY)?;
                let value = self.control(
                    page,
                    json!({"op":"capture","closing":true,"hold":true}),
                    now() + 30000,
                )?;
                projects.push(json!({"projectId":page.project,"instanceId":page.instance,"snapshot":value["snapshot"],"savedTabs":value["savedTabs"]}));
            }
            if !projects.is_empty() {
                let ack = self.native(
                    json!({"comfyDetach":{"generation":epoch,"projects":projects}}),
                    Duration::from_secs(12),
                )?;
                if !ack.is_null() {
                    return Err("Comfy 工作区保存未确认。".into());
                }
            }
            for page in &pages {
                self.surface.close(page)?;
                page.state.lock().map_err(|_| CLOSED)?.closed = true;
                page.preview.release();
            }
            self.state.lock().map_err(|_| CLOSED)?.pages.clear();
            preview::shutdown(&self.codec);
            Ok(())
        })();
        if result.is_err() {
            self.state.lock().map_err(|_| CLOSED)?.quiescing = false;
            for page in pages {
                let _ = self
                    .surface
                    .deliver(&page, &json!({"kind":"freeze","blocked":false}));
            }
        }
        result
    }
    pub fn disconnect(&self) -> Result<(), String> {
        self.stopped.store(true, Ordering::Release);
        self.connected.notify_all();
        for page in self.pages() {
            page.preview.release();
        }
        preview::shutdown(&self.codec);
        let generation = self.state.lock().map_err(|_| CLOSED)?.generation.clone();
        if !generation.is_empty() {
            let value = self.native(
                json!({"comfyDisconnect":generation}),
                Duration::from_secs(8),
            )?;
            if !value.is_null() {
                return Err(CLOSED.into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cli_waits_for_the_existing_handshake_without_connecting_or_replacing_it() {
        let (host, _, _, calls) = fixture();
        host.wait_connected(Duration::from_millis(20)).unwrap();
        assert!(calls.lock().unwrap().is_empty());
    }
    #[test]
    fn cli_handshake_wait_times_out_wakes_after_connection_and_stops_after_disconnect() {
        let (host, _, _, calls) = fixture();
        host.state.lock().unwrap().generation.clear();
        assert!(host.wait_connected(Duration::from_millis(5)).is_err());
        let waiting = host.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(waiting.wait_connected(Duration::from_secs(1)));
        });
        host.state.lock().unwrap().generation = "ready".into();
        host.connected.notify_all();
        rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
        host.stopped.store(true, Ordering::Release);
        host.connected.notify_all();
        assert!(host.wait_connected(Duration::from_secs(1)).is_err());
        assert!(calls.lock().unwrap().is_empty());
    }
    #[derive(Default)]
    struct TestSurface {
        events: Mutex<Vec<Value>>,
    }
    impl Surface for TestSurface {
        fn open(&self, _: Arc<Page>) -> Result<(), String> {
            Ok(())
        }
        fn navigate(&self, _: &Page, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn deliver(&self, _: &Page, packet: &Value) -> Result<(), String> {
            self.events.lock().unwrap().push(packet.clone());
            Ok(())
        }
        fn present(&self, page: &Page, bounds: Option<Value>) -> Result<(), String> {
            self.events
                .lock()
                .unwrap()
                .push(json!({"label":page.label,"bounds":bounds}));
            Ok(())
        }
        fn close(&self, _: &Page) -> Result<(), String> {
            Ok(())
        }
        fn size(&self) -> Result<(f64, f64), String> {
            Ok((1000., 800.))
        }
    }
    fn fixture() -> (
        Arc<Coordinator>,
        Arc<Page>,
        Arc<TestSurface>,
        Arc<Mutex<Vec<Value>>>,
    ) {
        let surface = Arc::new(TestSurface::default());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let host = Coordinator::new(
            Arc::new(move |value, _| {
                log.lock().unwrap().push(value.clone());
                if value.get("comfyGuest").is_some() {
                    Ok(json!({"ok":true}))
                } else {
                    Ok(Value::Null)
                }
            }),
            surface.clone(),
        );
        let page = Arc::new(Page {
            project: "p".into(),
            instance: "i".into(),
            label: "comfy-owned".into(),
            nonce: "nonce".into(),
            origin: "http://127.0.0.1:8188".into(),
            root: PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            browser: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("profile"),
            generation_id: "generation-data".into(),
            workspace: Value::Null,
            state: Mutex::new(PageState {
                epoch: "epoch".into(),
                preflight: true,
                ..Default::default()
            }),
            changed: Condvar::new(),
            operation: Mutex::new(()),
            preview: preview::Scope::new(host.codec.clone(), "comfy-owned"),
        });
        {
            let mut state = host.state.lock().unwrap();
            state.generation = "epoch".into();
            state.pages.insert("p".into(), page.clone());
            state.projects.insert("p".into(), page.root.clone());
            state.selected = Some("p".into());
        }
        (host, page, surface, calls)
    }
    #[test]
    fn legacy_storage_requires_native_archive_ack_before_frontend_navigation() {
        let (host, page, _, calls) = fixture();
        let storage = json!({"op":"storage","nonce":"nonce","imported":null,"acquired":{"local":{"Comfy.Workflow.Draft:a":"malformed raw draft"},"session":{}}});
        assert_eq!(
            host.guest(
                &page.label,
                &format!("{}/system_stats", page.origin),
                storage
            )
            .unwrap(),
            Value::Null
        );
        assert_eq!(calls.lock().unwrap()[0]["comfyGuest"]["type"], "storage");
        assert!(!page.state.lock().unwrap().storage_ready);
        host.guest(
            &page.label,
            &format!("{}/system_stats", page.origin),
            json!({"op":"storage_ready","nonce":"nonce"}),
        )
        .unwrap();
        assert!(page.state.lock().unwrap().storage_ready);
    }
    #[test]
    fn bootstrap_navigation_errors_are_scoped_to_the_active_comfy_document() {
        let (_, page, _, _) = fixture();
        page.navigation_failed(&url::Url::parse("data:text/html,initial-load").unwrap());
        assert!(!page.input_blocked());
        let stats = url::Url::parse(&format!("{}/system_stats", page.origin)).unwrap();
        page.navigation_failed(&stats);
        assert!(page
            .wait(true, now() + 20)
            .unwrap_err()
            .contains("加载失败"));

        let (_, page, _, _) = fixture();
        {
            let mut state = page.state.lock().unwrap();
            state.preflight = false;
            state.storage_ready = true;
        }
        page.navigation_failed(&stats);
        assert!(!page.input_blocked());
        page.navigation_failed(&url::Url::parse(&page.origin).unwrap());
        assert!(page
            .wait(false, now() + 20)
            .unwrap_err()
            .contains("加载失败"));
    }
    #[test]
    fn preflight_failure_reports_its_reason_before_the_frontend_handshake_timeout() {
        let (host, page, _, _) = fixture();
        host.guest(
            &page.label,
            &format!("{}/system_stats", page.origin),
            json!({"op":"page_error","nonce":page.nonce,"message":"无法保留旧工作流缓存。"}),
        )
        .unwrap();
        assert_eq!(
            page.wait(true, now() + 100).unwrap_err(),
            "无法保留旧工作流缓存。"
        );
    }
    #[test]
    fn guest_replies_are_one_shot_and_bound_to_the_owned_page_and_epoch() {
        let (host, page, _, _) = fixture();
        page.state.lock().unwrap().preflight = false;
        let (tx, rx) = mpsc::channel();
        page.state.lock().unwrap().pending.insert("read".into(), tx);
        let payload = json!({"op":"reply","nonce":"nonce","message":{"type":"comfy_reply","id":"read","generation":"epoch","projectId":"p","result":{"ok":true}}});
        assert!(host.guest("main", &page.origin, payload.clone()).is_err());
        assert!(host
            .guest(&page.label, "http://127.0.0.1:8189/", payload.clone())
            .is_err());
        assert!(host.guest(&page.label,&page.origin,json!({"op":"reply","nonce":"nonce","message":{"type":"comfy_reply","id":"read","generation":"old","projectId":"p","result":true}})).is_err());
        host.guest(&page.label, &page.origin, payload.clone())
            .unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(30)).unwrap().unwrap(),
            json!({"ok":true})
        );
        assert!(host.guest(&page.label, &page.origin, payload).is_err());
    }
    #[test]
    fn background_project_and_stale_layout_never_reveal_a_child() {
        let (host, page, surface, _) = fixture();
        {
            let mut p = page.state.lock().unwrap();
            p.ready = true;
            p.connected = true;
            p.preflight = false;
        }
        let message = json!({"id":"layout","generation":"epoch","projectId":"p","instanceId":"i","expiresAt":now()+1000,"request":{"type":"layout","generation":2,"bounds":{"x":-10,"y":20,"width":1100,"height":900}}});
        host.handle(&message).unwrap();
        assert_eq!(
            surface.events.lock().unwrap().last().unwrap()["bounds"],
            json!({"x":0,"y":20,"width":1000,"height":780})
        );
        let mut stale = message.clone();
        stale["request"]["generation"] = json!(1);
        host.handle(&stale).unwrap();
        assert_eq!(surface.events.lock().unwrap().len(), 1);
        host.state.lock().unwrap().selected = None;
        let mut hidden = message;
        hidden["request"]["generation"] = json!(3);
        host.handle(&hidden).unwrap();
        assert!(surface.events.lock().unwrap().last().unwrap()["bounds"].is_null());
    }
    #[test]
    fn a_bound_layout_generation_can_resize_and_hide_the_same_child() {
        let (host, page, surface, _) = fixture();
        {
            let mut state = page.state.lock().unwrap();
            state.ready = true;
            state.connected = true;
        }
        let mut message = json!({"id":"resize","generation":"epoch","projectId":"p","instanceId":"i","expiresAt":now()+1000,"request":{"type":"layout","generation":2,"bounds":{"x":0,"y":0,"width":400,"height":300}}});
        host.handle(&message).unwrap();
        message["request"]["bounds"]["width"] = json!(500);
        host.handle(&message).unwrap();
        message["request"]["bounds"] = Value::Null;
        host.handle(&message).unwrap();
        let events = surface.events.lock().unwrap();
        assert_eq!(events.len(), 3);
        assert_eq!(events[1]["bounds"]["width"], 500);
        assert!(events[2]["bounds"].is_null());
    }
    #[derive(Default)]
    struct LoopSurface {
        host: Mutex<std::sync::Weak<Coordinator>>,
        events: Mutex<Vec<Value>>,
        fail_capture: AtomicBool,
        fail_open: AtomicBool,
    }
    impl LoopSurface {
        fn guest(&self, page: &Page, mut payload: Value) -> Result<Value, String> {
            payload["nonce"] = json!(page.nonce);
            self.host.lock().unwrap().upgrade().unwrap().guest(
                &page.label,
                &format!("{}/", page.origin),
                payload,
            )
        }
    }
    fn snapshot() -> Value {
        json!({"local":{"theme":"dark"},"session":{},"tabs":[{"path":"workflows/a.json","temporary":false,"modified":false,"initialState":{"nodes":[]},"workflow":{"nodes":[]}}],"active":{"path":"workflows/a.json","subgraphPath":[],"selectedNodeIds":["7"]}})
    }
    impl Surface for LoopSurface {
        fn open(&self, page: Arc<Page>) -> Result<(), String> {
            self.events.lock().unwrap().push(json!({"open":page.label}));
            let host = self.host.lock().unwrap().upgrade().unwrap();
            let storage=host.guest(&page.label,&format!("{}/system_stats",page.origin),json!({"op":"storage","nonce":page.nonce,"acquired":{"local":{"Comfy.Workflow.Draft:old":"malformed raw draft"},"session":{}},"imported":page.generation_id}))?;
            self.events
                .lock()
                .unwrap()
                .push(json!({"storageReply":storage}));
            host.guest(
                &page.label,
                &format!("{}/system_stats", page.origin),
                json!({"op":"storage_ready","nonce":page.nonce}),
            )?;
            Ok(())
        }
        fn navigate(&self, page: &Page, _: &str) -> Result<(), String> {
            if self.fail_open.load(Ordering::Relaxed) {
                page.fail("Comfy 页面加载失败，请重新打开画布。");
                return Ok(());
            }
            self.guest(page, json!({"op":"connect","instanceId":page.instance}))?;
            self.guest(page, json!({"op":"ready"}))?;
            Ok(())
        }
        fn deliver(&self, page: &Page, packet: &Value) -> Result<(), String> {
            self.events.lock().unwrap().push(packet.clone());
            if packet["kind"] == "freeze" {
                return Ok(());
            }
            if packet["kind"] == "request" {
                let message = &packet["message"];
                if message["request"]["type"] == "native_queue" {
                    self.guest(page,json!({"op":"admit","sessionId":message["request"]["sessionId"],"source":{"projectId":page.project,"instanceId":page.instance,"workflowId":"workflow","tabId":"workflows/a.json","revision":"revision"},"payload":{"client_id":"native","prompt":{},"extra_data":{"comfy_usage_source":"comfyui-frontend","extra_pnginfo":{"workflow":{"nodes":[]}}}}}))?;
                }
                self.guest(page,json!({"op":"reply","message":{"type":"comfy_reply","id":message["id"],"generation":message["generation"],"projectId":message["projectId"],"result":{"ok":true}}}))?;
            } else {
                let mut payload = json!({"op":"page_reply","callId":packet["callId"]});
                if packet["op"] == "capture" && self.fail_capture.load(Ordering::Relaxed) {
                    payload["error"] = json!("工作流尚未保存。");
                } else {
                    payload["result"] = if packet["op"] == "capture" {
                        json!({"snapshot":snapshot(),"savedTabs":{"paths":["workflows/a.json"],"activePath":"workflows/a.json"}})
                    } else {
                        json!(true)
                    }
                }
                self.guest(page, payload)?;
            }
            Ok(())
        }
        fn present(&self, _: &Page, _: Option<Value>) -> Result<(), String> {
            Ok(())
        }
        fn close(&self, page: &Page) -> Result<(), String> {
            self.events
                .lock()
                .unwrap()
                .push(json!({"close":page.label}));
            Ok(())
        }
        fn size(&self) -> Result<(f64, f64), String> {
            Ok((1000., 800.))
        }
    }
    fn lifecycle() -> (
        Arc<Coordinator>,
        Arc<LoopSurface>,
        Arc<Mutex<Vec<Value>>>,
        Value,
    ) {
        let surface = Arc::new(LoopSurface::default());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let host = Coordinator::new(
            Arc::new(move |value, _| {
                log.lock().unwrap().push(value.clone());
                if value.get("comfyGuest").is_some() {
                    Ok(json!({"ok":true}))
                } else {
                    Ok(Value::Null)
                }
            }),
            surface.clone(),
        );
        *surface.host.lock().unwrap() = Arc::downgrade(&host);
        {
            let mut state = host.state.lock().unwrap();
            state.generation = "epoch".into();
            state
                .projects
                .insert("p".into(), PathBuf::from(env!("CARGO_MANIFEST_DIR")));
            state.selected = Some("p".into());
        }
        let message = json!({"type":"comfy_request","id":"open","projectId":"p","instanceId":"i","generation":"epoch","expiresAt":now()+3000,"request":{"type":"open_project","origin":"http://127.0.0.1:8188","root":env!("CARGO_MANIFEST_DIR"),"browser":PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixture-profile"),"generationId":"data-generation","savedTabs":{"paths":["workflows/a.json"],"activePath":"workflows/a.json"}}});
        (host, surface, calls, message)
    }
    #[test]
    fn controlled_page_boot_graph_queue_rebind_and_detach_complete_without_stopping_accepted_jobs()
    {
        let (host, surface, calls, mut message) = lifecycle();
        let opened = host.handle(&message).unwrap();
        assert_eq!(opened["ready"], true);
        assert_eq!(
            opened["legacyBackup"]["local"]["Comfy.Workflow.Draft:old"],
            "malformed raw draft"
        );
        let page = host.page("p").unwrap();
        message["id"] = json!("queue");
        message["request"] =
            json!({"type":"native_queue","sessionId":"session","expiresAt":now()+1000});
        assert_eq!(host.handle(&message).unwrap(), json!({"ok":true}));
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call["comfyGuest"]["type"] == "admit"));
        assert!(host.guest(&page.label,&page.origin,json!({"op":"admit","nonce":page.nonce,"sessionId":"session","source":{"projectId":"p","instanceId":"i"}})).is_err());
        host.state.lock().unwrap().generation = "reconnected".into();
        message["generation"] = json!("reconnected");
        message["request"] = json!({"type":"open_project","origin":page.origin,"root":page.root,"browser":page.browser,"generationId":page.generation_id});
        host.handle(&message).unwrap();
        assert_eq!(
            surface
                .events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| event.get("open").is_some())
                .count(),
            1
        );
        host.prepare_shutdown().unwrap();
        host.prepare_shutdown().unwrap();
        assert!(host.pages().is_empty());
        let calls = calls.lock().unwrap();
        assert_eq!(
            calls.last().unwrap()["comfyDetach"]["projects"][0]["snapshot"],
            snapshot()
        );
        assert_eq!(
            surface.events.lock().unwrap().last().unwrap()["close"],
            page.label
        );
    }
    #[test]
    fn failed_navigation_before_connection_does_not_capture_an_unopened_workspace() {
        let (host, surface, calls, message) = lifecycle();
        surface.fail_open.store(true, Ordering::Relaxed);
        assert!(host.handle(&message).unwrap_err().contains("页面加载失败"));
        host.prepare_shutdown().unwrap();
        assert!(host.pages().is_empty());
        assert!(surface
            .events
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .get("close")
            .is_some());
        assert!(!calls
            .lock()
            .unwrap()
            .iter()
            .any(|v| v.get("comfyDetach").is_some()));
    }
    #[test]
    fn unsaved_snapshot_refuses_detach_and_unfreezes_the_same_live_page() {
        let (host, surface, calls, message) = lifecycle();
        host.handle(&message).unwrap();
        surface.fail_capture.store(true, Ordering::Relaxed);
        assert!(host.prepare_shutdown().unwrap_err().contains("尚未保存"));
        assert_eq!(host.pages().len(), 1);
        assert!(!host.state.lock().unwrap().quiescing);
        assert!(!calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call.get("comfyDetach").is_some()));
        assert_eq!(
            surface.events.lock().unwrap().last().unwrap(),
            &json!({"kind":"freeze","blocked":false})
        );
        surface.fail_capture.store(false, Ordering::Relaxed);
        host.prepare_shutdown().unwrap();
    }
    #[test]
    fn unacknowledged_close_releases_input_and_keeps_the_live_page() {
        let (host, surface, _, mut message) = lifecycle();
        host.handle(&message).unwrap();
        message["request"] = json!({"type":"close_project"});
        host.dispatch(message);
        assert_eq!(host.pages().len(), 1);
        assert_eq!(
            surface.events.lock().unwrap().last().unwrap(),
            &json!({"kind":"freeze","blocked":false})
        );
    }
    #[test]
    fn same_generation_reopen_restores_the_saved_local_and_session_preferences() {
        let (host, surface, _, mut message) = lifecycle();
        message["request"]["workspace"] = snapshot();
        host.handle(&message).unwrap();
        let events = surface.events.lock().unwrap();
        let result = events
            .iter()
            .find_map(|event| event.get("storageReply"))
            .unwrap();
        assert_eq!(
            result,
            &json!({"local":{"theme":"dark"},"session":{},"generationId":"data-generation"})
        );
    }
}
