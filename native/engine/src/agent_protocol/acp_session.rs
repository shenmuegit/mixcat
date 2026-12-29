//! Generic ACP v1 [`AgentSession`] implementation (used by Antigravity `agy acp`
//! and extensible to any Agent Client Protocol v1 compatible agent).
use super::{
    acp_client::{AcpClient, AcpEvent, AcpOptions, AcpRequestToken},
    acp_translation::{
        build_catalog_json, build_feed_prompt_blocks, build_instructions, build_prompt_blocks,
        build_provenance_and_config, convert_input_block, find_option_current_value,
        handle_permission_request, handle_prompt_response, handle_session_update,
        update_catalog_from_options, FEED_DEVELOPER_INSTRUCTIONS,
    },
    AcpAgentProfile, AgentCapabilities, AgentError, AgentEvent, AgentId, AgentRequestToken,
    AgentSession,
};
use crate::native_session::PreparedThread;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};

const RPC_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) struct ActiveTurn {
    pub(super) turn_id: String,
    pub(super) request_id: Option<u64>,
    pub(super) cancelling: bool,
    pub(super) message_item_id: Option<String>,
    pub(super) message_text: String,
    pub(super) thought_item_id: Option<String>,
    pub(super) thought_text: String,
    pub(super) tool_calls: HashMap<String, Value>,
    pub(super) pending_permissions: Vec<(Value, AcpRequestToken)>,
}

pub(super) struct SessionTrack {
    pub(super) mcp_catalog: String,
    pub(super) system_prompt_sent: bool,
    pub(super) pending_instructions: Option<String>,
    pub(super) loading_history: bool,
    pub(super) active_turn: Option<ActiveTurn>,
    pub(super) current_model: Option<String>,
    pub(super) current_effort: Option<String>,
}

#[derive(Clone, Default)]
pub(super) struct CatalogCache {
    pub(super) models: Vec<Value>,
    pub(super) model_config_id: Option<String>,
    pub(super) thought_config_id: Option<String>,
    pub(super) thought_options: Vec<Value>,
    pub(super) default_thought: Option<String>,
}

pub(super) struct AcpState {
    pub(super) sessions: HashMap<String, SessionTrack>,
    pub(super) catalog: CatalogCache,
    pub(super) next_turn_seq: u64,
    pub(super) authenticated: bool,
}

pub(super) struct EventSink(Mutex<Box<dyn Fn(AgentEvent) + Send>>);

impl EventSink {
    pub(super) fn new(on_event: impl Fn(AgentEvent) + Send + 'static) -> Self {
        Self(Mutex::new(Box::new(on_event)))
    }

    pub(super) fn emit(&self, event: AgentEvent) {
        (self.0.lock().unwrap())(event);
    }
}

pub struct AcpAgentSession {
    profile: AcpAgentProfile,
    client: Arc<AcpClient>,
    project: PathBuf,
    state: Arc<Mutex<AcpState>>,
    on_event: Arc<EventSink>,
    stopping: Arc<AtomicBool>,
    events: Mutex<Option<thread::JoinHandle<()>>>,
}

