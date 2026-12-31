use crate::{
    commands::Engine,
    delivery::{self, NativeCall},
    mcp_reads,
    mcp_transport::{McpHandler, McpServer},
    state::{COMFY_TOOLS, SESSION_TOOLS},
    workflow::Workflow,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};

pub fn invalid(message: &str) -> Value {
    json!({"code":-32602,"message":message})
}

pub fn identifier(value: &Value, limit: usize) -> bool {
    value.as_str().is_some_and(|id| {
        !id.is_empty()
            && id.len() <= limit
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    })
}

pub struct Gateway {
    server: McpServer,
    identities: Arc<Mutex<HashMap<String, Binding>>>,
}

#[derive(Clone)]
struct Binding {
    engine: Weak<Engine>,
    comfy: bool,
    project: String,
    session_id: String,
    tools: Vec<String>,
    session: Weak<dyn crate::agent_protocol::AgentSession>,
    root: PathBuf,
    requires_native_meta: bool,
}

pub struct Connection {
    pub config: Value,
    pub catalog: String,
    pub url: String,
    pub token: String,
}

impl Gateway {
    pub fn new() -> Result<Self, String> {
        let identities = Arc::new(Mutex::new(HashMap::<String, Binding>::new()));
        let lookup = Arc::clone(&identities);
        let server = McpServer::start(move |token| lookup.lock().ok()?.get(token).cloned())?;
        Ok(Self { server, identities })
    }

    pub fn bind(
        &self,
        engine: Weak<Engine>,
        project: &str,
        session_record: &Value,
        session: Weak<dyn crate::agent_protocol::AgentSession>,
        root: &Path,
        comfy: bool,
        requires_native_meta: bool,
    ) -> Result<Connection, String> {
        let id = session_record["id"]
            .as_str()
            .ok_or("缺少执行会话编号。")?;
        let tools = session_record["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
            .filter(|tool| SESSION_TOOLS.contains(tool) || (comfy && COMFY_TOOLS.contains(tool)))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut identities = self
            .identities
            .lock()
            .map_err(|_| "无法读取会话工具目录。")?;
        let token = if let Some((token, _)) = identities.iter().find(|(_, b)| {
            b.session_id == id
                && b.tools == tools
                && b.requires_native_meta == requires_native_meta
        }) {
            token.clone()
        } else {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
            let token = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
            identities.retain(|_, binding| binding.session_id != id);
            identities.insert(
                token.clone(),
                Binding {
                    engine,
                    comfy,
                    project: project.to_owned(),
                    session_id: id.to_owned(),
                    tools,
                    session,
                    root: root.into(),
                    requires_native_meta,
                },
            );
            token
        };
        Ok(Connection {
            catalog: format!("{:x}", Sha256::digest(token.as_bytes())),
            url: self.server.url.clone(),
            token: token.clone(),
            config: json!({
                "url": self.server.url,
                "http_headers": {"Authorization": format!("Bearer {token}")},
                "enabled": true,
                "required": true,
                "default_tools_approval_mode": "approve",
                "startup_timeout_sec": 20,
                "tool_timeout_sec": 30
            }),
        })
    }
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false
        }
    })
}

fn denied() -> Value {
    json!({"code":"PERMISSION_DENIED","message":"当前会话或原生执行没有此操作权限。"})
}

fn response(result: Result<Value, Value>) -> Value {
    match result {
        Ok(value) => {
            let mut reply = json!({"content":[{"type":"text","text":value.to_string()}]});
            if value.is_object() {
                reply["structuredContent"] = value;
            }
            reply
        }
        Err(error) => {
            json!({"isError":true,"content":[{"type":"text","text":error["message"]}],"structuredContent":{"error":error}})
        }
    }
}

impl McpHandler for Binding {
    fn tools(&self) -> Vec<Value> {
        static DEFINITIONS: OnceLock<Vec<Value>> = OnceLock::new();
        let definitions = DEFINITIONS.get_or_init(|| {
            serde_json::from_str(include_str!("../workflow-tools.json"))
                .expect("built-in session tools")
        });
        let mut catalog = Vec::new();
        let text = json!({"type":"string","minLength":1});
        for name in &self.tools {
            let definition = match name.as_str() {
                "get_project_context" => tool(
                    name,
                    "读取当前项目、执行会话、关联 Issue、任务、文档与核对事项。",
                    json!({"include_capabilities":{"type":"boolean"}}),
                    &[],
                ),
                "read_history" => tool(
                    name,
                    "按会话或任务查询历史对话记录。用下一页游标继续读取。",
                    json!({
                        "session_id": text,
                        "task_id": text,
                        "limit": {"type": "integer", "minimum": 1, "maximum": 200},
                        "cursor": text
                    }),
                    &[],
                ),
                _ => match definitions.iter().find(|t| t["name"] == name.as_str()) {
                    Some(definition) => definition.clone(),
                    None => continue,
                },
            };
            catalog.push(definition);
        }
        catalog
    }

