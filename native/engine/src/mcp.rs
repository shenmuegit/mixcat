use crate::{
    commands::Engine,
    delivery::{self, NativeCall},
    mcp_reads,
    mcp_transport::{McpHandler, McpServer},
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
    node: String,
    tools: Vec<String>,
    edges: Vec<Value>,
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

fn edge_name(edge: &Value) -> String {
    let key = json!([edge["id"], edge["targetNodeId"]]).to_string();
    format!(
        "edge_{:.32}",
        format!("{:x}", Sha256::digest(key.as_bytes()))
    )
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
        node: &Value,
        edges: Vec<Value>,
        session: Weak<dyn crate::agent_protocol::AgentSession>,
        root: &Path,
        comfy: bool,
        requires_native_meta: bool,
    ) -> Result<Connection, String> {
        let id = node["id"].as_str().ok_or("缺少节点编号。")?;
        let tools = node["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .filter(|tool| comfy || !crate::graph::COMFY_TOOLS.contains(&tool.as_str()))
            .collect::<Vec<_>>();
        let mut identities = self
            .identities
            .lock()
            .map_err(|_| "无法读取节点工具目录。")?;
        let token = if let Some((token, _)) = identities.iter().find(|(_, b)| {
            b.node == id
                && b.tools == tools
                && b.edges == edges
                && b.requires_native_meta == requires_native_meta
        }) {
            token.clone()
        } else {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
            let token = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
            identities.retain(|_, binding| binding.node != id);
            identities.insert(
                token.clone(),
                Binding {
                    engine,
                    comfy,
                    project: project.to_owned(),
                    node: id.to_owned(),
                    tools,
                    edges,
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
            config: json!({"url":self.server.url,"http_headers":{"Authorization":format!("Bearer {token}")},
                "enabled":true,"required":true,"default_tools_approval_mode":"approve","startup_timeout_sec":20,"tool_timeout_sec":30}),
        })
    }
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,
        "required":required,"additionalProperties":false}})
}