impl AcpAgentSession {
    pub fn connect_at(
        profile: AcpAgentProfile,
        executable: PathBuf,
        project: &Path,
        home: PathBuf,
        on_event: impl Fn(AgentEvent) + Send + 'static,
    ) -> Result<Self, String> {
        crate::paths::check_root(project)?;
        let project_identity = project.canonicalize().map_err(|_| "项目目录不可用。")?;
        let client = Arc::new(AcpClient::new(AcpOptions {
            executable,
            args: profile.args.clone(),
            cwd: project.to_owned(),
            home,
            display_name: profile.display_name.into(),
        }));
        client.connect().map_err(|error| {
            format!(
                "{} 连接失败，请确认 CLI 可用后重试。{}",
                profile.display_name, error.message
            )
        })?;
        let events = client.take_events().ok_or("无法订阅 ACP 原生会话。")?;
        let state = Arc::new(Mutex::new(AcpState {
            sessions: HashMap::new(),
            catalog: CatalogCache::default(),
            next_turn_seq: 1,
            authenticated: false,
        }));
        let on_event = Arc::new(EventSink::new(on_event));
        let stopping = Arc::new(AtomicBool::new(false));

        let pump_stop = Arc::clone(&stopping);
        let pump_state = Arc::clone(&state);
        let pump_emit = Arc::clone(&on_event);
        let pump_client = Arc::clone(&client);
        let pump_profile = profile.clone();
        let worker = thread::Builder::new()
            .name("mixcat-acp-events".into())
            .spawn(move || {
                while !pump_stop.load(Ordering::Acquire) {
                    let event = match events.recv_timeout(Duration::from_millis(100)) {
                        Ok(event) => event,
                        Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    };
                    match event {
                        AcpEvent::Notification { method, params } => {
                            if method == "session/update" {
                                handle_session_update(&pump_state, &pump_emit, &params);
                            }
                        }
                        AcpEvent::ServerRequest {
                            id,
                            method,
                            params,
                            token,
                        } => {
                            if method == "session/request_permission" {
                                handle_permission_request(
                                    &pump_client,
                                    &pump_state,
                                    &pump_emit,
                                    &pump_profile,
                                    id,
                                    params,
                                    token,
                                );
                            } else {
                                let _ = pump_client.reject(
                                    &token,
                                    json!({"code": -32601, "message": "Mixcat ACP client does not support this host request"}),
                                );
                            }
                        }
                        AcpEvent::Response { id, reply } => {
                            handle_prompt_response(&pump_state, &pump_emit, id, reply);
                        }
                        AcpEvent::Disconnected { message } => {
                            pump_emit.emit(AgentEvent::Disconnected { message });
                            break;
                        }
                    }
                }
            })
            .map_err(|_| "无法启动 ACP 会话事件处理。")?;

        let session = Self {
            profile,
            client,
            project: project_identity,
            state,
            on_event,
            stopping,
            events: Mutex::new(Some(worker)),
        };
        session.ensure_account()?;
        Ok(session)
    }

    fn init_caps(&self) -> Value {
        self.client
            .info()
            .initialize
            .and_then(|init| init.get("agentCapabilities").cloned())
            .unwrap_or_else(|| json!({}))
    }

    fn supports_system_prompt(&self) -> bool {
        let caps = self.init_caps();
        caps["sessionCapabilities"]["systemPrompt"].is_object()
            || caps["sessionCapabilities"]["systemPrompt"] == true
    }

    fn supports_resume(&self) -> bool {
        let caps = self.init_caps();
        caps["sessionCapabilities"]["resume"].is_object()
            || caps["sessionCapabilities"]["resume"] == true
    }

    fn supports_load(&self) -> bool {
        self.init_caps()["loadSession"] == true
    }

    fn supports_image_prompt(&self) -> bool {
        self.init_caps()["promptCapabilities"]["image"] == true
    }

    fn map_acp_error(&self, error: &AgentError, fallback: &str) -> String {
        if error.code == Some(-32000)
            || error.message.to_ascii_lowercase().contains("authentication")
        {
            return format!(
                "{} 尚未登录，请先运行 `{} login` 完成登录或配置 GEMINI_API_KEY 后重试。",
                self.profile.display_name, self.profile.default_binary
            );
        }
        if error.message.trim().is_empty() {
            fallback.into()
        } else {
            error.message.clone()
        }
    }

    fn apply_config_options(&self, response: &Value) {
        if let Some(options) = response["configOptions"].as_array() {
            let mut state = self.state.lock().unwrap();
            update_catalog_from_options(&mut state.catalog, options);
        }
    }

