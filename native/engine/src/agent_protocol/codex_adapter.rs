//! Adapter wrapping Mixcat's existing Codex app-server [`NativeSession`]
//! behind the protocol-agnostic [`AgentSession`] trait.
use super::{AgentCapabilities, AgentError, AgentEvent, AgentId, AgentRequestToken, AgentSession};
use crate::native_session::{NativeSession, PreparedThread};
use mixcat_engine::codex::CodexEvent;
use serde_json::{json, Value};
use std::path::Path;

pub struct CodexAgentSession {
    inner: NativeSession,
}

impl CodexAgentSession {
    pub fn connect_at(
        workbench: &Path,
        project: &Path,
        home: &Path,
        executable: Option<&Path>,
        on_event: impl Fn(AgentEvent) + Send + 'static,
    ) -> Result<Self, String> {
        let inner = NativeSession::connect_at_with_executable(
            workbench,
            project,
            home,
            executable,
            move |event| {
                let translated = match event {
                    CodexEvent::Notification { method, params } => {
                        AgentEvent::Notification { method, params }
                    }
                    CodexEvent::ServerRequest {
                        id,
                        method,
                        params,
                        token,
                    } => AgentEvent::ServerRequest {
                        id,
                        method,
                        params,
                        token: AgentRequestToken::Codex(token),
                    },
                    CodexEvent::Disconnected { message } => AgentEvent::Disconnected { message },
                };
                on_event(translated);
            },
        )?;
        Ok(Self { inner })
    }
}

impl AgentSession for CodexAgentSession {
    fn agent_id(&self) -> AgentId {
        AgentId::Codex
    }

    fn capabilities(&self) -> AgentCapabilities {
        AgentId::Codex.capabilities()
    }

    fn ensure_account(&self) -> Result<(), String> {
        self.inner.ensure_account()
    }

    fn prepare(
        &self,
        task: &Value,
        project: &Path,
        tools: Option<&crate::mcp::Connection>,
    ) -> Result<PreparedThread, String> {
        self.inner.prepare(task, project, tools)
    }

    fn prepare_feed(
        &self,
        run: &Value,
        workspace: &Path,
        tools: &crate::mcp::Connection,
    ) -> Result<PreparedThread, String> {
        self.inner.prepare_feed(run, workspace, tools)
    }

    fn start_turn(&self, task: &Value, thread_id: &str) -> Result<String, AgentError> {
        self.inner
            .start_turn(task, thread_id)
            .map_err(AgentError::from)
    }

    fn start_feed_turn(
        &self,
        thread_id: &str,
        input: Vec<Value>,
        model: &Value,
    ) -> Result<String, AgentError> {
        self.inner
            .launch(thread_id, input, model)
            .map_err(AgentError::from)
    }

    fn steer_turn(&self, params: &Value) -> Result<Value, AgentError> {
        self.inner
            .rpc("turn/steer", params.clone())
            .map_err(AgentError::from)
    }

    fn interrupt(&self, thread_id: &str, turn_id: &str) -> Result<(), AgentError> {
        self.inner
            .interrupt(thread_id, turn_id)
            .map_err(AgentError::from)
    }

    fn respond(&self, token: &AgentRequestToken, result: Value) -> Result<(), AgentError> {
        match token {
            AgentRequestToken::Codex(codex_token) => self
                .inner
                .respond(codex_token, result)
                .map_err(AgentError::from),
            AgentRequestToken::Acp(_) => Err(AgentError::dispatch(
                "原生请求令牌与当前 Codex 会话不匹配。",
                "not-sent",
            )),
        }
    }

    fn reject_request(&self, token: &AgentRequestToken, message: &str) {
        if let AgentRequestToken::Codex(codex_token) = token {
            self.inner.reject_request(codex_token, message);
        }
    }

    fn catalog(&self, root: &Path, reload: bool) -> Result<Value, String> {
        if reload {
            crate::session_queries::catalog_reload(&self.inner, root)
        } else {
            crate::session_queries::catalog(&self.inner, root)
        }
    }

    fn read_history(&self, state: &mut Value, session_id: &str) -> Result<bool, String> {
        crate::session_queries::history_for_mode(&self.inner, state, session_id, "codex")
    }

    fn check_thread_idle(&self, thread_id: &str) -> Result<(), String> {
        let original = self
            .inner
            .rpc(
                "thread/read",
                json!({"threadId": thread_id, "includeTurns": false}),
            )
            .map_err(|error| error.message)?;
        if original["thread"]["status"]["type"] == "active" {
            return Err("原生会话仍在执行，请先停止并核对。".into());
        }
        if !original["thread"]["status"]["type"].is_string() {
            return Err("无法核对原生会话状态。".into());
        }
        Ok(())
    }

    fn close(&self) -> Result<(), String> {
        self.inner.close()
    }

    fn as_codex(&self) -> Option<&NativeSession> {
        Some(&self.inner)
    }
}