    fn unavailable(&self, name: &str) -> Result<Value, Value> {
        if SESSION_TOOLS.contains(&name) {
            Ok(response(Err(denied())))
        } else {
            Err(json!({"code":-32602,"message":"Tool is not available to this session."}))
        }
    }

    fn call(&self, name: &str, args: Value, meta: Value) -> Result<Value, Value> {
        let Some(engine) = self.engine.upgrade() else {
            return Ok(response(Err(denied())));
        };
        let (thread_owned, turn_owned, call_owned) = if self.requires_native_meta {
            let turn_meta = &meta["x-codex-turn-metadata"];
            let metadata = if let Some(text) = turn_meta.as_str() {
                serde_json::from_str(text)
                    .map_err(|_| json!({"code":-32602,"message":"Invalid native Turn metadata."}))?
            } else {
                turn_meta.clone()
            };
            let thread = meta["threadId"].as_str().unwrap_or_default().to_owned();
            let turn = metadata["turn_id"].as_str().unwrap_or_default().to_owned();
            let call = meta["callId"].as_str().unwrap_or_default().to_owned();
            if !thread.is_empty() && !turn.is_empty() {
                if let Err(message) =
                    engine.wait_for_turn(&self.project, &self.session_id, &thread)
                {
                    return Ok(response(Err(
                        json!({"code":"SOURCE_NOT_ACTIVE","message":message}),
                    )));
                }
            }
            (thread, turn, call)
        } else {
            match engine.active_turn_for_session(&self.project, &self.session_id) {
                Ok((thread, turn)) => {
                    let call = if let Some(explicit) =
                        meta["callId"].as_str().filter(|value| !value.trim().is_empty())
                    {
                        explicit.to_owned()
                    } else if let Some(rid) =
                        args["request_id"].as_str().filter(|value| !value.trim().is_empty())
                    {
                        format!("acp:{turn}:req:{rid}")
                    } else {
                        match crate::registration::id() {
                            Ok(unique) => format!("acp:{turn}:{unique}"),
                            Err(message) => {
                                return Ok(response(Err(
                                    json!({"code":"STORAGE_UNAVAILABLE","message":message}),
                                )));
                            }
                        }
                    };
                    (thread, turn, call)
                }
                Err(message) => {
                    if matches!(
                        name,
                        "get_project_context"
                            | "read_history"
                            | "get_review"
                            | "search_project_items"
                            | "get_project_item"
                    ) {
                        (String::new(), String::new(), String::new())
                    } else {
                        return Ok(response(Err(
                            json!({"code":"SOURCE_NOT_ACTIVE","message":message}),
                        )));
                    }
                }
            }
        };
        let thread = thread_owned.as_str();
        let turn = turn_owned.as_str();
        let call = call_owned.as_str();
        if COMFY_TOOLS.contains(&name) {
            return Ok(response(
                self.comfy_call(&engine, name, &args, thread, turn, call),
            ));
        }
        let wants_catalog = name == "get_project_context" && args["include_capabilities"] == true;
        let capabilities = if wants_catalog {
            let Some(session) = self.session.upgrade() else {
                return Ok(response(Err(denied())));
            };
            Some(session.catalog(&self.root, false))
        } else {
            None
        };
        let result = engine.update(&self.project, |workflow| {
            let state = workflow.state();
            let current = state["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] == self.session_id);
            if workflow.resetting()
                || !current.is_some_and(|session_rec| {
                    session_rec["tools"]
                        .as_array()
                        .is_some_and(|tools| tools.iter().any(|tool| tool == name))
                })
            {
                return Ok(Err(denied()));
            }
            if matches!(
                name,
                "search_project_items" | "get_project_item" | "update_project_item"
            ) {
                return Ok(workflow.item_tool(name, &args, &self.session_id, thread, turn, call));
            }
            if name == "get_review" {
                return Ok(crate::reviews::tool(
                    &mut state.clone(),
                    &self.session_id,
                    name,
                    &args,
                    thread,
                    turn,
                    call,
                ));
            }
            if matches!(name, "get_project_context" | "read_history") {
                let task_id = if thread.is_empty() && turn.is_empty() {
                    None
                } else {
                    let Ok(index) = delivery::source_index(state, &self.session_id, thread, turn)
                    else {
                        return Ok(Err(denied()));
                    };
                    let task = &state["tasks"][index];
                    task["id"]
                        .as_str()
                        .filter(|_| task["status"] == "running" && task["turnId"] == turn)
                };
                let mut options = args.clone();
                if wants_catalog {
                    options["include_capabilities"] = json!(false);
                }
                let mut value = mcp_reads::query(state, &self.session_id, task_id, name, &options);
                if let Ok(context) = &mut value {
                    if name == "get_project_context" {
                        if let Some(catalog) = capabilities {
                            match catalog {
                                Ok(items) => context["capabilities"] = items,
                                Err(message) => {
                                    return Ok(Err(
                                        json!({"code":"CAPABILITY_UNAVAILABLE","message":message}),
                                    ))
                                }
                            }
                        }
                    }
                }
                return Ok(value);
            }
            let Some(call) = NativeCall::new(thread, turn, call) else {
                return Ok(Err(denied()));
            };
            Ok(self.write(workflow, name, &args, call))
        });
        let mut result = result.unwrap_or_else(|_| Err(denied()));
        if name == "get_project_context" && self.comfy {
            if let Ok(context) = &mut result {
                match self.comfy_call(&engine, name, &args, thread, turn, call) {
                    Ok(summary) => context["comfy"] = summary,
                    Err(error) => return Ok(response(Err(error))),
                }
            }
        }
        Ok(response(result))
    }
}

impl Binding {
    fn comfy_call(
        &self,
        engine: &Engine,
        name: &str,
        args: &Value,
        thread: &str,
        turn: &str,
        call: &str,
    ) -> Result<Value, Value> {
        let writing = !matches!(
            name,
            "get_project_context" | "get_comfy_workflow" | "inspect_comfy_nodes" | "get_comfy_run"
        );
        if !self.comfy || !self.tools.iter().any(|tool| tool == name) {
            return Err(denied());
        }
        let check = || {
            engine
                .update(&self.project, |workflow| {
                    let state = workflow.state();
                    if workflow.resetting()
                        || state["project"]["template"] != "comfyui"
                        || !state["sessions"].as_array().is_some_and(|sessions| {
                            sessions.iter().any(|s| {
                                s["id"] == self.session_id
                                    && s["tools"]
                                        .as_array()
                                        .is_some_and(|tools| tools.iter().any(|tool| tool == name))
                            })
                        })
                    {
                        return Ok(Err(denied()));
                    }
                    if !writing && thread.is_empty() && turn.is_empty() {
                        return Ok(Ok(()));
                    }
                    let Ok(index) = delivery::source_index(state, &self.session_id, thread, turn)
                    else {
                        return Ok(Err(denied()));
                    };
                    if writing {
                        if [thread, turn, call].iter().any(|id| {
                            !(1..=1000).contains(&id.len())
                                || !id.bytes().all(|b| b.is_ascii_graphic())
                        }) {
                            return Ok(Err(denied()));
                        }
                        return Ok(delivery::require_active(
                            state,
                            index,
                            &self.session_id,
                            turn,
                        ));
                    }
                    Ok(Ok(()))
                })
                .unwrap_or_else(|_| Err(denied()))
        };
        check()?;
        let (request, capture) = if name == "get_project_context" {
            (json!({"type":"summary"}), None)
        } else {
            crate::comfy_tools::capture(&self.root, &self.project, name, args)
                .map_err(|e| invalid(&e))?
        };
        check()?;
        let actor = if writing {
            json!({
                "kind": "codex",
                "sessionId": self.session_id,
                "nativeThreadId": thread,
                "turnId": turn,
                "callId": call
            })
        } else {
            json!({"kind":"user"})
        };
        let mut output = engine
            .comfy(&self.project)
            .and_then(|slot| slot.request(&request, &actor))
            .map_err(|message| json!({"code":"COMFY_ERROR","message":message}))?;
        check()?;
        if let Some(metadata) = capture {
            output["capture"] = metadata;
        }
        Ok(output)
    }

    fn write(
        &self,
        workflow: &mut Workflow,
        name: &str,
        args: &Value,
        call: NativeCall,
    ) -> Result<Value, Value> {
        if name != "request_review" {
            return Err(denied());
        }
        let mut next = workflow.state().clone();
        let (thread, turn, id) = call.ids();
        let receipt =
            crate::reviews::tool(&mut next, &self.session_id, name, args, thread, turn, id)?;
        if next != *workflow.state() {
            crate::workflow_state::update_status(&mut next);
            workflow
                .commit_mcp_state(next)
                .map_err(|message| json!({"code":"STORAGE_UNAVAILABLE","message":message}))?;
        }
        Ok(receipt)
    }
}