    fn probe_catalog(&self, root: &Path) -> Result<Value, String> {
        let response = self
            .client
            .rpc(
                "session/new",
                json!({
                    "cwd": root,
                    "mcpServers": [],
                }),
                RPC_TIMEOUT,
            )
            .map_err(|error| self.map_acp_error(&error, "无法读取 ACP 模型目录。"))?;
        self.apply_config_options(&response);
        let state = self.state.lock().unwrap();
        Ok(build_catalog_json(&state.catalog))
    }
    fn prepare_session(
        &self,
        existing: Option<&str>,
        project: &Path,
        instructions: String,
        tools: Option<(&str, &crate::mcp::Connection)>,
        requested_model: Option<&str>,
        requested_effort: Option<&str>,
    ) -> Result<PreparedThread, String> {
        if project.canonicalize().map_err(|_| "项目目录不可用。")? != self.project {
            return Err("原生会话属于不同项目。".into());
        }
        self.ensure_account()?;
        let catalog_hash = tools
            .map(|(_, connection)| connection.catalog.clone())
            .unwrap_or_default();
        let mcp_servers = match tools {
            Some((name, connection)) => json!([{
                "type": "http",
                "name": name,
                "url": connection.url,
                "headers": [
                    { "name": "Authorization", "value": format!("Bearer {}", connection.token) }
                ]
            }]),
            None => json!([]),
        };
        let needs_session_setup = match existing {
            Some(id) => {
                let state = self.state.lock().unwrap();
                match state.sessions.get(id) {
                    Some(track) if track.mcp_catalog == catalog_hash => false,
                    _ => true,
                }
            }
            None => true,
        };
        let use_system_prompt = self.supports_system_prompt();
        let session_id = if !needs_session_setup {
            existing.unwrap().to_owned()
        } else if let Some(id) = existing {
            if self.supports_resume() {
                let mut params = json!({
                    "sessionId": id,
                    "cwd": project,
                    "mcpServers": mcp_servers,
                });
                if use_system_prompt {
                    params["systemPrompt"] = json!(instructions);
                }
                let response = self
                    .client
                    .rpc("session/resume", params, RPC_TIMEOUT)
                    .map_err(|error| self.map_acp_error(&error, "恢复 ACP 会话失败，请核对已保存的会话。"))?;
                self.apply_config_options(&response);
                let mut state = self.state.lock().unwrap();
                let entry = state.sessions.entry(id.to_owned()).or_insert_with(|| SessionTrack {
                    mcp_catalog: catalog_hash.clone(),
                    system_prompt_sent: use_system_prompt,
                    pending_instructions: (!use_system_prompt).then_some(instructions.clone()),
                    loading_history: false,
                    active_turn: None,
                    current_model: None,
                    current_effort: None,
                });
                entry.mcp_catalog = catalog_hash.clone();
                if use_system_prompt {
                    entry.system_prompt_sent = true;
                    entry.pending_instructions = None;
                }
                id.to_owned()
            } else if self.supports_load() {
                let inserted = {
                    let mut state = self.state.lock().unwrap();
                    if let Some(entry) = state.sessions.get_mut(id) {
                        entry.loading_history = true;
                        false
                    } else {
                        state.sessions.insert(
                            id.to_owned(),
                            SessionTrack {
                                mcp_catalog: String::new(),
                                system_prompt_sent: use_system_prompt,
                                pending_instructions: (!use_system_prompt)
                                    .then_some(instructions.clone()),
                                loading_history: true,
                                active_turn: None,
                                current_model: None,
                                current_effort: None,
                            },
                        );
                        true
                    }
                };
                let mut params = json!({
                    "sessionId": id,
                    "cwd": project,
                    "mcpServers": mcp_servers,
                });
                if use_system_prompt {
                    params["systemPrompt"] = json!(instructions);
                }
                let loaded = self.client.rpc("session/load", params, RPC_TIMEOUT);
                match loaded {
                    Ok(response) => {
                        {
                            let mut state = self.state.lock().unwrap();
                            if let Some(entry) = state.sessions.get_mut(id) {
                                entry.loading_history = false;
                                entry.mcp_catalog = catalog_hash.clone();
                                if use_system_prompt {
                                    entry.system_prompt_sent = true;
                                    entry.pending_instructions = None;
                                }
                            }
                        }
                        self.apply_config_options(&response);
                        id.to_owned()
                    }
                    Err(error) => {
                        let mut state = self.state.lock().unwrap();
                        if inserted {
                            state.sessions.remove(id);
                        } else if let Some(entry) = state.sessions.get_mut(id) {
                            entry.loading_history = false;
                        }
                        return Err(
                            self.map_acp_error(&error, "载入 ACP 会话失败，请核对已保存的会话。")
                        );
                    }
                }
            } else {
                return Err(format!(
                    "{} 未宣告支持 session/resume 或 session/load，无法恢复已保存的会话。",
                    self.profile.display_name
                ));
            }
        } else {
            let mut params = json!({
                "cwd": project,
                "mcpServers": mcp_servers,
            });
            if use_system_prompt {
                params["systemPrompt"] = json!(instructions);
            }
            let response = self
                .client
                .rpc("session/new", params, RPC_TIMEOUT)
                .map_err(|error| self.map_acp_error(&error, "创建 ACP 原生会话失败。"))?;
            self.apply_config_options(&response);
            let created_id = response["sessionId"]
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("{} 未返回会话标识。", self.profile.display_name))?
                .to_owned();
            let current_model = response["configOptions"]
                .as_array()
                .and_then(|opts| find_option_current_value(opts, "model"));
            let current_effort = response["configOptions"]
                .as_array()
                .and_then(|opts| find_option_current_value(opts, "thought_level"));
            self.state.lock().unwrap().sessions.insert(
                created_id.clone(),
                SessionTrack {
                    mcp_catalog: catalog_hash,
                    system_prompt_sent: use_system_prompt,
                    pending_instructions: (!use_system_prompt).then_some(instructions),
                    loading_history: false,
                    active_turn: None,
                    current_model,
                    current_effort,
                },
            );
            created_id
        };

