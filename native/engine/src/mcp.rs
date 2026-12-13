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
    sync::{Arc, Mutex, Weak},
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
    project: String,
    node: String,
    tools: Vec<String>,
    edges: Vec<Value>,
}

pub struct Connection {
    pub config: Value,
    pub catalog: String,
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
    ) -> Result<Connection, String> {
        let id = node["id"].as_str().ok_or("缺少节点编号。")?;
        let tools = node["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        let mut identities = self
            .identities
            .lock()
            .map_err(|_| "无法读取节点工具目录。")?;
        let token = if let Some((token, _)) = identities
            .iter()
            .find(|(_, b)| b.node == id && b.tools == tools && b.edges == edges)
        {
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
                    project: project.to_owned(),
                    node: id.to_owned(),
                    tools,
                    edges,
                },
            );
            token
        };
        Ok(Connection {
            catalog: format!("{:x}", Sha256::digest(token.as_bytes())),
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
                _ => continue,
            };
            catalog.push(definition);
        }
        for edge in &self.edges {
            let target = edge["targetNodeId"].as_str().unwrap_or_default();
            let condition = edge["condition"].as_str().unwrap_or_default();
            let mut definition=tool(&edge_name(edge),
                &format!("向节点 {target} 发送消息。条件：{condition}。受理后消息进入目标队列，当前轮次可继续。仅在回复来信时提供 reply_to。"),
                json!({"request_id":{"type":"string","pattern":"^[a-zA-Z0-9_-]{1,128}$"},"content":{},"reason":text,
                    "reply_to":{"type":["string","null"]}}),&["request_id","content","reason"]);
            definition["title"] = json!(format!("{} → {target}", self.node));
            catalog.push(definition);
        }
        catalog
    }

    fn unavailable(&self, name: &str) -> Result<Value, Value> {
        if name.starts_with("edge_")
            || matches!(name, "send_message" | "get_delivery" | "read_history")
        {
            Ok(response(Err(denied())))
        } else {
            Err(json!({"code":-32602,"message":"Tool is not available to this node."}))
        }
    }

    fn call(&self, name: &str, args: Value, meta: Value) -> Result<Value, Value> {
        let turn = &meta["x-codex-turn-metadata"];
        let metadata = if let Some(text) = turn.as_str() {
            serde_json::from_str(text)
                .map_err(|_| json!({"code":-32602,"message":"Invalid native Turn metadata."}))?
        } else {
            turn.clone()
        };
        let thread = meta["threadId"].as_str().unwrap_or_default();
        let turn = metadata["turn_id"].as_str().unwrap_or_default();
        let call = meta["callId"].as_str().unwrap_or_default();
        let Some(engine) = self.engine.upgrade() else {
            return Ok(response(Err(denied())));
        };
        let result = engine.update(&self.project, |workflow| {
            let state = workflow.state();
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
                return Ok(mcp_reads::query(state, &self.node, task_id, name, &args));
            }
            let Some(call) = NativeCall::new(thread, turn, call) else {
                return Ok(Err(denied()));
            };
            Ok(self.write(workflow, name, &args, call))
        });
        Ok(response(result.unwrap_or_else(|_| Err(denied()))))
    }
}

impl Binding {
    fn write(
        &self,
        workflow: &mut Workflow,
        name: &str,
        args: &Value,
        call: NativeCall,
    ) -> Result<Value, Value> {
        let mut next = workflow.state().clone();
        let before = next["messages"].as_array().unwrap().len();
        let receipt = if name == "complete_task" {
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
            let artifact = receipt["taskId"]
                .as_str()
                .map(|task_id| (task_id, &args["result"]));
            workflow
                .commit_delivery(next, target, artifact)
                .map_err(|message| json!({"code":"STORAGE_UNAVAILABLE","message":message}))?;
        }
        Ok(receipt)
    }
}