fn denied() -> Value {
    json!({"code":"PERMISSION_DENIED","message":"当前节点或原生执行没有此操作权限。"})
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
                .expect("built-in node tools")
        });
        let mut catalog = Vec::new();
        let text = json!({"type":"string","minLength":1});
        for name in &self.tools {
            let definition = match name.as_str() {
                "get_project_context" => tool(
                    name,
                    "读取当前项目、任务、来信、节点与条件边。",
                    json!({"include_capabilities":{"type":"boolean"}}),
                    &[],
                ),
                "get_delivery" => tool(
                    name,
                    "用 message_id 或 request_id 查询受理回执、接收任务和显式回复。",
                    json!({"message_id":text,"request_id":text}),
                    &[],
                ),
                "read_history" => tool(
                    name,
                    "按节点、任务或消息查询历史。用下一页游标继续读取。",
                    json!({"node_id":text,"task_id":text,"message_id":text,"reply_to":text,
                    "limit":{"type":"integer","minimum":1,"maximum":200},"cursor":text}),
                    &[],
                ),
                "complete_task" => tool(
                    name,
                    "提交最终结果，或提供明确的阻塞原因。",
                    json!({"result":{},"blocked":{"type":"boolean"},"reason":text}),
                    &["result"],
                ),
                _ => match definitions.iter().find(|t| t["name"] == name.as_str()) {
                    Some(definition) => definition.clone(),
                    None => continue,
                },
            };
            catalog.push(definition);
        }
        for edge in &self.edges {
            let target = edge["targetNodeId"].as_str().unwrap_or_default();
            let condition = edge["condition"].as_str().unwrap_or_default();
            let mut definition = definitions
                .iter()
                .find(|t| t["name"] == "edge_template")
                .expect("built-in edge schema")
                .clone();
            definition["name"] = json!(edge_name(edge));
            definition["description"]=json!(format!("向节点 {target} 发送消息。条件：{condition}。受理后消息进入目标队列，当前轮次可继续。仅在回复来信时提供 reply_to。"));
            definition["title"] = json!(format!("{} → {target}", self.node));
            catalog.push(definition);
        }
        catalog
    }

    fn unavailable(&self, name: &str) -> Result<Value, Value> {
        if name.starts_with("edge_")
            || matches!(
                name,
                "send_message"
                    | "get_delivery"
                    | "read_history"
                    | "get_review"
                    | "request_review"
                    | "update_workflow"
            )
        {
            Ok(response(Err(denied())))
        } else {
            Err(json!({"code":-32602,"message":"Tool is not available to this node."}))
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
                if let Err(message) = engine.wait_for_turn(&self.project, &self.node, &thread) {
                    return Ok(response(Err(
                        json!({"code":"SOURCE_NOT_ACTIVE","message":message}),
                    )));
                }
            }
            (thread, turn, call)
        } else {
            match engine.active_turn_for_node(&self.project, &self.node) {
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
                            | "get_delivery"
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
        if crate::graph::COMFY_TOOLS.contains(&name) {
            return Ok(response(
                self.comfy_call(&engine, name, &args, thread, turn, call),
            ));
        }
        let wants_catalog = name == "get_project_context" && args["include_capabilities"] == true;
        let selecting = name == "update_workflow"
            && args["operation"] == "save_node"
            && (args["node"]["model"]
                .as_str()
                .is_some_and(|model| !model.trim().is_empty())
                || ["skills", "plugins"].iter().any(|field| {
                    args["node"][*field]
                        .as_array()
                        .is_some_and(|v| !v.is_empty())
                }));
        // Validate against a candidate before a potentially slow catalog request.
        // The final mutation below always rechecks ownership and the latest revision.
        let checking_node = if selecting {
            let check =
                engine.update(&self.project, |workflow| {
                    let state = workflow.state();
                    let prior = state["workflowReceipts"].as_array().map_or(0, Vec::len);
                    let mut draft = state.clone();
                    Ok(crate::graph::edit_from_agent(
                        &mut draft, &self.node, &args, thread, turn, call,
                    )
                    .map(|_| draft["workflowReceipts"].as_array().map_or(0, Vec::len) > prior))
                });
            match check {
                Ok(Ok(required)) => required,
                Ok(Err(error)) => return Ok(response(Err(error))),
                Err(_) => return Ok(response(Err(denied()))),
            }
        } else {
            false
        };
        let capabilities = if wants_catalog || checking_node {
            let Some(session) = self.session.upgrade() else {
                return Ok(response(Err(denied())));
            };
            Some(session.catalog(&self.root, false))
        } else {
            None
        };
        let result = engine.update(&self.project, |workflow| {
            let state = workflow.state();
            let current = state["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|n| n["id"] == self.node);
            if workflow.resetting()
                || !current.is_some_and(|node| {
                    name.starts_with("edge_")
                        || node["tools"]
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
                return Ok(workflow.item_tool(name, &args, &self.node, thread, turn, call));
            }
            if name == "get_review" {
                return Ok(crate::reviews::tool(
                    &mut state.clone(),
                    &self.node,
                    name,
                    &args,
                    thread,
                    turn,
                    call,
                ));
            }
            if matches!(
                name,
                "get_project_context" | "get_delivery" | "read_history"
            ) {
                let task_id = if thread.is_empty() && turn.is_empty() {
                    None
                } else {
                    let Ok(index) = delivery::source_index(state, &self.node, thread, turn) else {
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
                let mut value = mcp_reads::query(state, &self.node, task_id, name, &options);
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
            Ok(self.write(workflow, name, &args, call, capabilities))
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
                        || !state["nodes"].as_array().is_some_and(|nodes| {
                            nodes.iter().any(|node| {
                                node["id"] == self.node
                                    && node["tools"]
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
                    let Ok(index) = delivery::source_index(state, &self.node, thread, turn) else {
                        return Ok(Err(denied()));
                    };
                    if writing {
                        if [thread, turn, call].iter().any(|id| {
                            !(1..=1000).contains(&id.len())
                                || !id.bytes().all(|b| b.is_ascii_graphic())
                        }) {
                            return Ok(Err(denied()));
                        }
                        return Ok(delivery::require_active(state, index, &self.node, turn));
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
            json!({"kind":"codex","nodeId":self.node,"threadId":thread,"turnId":turn,"callId":call})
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
        catalog: Option<Result<Value, String>>,
    ) -> Result<Value, Value> {
        let mut next = workflow.state().clone();
        let before = next["messages"].as_array().unwrap().len();
        let (thread, turn, id) = call.ids();
        let receipt = if name == "update_workflow" {
            let prior = next["workflowReceipts"].as_array().map_or(0, Vec::len);
            let receipt =
                crate::graph::edit_from_agent(&mut next, &self.node, args, thread, turn, id)?;
            if next["workflowReceipts"].as_array().map_or(0, Vec::len) > prior {
                if let Some(catalog) = catalog {
                    let catalog = catalog.map_err(
                        |message| json!({"code":"CAPABILITY_UNAVAILABLE","message":message}),
                    )?;
                    validate_capabilities(&catalog, &receipt["node"])?;
                }
            }
            receipt
        } else if name == "request_review" {
            crate::reviews::tool(&mut next, &self.node, name, args, thread, turn, id)?
        } else if name == "complete_task" {
            delivery::complete(&mut next, &self.node, args, call)?
        } else {
            let edge = self
                .edges
                .iter()
                .find(|e| edge_name(e) == name)
                .ok_or_else(denied)?;
            delivery::deliver(&mut next, &self.node, edge, args, call)?
        };
        let target = if next["messages"].as_array().unwrap().len() > before {
            receipt["target_task_id"].as_str().map(str::to_owned)
        } else {
            None
        };
        if next != *workflow.state() {
            crate::workflow_state::update_status(&mut next);
            let artifact = receipt["taskId"]
                .as_str()
                .filter(|_| name == "complete_task")
                .map(|task_id| (task_id, &args["result"]));
            workflow
                .commit_delivery(next, target, artifact)
                .map_err(|message| json!({"code":"STORAGE_UNAVAILABLE","message":message}))?;
        }
        Ok(receipt)
    }
}

fn validate_capabilities(catalog: &Value, node: &Value) -> Result<(), Value> {
    if let Some(model) = node["model"].as_str().filter(|m| !m.is_empty()) {
        if !catalog["models"]
            .as_array()
            .is_some_and(|list| list.iter().any(|m| m["id"] == model.trim()))
        {
            return Err(invalid("模型不在项目的真实能力目录中，请重新选择。"));
        }
    }
    for (kind, key, message) in [
        (
            "skills",
            "path",
            "技能不在项目的真实能力目录中，请重新选择。",
        ),
        (
            "plugins",
            "id",
            "插件不在项目的真实能力目录中，请重新选择。",
        ),
    ] {
        for selected in node[kind].as_array().into_iter().flatten() {
            if !catalog[kind].as_array().is_some_and(|list| {
                list.iter()
                    .any(|entry| entry[key] == selected[key] && entry["name"] == selected["name"])
            }) {
                return Err(invalid(message));
            }
        }
    }
    Ok(())
}