        let (model_config_id, thought_config_id) = {
            let state = self.state.lock().unwrap();
            (
                state
                    .catalog
                    .model_config_id
                    .clone()
                    .unwrap_or_else(|| "model".into()),
                state
                    .catalog
                    .thought_config_id
                    .clone()
                    .unwrap_or_else(|| "thought_level".into()),
            )
        };
        if let Some(model) = requested_model {
            let response = self
                .client
                .rpc(
                    "session/set_config_option",
                    json!({
                        "sessionId": session_id,
                        "configId": model_config_id,
                        "value": model,
                    }),
                    RPC_TIMEOUT,
                )
                .map_err(|error| self.map_acp_error(&error, "设置 ACP 模型失败。"))?;
            self.apply_config_options(&response);
            if let Some(track) = self.state.lock().unwrap().sessions.get_mut(&session_id) {
                track.current_model = Some(model.to_owned());
            }
        }
        if let Some(effort) = requested_effort {
            let response = self
                .client
                .rpc(
                    "session/set_config_option",
                    json!({
                        "sessionId": session_id,
                        "configId": thought_config_id,
                        "value": effort,
                    }),
                    RPC_TIMEOUT,
                )
                .map_err(|error| self.map_acp_error(&error, "设置 ACP 思考强度失败。"))?;
            self.apply_config_options(&response);
            if let Some(track) = self.state.lock().unwrap().sessions.get_mut(&session_id) {
                track.current_effort = Some(effort.to_owned());
            }
        }

        let (actual_model, resolved_effort) = {
            let state = self.state.lock().unwrap();
            let track = state.sessions.get(&session_id);
            (
                track
                    .and_then(|t| t.current_model.clone())
                    .or_else(|| requested_model.map(str::to_owned)),
                track
                    .and_then(|t| t.current_effort.clone())
                    .or_else(|| requested_effort.map(str::to_owned)),
            )
        };
        let native = self.client.info();
        let (provenance, configuration) = build_provenance_and_config(
            &self.profile,
            &native,
            project,
            requested_model,
            actual_model,
            requested_effort,
            resolved_effort,
        );
        Ok(PreparedThread {
            id: session_id,
            provenance,
            configuration,
        })
    }

    fn pending_instructions(&self, thread_id: &str) -> Result<Option<String>, AgentError> {
        let state = self.state.lock().unwrap();
        let track = state.sessions.get(thread_id).ok_or_else(|| {
            AgentError::dispatch("ACP 会话尚未准备，无法启动轮次。", "not-sent")
        })?;
        if track.active_turn.is_some() {
            return Err(AgentError::dispatch(
                "该 ACP 会话已有运行中的轮次。",
                "not-sent",
            ));
        }
        Ok((!track.system_prompt_sent)
            .then(|| track.pending_instructions.clone())
            .flatten())
    }

    fn launch_prompt(&self, thread_id: &str, prompt: Vec<Value>) -> Result<String, AgentError> {
        let mut state = self.state.lock().unwrap();
        let Some(track) = state.sessions.get(thread_id) else {
            return Err(AgentError::dispatch(
                "ACP 会话尚未准备，无法启动轮次。",
                "not-sent",
            ));
        };
        if track.active_turn.is_some() {
            return Err(AgentError::dispatch(
                "该 ACP 会话已有运行中的轮次。",
                "not-sent",
            ));
        }
        let seq = state.next_turn_seq;
        let turn_id = format!("acp-turn-{seq}");
        let request_id = self.client.start_event_request(
            "session/prompt",
            json!({
                "sessionId": thread_id,
                "prompt": prompt,
            }),
        )?;
        state.next_turn_seq += 1;
        let track = state.sessions.get_mut(thread_id).unwrap();
        track.system_prompt_sent = true;
        track.pending_instructions = None;
        track.active_turn = Some(ActiveTurn {
            turn_id: turn_id.clone(),
            request_id: Some(request_id),
            cancelling: false,
            message_item_id: None,
            message_text: String::new(),
            thought_item_id: None,
            thought_text: String::new(),
            tool_calls: HashMap::new(),
            pending_permissions: Vec::new(),
        });
        // Emit while still holding `state` so `turn/started` strictly precedes
        // any `session/update` or prompt response processed on the event thread.
        self.on_event.emit(AgentEvent::Notification {
            method: "turn/started".into(),
            params: json!({
                "threadId": thread_id,
                "turn": { "id": turn_id },
            }),
        });
        Ok(turn_id)
    }
}

impl AgentSession for AcpAgentSession {
    fn agent_id(&self) -> AgentId {
        self.profile.id
    }

    fn capabilities(&self) -> AgentCapabilities {
        self.profile.id.capabilities()
    }

    fn ensure_account(&self) -> Result<(), String> {
        {
            if self.state.lock().unwrap().authenticated {
                return Ok(());
            }
        }
        let init = self.client.info().initialize.unwrap_or_else(|| json!({}));
        let methods = init["authMethods"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if env::var("GEMINI_API_KEY")
            .ok()
            .is_some_and(|key| !key.trim().is_empty())
            && methods.iter().any(|method| method["id"] == "gemini-api-key")
        {
            self.client
                .rpc(
                    "authenticate",
                    json!({"methodId": "gemini-api-key"}),
                    RPC_TIMEOUT,
                )
                .map_err(|error| self.map_acp_error(&error, "ACP 凭据认证失败。"))?;
        }
        self.state.lock().unwrap().authenticated = true;
        Ok(())
    }

    fn prepare(
        &self,
        task: &Value,
        project: &Path,
        tools: Option<&crate::mcp::Connection>,
    ) -> Result<PreparedThread, String> {
        let node = &task["nodeSnapshot"];
        if !node.is_object() {
            return Err("任务缺少节点配置快照。".into());
        }
        self.prepare_session(
            task["threadId"].as_str().filter(|id| !id.is_empty()),
            project,
            build_instructions(task, tools),
            tools.map(|connection| ("mixcat", connection)),
            node["model"].as_str().filter(|v| !v.is_empty()),
            node["reasoningEffort"].as_str().filter(|v| !v.is_empty()),
        )
    }

    fn prepare_feed(
        &self,
        run: &Value,
        workspace: &Path,
        tools: &crate::mcp::Connection,
    ) -> Result<PreparedThread, String> {
        let caps = &run["capabilitiesSnapshot"];
        self.prepare_session(
            run["threadId"].as_str().filter(|id| !id.is_empty()),
            workspace,
            FEED_DEVELOPER_INSTRUCTIONS.into(),
            Some(("mixcat_feed", tools)),
            caps["model"].as_str().filter(|v| !v.is_empty()),
            caps["reasoningEffort"].as_str().filter(|v| !v.is_empty()),
        )
    }

    fn start_turn(&self, task: &Value, thread_id: &str) -> Result<String, AgentError> {
        // Read prompt inputs under lock, then build blocks (including any bounded image reads)
        // outside the mutex so event pumping is never blocked on disk I/O.
        let prepended = self.pending_instructions(thread_id)?;
        let prompt = build_prompt_blocks(task, prepended.as_deref(), self.supports_image_prompt())?;
        self.launch_prompt(thread_id, prompt)
    }

    fn start_feed_turn(
        &self,
        thread_id: &str,
        input: Vec<Value>,
        _model: &Value,
    ) -> Result<String, AgentError> {
        let prepended = self.pending_instructions(thread_id)?;
        let prompt =
            build_feed_prompt_blocks(&input, prepended.as_deref(), self.supports_image_prompt())?;
        self.launch_prompt(thread_id, prompt)
    }

    fn steer_turn(&self, params: &Value) -> Result<Value, AgentError> {
        let session_id = params["threadId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AgentError::dispatch("缺少 ACP 会话标识。", "not-sent"))?;
        let expected_turn = params["expectedTurnId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| AgentError::dispatch("缺少预期轮次标识。", "not-sent"))?;
        let active_matches = self
            .state
            .lock()
            .unwrap()
            .sessions
            .get(session_id)
            .and_then(|track| track.active_turn.as_ref())
            .is_some_and(|turn| turn.turn_id == expected_turn);
        if !active_matches {
            return Err(AgentError::dispatch("当前 ACP 轮次已结束，无法引导。", "not-sent"));
        }
        let mut prompt = Vec::new();
        let supports_image = self.supports_image_prompt();
        for part in params["input"].as_array().into_iter().flatten() {
            prompt.push(convert_input_block(part, supports_image)?);
        }
        if prompt.is_empty() {
            return Err(AgentError::dispatch("引导消息不能为空。", "not-sent"));
        }
        // Per Antigravity ACP docs, sending session/prompt while a turn runs steers the active turn.
        self.client
            .rpc(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": prompt,
                }),
                RPC_TIMEOUT,
            )?;
        Ok(json!({ "turnId": expected_turn }))
    }

    fn interrupt(&self, thread_id: &str, _turn_id: &str) -> Result<(), AgentError> {
        // Per ACP v1 spec: respond to all pending permission requests with `cancelled`
        // when sending `session/cancel`.
        let pending = {
            let mut state = self.state.lock().unwrap();
            state
                .sessions
                .get_mut(thread_id)
                .and_then(|track| track.active_turn.as_mut())
                .map(|turn| {
                    turn.cancelling = true;
                    std::mem::take(&mut turn.pending_permissions)
                })
                .unwrap_or_default()
        };
        for (request_id, token) in pending {
            let _ = self
                .client
                .respond(&token, json!({ "outcome": { "outcome": "cancelled" } }));
            self.on_event.emit(AgentEvent::Notification {
                method: "serverRequest/resolved".into(),
                params: json!({ "requestId": request_id }),
            });
        }
        self.client
            .notify("session/cancel", json!({ "sessionId": thread_id }))
    }

    fn respond(&self, token: &AgentRequestToken, result: Value) -> Result<(), AgentError> {
        let AgentRequestToken::Acp(acp_token) = token else {
            return Err(AgentError::dispatch(
                "原生请求令牌与当前 ACP 会话不匹配。",
                "not-sent",
            ));
        };
        {
            let mut state = self.state.lock().unwrap();
            for track in state.sessions.values_mut() {
                if let Some(active) = track.active_turn.as_mut() {
                    active.pending_permissions.retain(|(_, t)| t != acp_token);
                }
            }
        }
        self.client.respond(acp_token, result)
    }

    fn reject_request(&self, token: &AgentRequestToken, _message: &str) {
        let _ = self.respond(token, json!({ "outcome": { "outcome": "cancelled" } }));
    }

    fn catalog(&self, root: &Path, reload: bool) -> Result<Value, String> {
        self.ensure_account()?;
        let cached = {
            let state = self.state.lock().unwrap();
            (!reload && !state.catalog.models.is_empty())
                .then(|| build_catalog_json(&state.catalog))
        };
        if let Some(catalog) = cached {
            return Ok(catalog);
        }
        self.probe_catalog(root)
    }

    fn read_history(&self, _state: &mut Value, _node_id: &str) -> Result<bool, String> {
        // ACP v1 does not define a separate thread/items/list pull RPC;
        // Mixcat persists every streamed item locally as turns execute.
        Ok(false)
    }

    fn check_thread_idle(&self, thread_id: &str) -> Result<(), String> {
        let active = self
            .state
            .lock()
            .unwrap()
            .sessions
            .get(thread_id)
            .is_some_and(|track| track.active_turn.is_some());
        if active {
            return Err("原生会话仍在执行，请先停止并核对。".into());
        }
        Ok(())
    }

    fn close(&self) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        self.client.close().map_err(|error| error.message)?;
        if let Some(events) = self.events.lock().unwrap().take() {
            events.join().map_err(|_| "ACP 会话事件处理异常退出。")?;
        }
        Ok(())
    }
}

impl Drop for AcpAgentSession {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
