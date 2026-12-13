use crate::mcp::{identifier, invalid};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({"code":code,"message":message.into()})
}

fn id() -> Result<String, Value> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|cause| error("STORAGE_UNAVAILABLE", cause.to_string()))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn source_index(
    state: &Value,
    source_node: &str,
    thread_id: &str,
    turn_id: &str,
) -> Result<usize, Value> {
    if [thread_id, turn_id]
        .iter()
        .any(|value| value.trim().is_empty())
    {
        return Err(error("PERMISSION_DENIED", "需要原生会话和轮次标识。"));
    }
    list(state, "tasks")
        .iter()
        .position(|task| {
            task["nodeId"] == source_node
                && task["threadId"] == thread_id
                && (task["turnId"] == turn_id
                    || list(task, "previousTurnIds")
                        .iter()
                        .any(|turn| turn == turn_id))
        })
        .ok_or_else(|| error("PERMISSION_DENIED", "MCP 会话身份与来源执行不匹配。"))
}

pub(crate) fn require_active(
    state: &Value,
    index: usize,
    source_node: &str,
    turn_id: &str,
) -> Result<(), Value> {
    let task = &state["tasks"][index];
    let node = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == source_node);
    if task["status"] != "running"
        || task["turnId"] != turn_id
        || !task["terminal"].is_null()
        || task["pauseRequested"] == true
        || task["stopRequested"] == true
        || state["stopRequested"] == true
        || !node.is_some_and(|node| {
            ["starting", "running", "resuming"].contains(&node["status"].as_str().unwrap_or(""))
        })
    {
        return Err(error(
            "SOURCE_NOT_ACTIVE",
            "来源任务已结束、提交终结动作或正在暂停或停止。",
        ));
    }
    Ok(())
}

fn normalize_zero(value: &mut Value) {
    match value {
        Value::Number(number) if number.as_f64() == Some(0.0) => *value = json!(0),
        Value::Array(items) => items.iter_mut().for_each(normalize_zero),
        Value::Object(fields) => fields.values_mut().for_each(normalize_zero),
        _ => {}
    }
}

fn parse(edge: &Value, source_node: &str, args: &Value) -> Result<Value, Value> {
    let fields = args
        .as_object()
        .ok_or_else(|| invalid("消息参数必须是对象。"))?;
    if fields.keys().any(|key| {
        ![
            "request_id",
            "content",
            "reason",
            "attachments",
            "reply_to",
            "work_context",
        ]
        .contains(&key.as_str())
    }) {
        return Err(invalid("消息包含不支持的信封字段。"));
    }
    if !identifier(&args["request_id"], 128) || args.get("content").is_none() {
        return Err(invalid("请求编号不正确或缺少 JSON content。"));
    }
    if !args["reason"].as_str().is_some_and(|reason| {
        !reason.trim().is_empty() && reason.encode_utf16().count() <= 4000 && !reason.contains('\0')
    }) {
        return Err(invalid("发送理由不能为空，且不能超过 4000 个字符。"));
    }
    let attachments = crate::attachments::inputs(args).map_err(|e| invalid(&e))?;
    if !args["reply_to"].is_null() && !identifier(&args["reply_to"], 128) {
        return Err(invalid("reply_to 必须是消息编号。"));
    }
    if edge["sourceNodeId"] != source_node
        || !identifier(&edge["id"], 100)
        || !identifier(&edge["targetNodeId"], 100)
        || !edge["revision"]
            .as_u64()
            .is_some_and(|revision| revision > 0 && revision <= 9_007_199_254_740_991)
    {
        return Err(error("PERMISSION_DENIED", "条件边绑定不正确。"));
    }
    let mut content = args["content"].clone();
    normalize_zero(&mut content);
    let mut request = json!({"request_id":args["request_id"],"to_node_id":edge["targetNodeId"],"content":content,"reason":args["reason"],
        "attachments":attachments,"reply_to":args["reply_to"],"route":{"edge_id":edge["id"],"edge_revision":edge["revision"]}});
    if let Some(context) = args.get("work_context") {
        request["work_context"] = crate::items::parse_context(context).map_err(|e| invalid(&e))?;
    }
    Ok(request)
}

// TypeScript compares parsed numbers as JS Number and objects by their fields.
// Keep the persisted message intact, including its original key order.
fn same_payload(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_payload(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|other| same_payload(v, other)))
        }
        _ => left == right,
    }
}

fn receipt(message: &Value) -> Value {
    json!({"accepted":true,"message_id":message["message_id"],"target_task_id":message["target_task_id"],"accepted_at":message["accepted_at"]})
}

#[derive(Clone, Copy)]
pub struct NativeCall<'a> {
    thread_id: &'a str,
    turn_id: &'a str,
    call_id: &'a str,
}

impl<'a> NativeCall<'a> {
    pub fn ids(self) -> (&'a str, &'a str, &'a str) {
        (self.thread_id, self.turn_id, self.call_id)
    }
    pub fn new(thread_id: &'a str, turn_id: &'a str, call_id: &'a str) -> Option<Self> {
        if [thread_id, turn_id, call_id]
            .iter()
            .any(|id| id.trim().is_empty())
        {
            return None;
        }
        Some(Self {
            thread_id,
            turn_id,
            call_id,
        })
    }

    fn matches(self, stored: &Value) -> bool {
        let Self {
            thread_id,
            turn_id,
            call_id,
        } = self;
        let matches = |call: &Value| {
            call["threadId"] == thread_id && call["turnId"] == turn_id && call["callId"] == call_id
        };
        matches(stored) || list(stored, "replayCalls").iter().any(matches)
    }
}

fn terminal_owns(terminal: &Value, call: NativeCall) -> bool {
    terminal["turnId"] == call.turn_id
        && (terminal["callId"] == call.call_id
            || list(terminal, "replayCallIds")
                .iter()
                .any(|id| id == call.call_id))
}

/// Record a final result without finishing the native Turn before its acknowledgement.
pub fn complete(
    state: &mut Value,
    source_node: &str,
    args: &Value,
    call: NativeCall,
) -> Result<Value, Value> {
    let NativeCall {
        thread_id,
        turn_id,
        call_id,
    } = call;
    let fields = args
        .as_object()
        .ok_or_else(|| invalid("成果参数必须是对象。"))?;
    if !fields.contains_key("result")
        || fields
            .keys()
            .any(|key| !["result", "blocked", "reason"].contains(&key.as_str()))
    {
        return Err(invalid(
            "请提供 JSON result，且仅包含成果、blocked 和 reason。",
        ));
    }
    if fields
        .get("blocked")
        .is_some_and(|blocked| !blocked.is_boolean())
    {
        return Err(invalid("blocked 必须是布尔值。"));
    }
    if fields
        .get("reason")
        .is_some_and(|reason| !reason.is_string())
    {
        return Err(invalid("reason 必须是文本。"));
    }
    let index = source_index(state, source_node, thread_id, turn_id)?;
    if list(state, "messages")
        .iter()
        .any(|message| message["fromNodeId"] == source_node && call.matches(message))
    {
        return Err(error(
            "REQUEST_CONFLICT",
            "同一次原生调用已经用于消息投递。",
        ));
    }
    let task = &state["tasks"][index];
    let fingerprint = javascript_json(&json!(["complete_task", args]), false);
    let receipt =
        json!({"accepted":true,"handoffId":null,"status":"waiting_source","taskId":task["id"]});
    if !task["terminal"].is_null() {
        if task["terminal"]["turnId"] != turn_id || task["terminal"]["fingerprint"] != fingerprint {
            return Err(error(
                "REQUEST_CONFLICT",
                "本次执行已提交其他终结动作，不能重复提交不同成果。",
            ));
        }
        if !terminal_owns(&task["terminal"], call) {
            let replay = &mut state["tasks"][index]["terminal"]["replayCallIds"];
            if replay.is_null() {
                *replay = json!([]);
            }
            replay
                .as_array_mut()
                .ok_or_else(|| error("STORAGE_UNAVAILABLE", "成果调用记录格式无效。"))?
                .push(json!(call_id));
        }
        return Ok(receipt);
    }
    require_active(state, index, source_node, turn_id)?;
    let task = &mut state["tasks"][index];
    task["result"] = args["result"].clone();
    task["terminal"] = json!({"kind":if args["blocked"] == true { "blocked" } else { "complete" },
        "result":args["result"],"fingerprint":fingerprint,"turnId":turn_id,"callId":call_id});
    if let Some(reason) = fields.get("reason") {
        task["terminal"]["reason"] = reason.clone();
    }
    Ok(receipt)
}

/// Apply a bound condition-edge message to a candidate project state.
pub fn deliver(
    state: &mut Value,
    source_node: &str,
    edge: &Value,
    args: &Value,
    call: NativeCall,
) -> Result<Value, Value> {
    let NativeCall {
        thread_id,
        turn_id,
        call_id,
    } = call;
    let mut input = parse(edge, source_node, args)?;
    let source_index = source_index(state, source_node, thread_id, turn_id)?;
    if terminal_owns(&state["tasks"][source_index]["terminal"], call) {
        return Err(error(
            "REQUEST_CONFLICT",
            "同一次原生调用已经用于提交成果。",
        ));
    }
    let messages = list(state, "messages");
    if messages.iter().any(|message| {
        message["fromNodeId"] == source_node
            && call.matches(message)
            && message["request"]["request_id"] != input["request_id"]
    }) {
        return Err(error(
            "REQUEST_CONFLICT",
            "同一次原生调用不能更换请求编号。",
        ));
    }
    if let Some(index) = messages.iter().position(|message| {
        message["fromNodeId"] == source_node
            && message["request"]["request_id"] == input["request_id"]
    }) {
        let message = &messages[index];
        // A committed request keeps its original edge binding after that edge is edited.
        if message["edgeSnapshot"]["id"] == edge["id"] {
            input["to_node_id"] = message["toNodeId"].clone();
            input["route"] = message["request"]["route"].clone();
        }
        if !same_payload(&message["request"], &input) {
            return Err(error("REQUEST_CONFLICT", "请求编号已经用于不同消息。"));
        }
        let accepted = receipt(message);
        if !call.matches(message) {
            if !message["replayCalls"].is_null() && !message["replayCalls"].is_array() {
                return Err(error("STORAGE_UNAVAILABLE", "消息重放调用格式不正确。"));
            }
            let message = &mut state["messages"][index];
            if message["replayCalls"].is_null() {
                message["replayCalls"] = json!([]);
            }
            message["replayCalls"]
                .as_array_mut()
                .unwrap()
                .push(json!({"threadId":thread_id,"turnId":turn_id,"callId":call_id}));
        }
        return Ok(accepted);
    }
    require_active(state, source_index, source_node, turn_id)?;
    let source = &state["tasks"][source_index];
    let target_node = input["to_node_id"].as_str().unwrap();
    let target = list(state, "nodes")
        .iter()
        .find(|node| node["id"] == target_node && target_node != source_node)
        .ok_or_else(|| error("TARGET_UNAVAILABLE", "请选择本项目中其他可接收消息的节点。"))?;
    crate::workflow_state::validate_node(state, target_node)
        .map_err(|cause| error("TARGET_UNAVAILABLE", cause))?;
    if let Some(reply_id) = input["reply_to"].as_str() {
        list(state, "messages")
            .iter()
            .find(|message| {
                message["message_id"] == reply_id
                    && message["toNodeId"] == source_node
                    && message["fromNodeId"] == target_node
            })
            .ok_or_else(|| error("INVALID_REPLY", "回复必须由原目标节点发送给原来源节点。"))?;
    }
    for field in ["tasks", "messages", "conversation", "nodes"] {
        if !state[field].is_array() {
            return Err(error(
                "STORAGE_UNAVAILABLE",
                format!("项目 {field} 格式不正确。"),
            ));
        }
    }
    let message_id = id()?;
    let task_id = id()?;
    let now = crate::workflow::now();
    let receipt =
        json!({"accepted":true,"message_id":message_id,"target_task_id":task_id,"accepted_at":now});
    let body = input["content"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| javascript_json(&input["content"], true));
    let dependencies = crate::workflow_state::dependencies(state, target_node);
    let status = if crate::workflow_state::review_ready(state, &dependencies) {
        "queued"
    } else {
        "waiting_review"
    };
    let mut snapshot = target.clone();
    snapshot.as_object_mut().unwrap().remove("threads");
    snapshot.as_object_mut().unwrap().remove("status");
    let reply_text = input["reply_to"]
        .as_str()
        .map(|reply| format!("，回复消息 {reply}"))
        .unwrap_or_default();
    let native_text = format!("来自节点「{}」的协作消息（{message_id}）{reply_text}。来源节点输入，保留原始内容于消息记录。\n\n{body}",source["nodeSnapshot"]["name"].as_str().unwrap_or(source_node));
    let mut task = json!({"id":task_id,"nodeId":target_node,"instruction":body,"status":status,"turnId":null,"threadId":null,"attempt":1,
        "input":input["content"],"result":null,"error":null,"createdAt":now,"finishedAt":null,"runId":source["runId"],"nodeSnapshot":snapshot,"terminal":null,
        "mode":source["mode"],"reviewDependencies":dependencies,"incomingMessageId":message_id,"nativeInput":[{"type":"text","text":native_text,"text_elements":[]}]});
    let inherited = if input["reply_to"].is_string() {
        list(state, "messages")
            .iter()
            .find(|m| m["message_id"] == input["reply_to"])
            .and_then(|m| m.get("workContext"))
    } else {
        source.get("workContext")
    };
    let mut message = receipt.clone();
    if let Some(mut work) = input
        .get("work_context")
        .or(inherited)
        .filter(|c| c.is_object())
        .cloned()
    {
        work.as_object_mut().unwrap().remove("observed");
        let context =
            crate::items::capture_context(state, &work, input.get("work_context").is_none())
                .map_err(|e| invalid(&e))?;
        message["workContext"] = context.clone();
        task["workContext"] = context;
    }
    let attachments = crate::attachments::prepare(state, list(&input, "attachments"))
        .map_err(|e| invalid(&format!("附件准备失败：{e}")))?;
    task["nativeInput"]
        .as_array_mut()
        .unwrap()
        .extend(crate::attachments::native_inputs(state, &attachments).map_err(|e| invalid(&e))?);
    let message_fields = json!({"request":input,"fromNodeId":source_node,"fromName":source["nodeSnapshot"]["name"],"toNodeId":target_node,"toName":target["name"],
        "sourceTaskId":source["id"],"threadId":thread_id,"turnId":turn_id,"callId":call_id,"attachments":attachments,"edgeSnapshot":edge});
    message
        .as_object_mut()
        .unwrap()
        .extend(message_fields.as_object().unwrap().clone());
    let seq = list(state, "conversation")
        .iter()
        .filter_map(|entry| entry["seq"].as_u64())
        .max()
        .unwrap_or(0)
        + 1;
    let incoming = json!({"id":format!("input:{task_id}"),"seq":seq,"nodeId":target_node,"taskId":task_id,"threadId":null,"turnId":null,"itemId":null,
        "direction":"input","source":{"kind":"node","nodeId":source_node,"name":message["fromName"]},"messageId":message_id,"replyTo":input["reply_to"],
        "content":input["content"],"text":body,"createdAt":now,"status":status,"attachments":attachments});
    let sent = json!({"id":format!("sent:{message_id}"),"seq":seq+1,"nodeId":source_node,"taskId":source["id"],"threadId":thread_id,"turnId":turn_id,"itemId":null,
        "direction":"event","source":{"kind":"node","nodeId":source_node,"name":message["fromName"]},"messageId":message_id,"replyTo":input["reply_to"],
        "content":{"type":"messageSent","receipt":receipt,"toNodeId":target_node,"toName":target["name"],"reason":input["reason"]},
        "text":format!("发送至「{}」：{}",target["name"].as_str().unwrap_or(target_node),input["reason"].as_str().unwrap()),"createdAt":now,"status":"completed"});
    state["tasks"].as_array_mut().unwrap().push(task);
    state["messages"].as_array_mut().unwrap().push(message);
    state["conversation"]
        .as_array_mut()
        .unwrap()
        .extend([incoming, sent]);
    crate::workflow_state::update_status(state);
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Value {
        json!({"project":{"id":"project","mode":"codex","template":"custom","status":"running"},
            "nodes":[
                {"id":"source","name":"来源","instructions":"交流","status":"running","tools":["get_project_context","complete_task","get_delivery","read_history"],"skills":[],"plugins":[],"threads":{"codex":"source-thread"}},
                {"id":"target","name":"接收","instructions":"处理来信","status":"idle","tools":["get_project_context","complete_task"],"skills":[],"plugins":[],"threads":{"codex":"target-thread"}}
            ],
            "edges":[edge()],"tasks":[{"id":"source-task","nodeId":"source","status":"running","threadId":"source-thread","turnId":"source-turn","runId":"run","mode":"codex","terminal":null,
                "nodeSnapshot":{"id":"source","name":"来源快照","tools":["get_project_context","complete_task","get_delivery","read_history"]}}],
            "messages":[],"conversation":[],"activities":[],"handoffs":[],"reviewPolicy":{"checkpoints":[]},"humanReviews":[]})
    }

    fn edge() -> Value {
        json!({"id":"outgoing","sourceNodeId":"source","targetNodeId":"target","condition":"需要协作时","revision":1})
    }

    fn args(request: &str, content: Value) -> Value {
        json!({"request_id":request,"content":content,"reason":"需要接收方协作"})
    }

    fn send(state: &mut Value, args: &Value, call: &str) -> Result<Value, Value> {
        deliver(
            state,
            "source",
            &edge(),
            args,
            NativeCall::new("source-thread", "source-turn", call).unwrap(),
        )
    }

    #[test]
    fn result_call_ids_cannot_be_reused_for_a_prior_message() {
        let mut project = state();
        let request = args("first", json!("original"));
        let sent = send(&mut project, &request, "send").unwrap();
        let result = json!({"result":"done"});
        for id in ["finish", "retry-finish"] {
            let call = NativeCall::new("source-thread", "source-turn", id).unwrap();
            let receipt = complete(&mut project, "source", &result, call).unwrap();
            let before = project.clone();
            assert_eq!(
                send(&mut project, &request, id).unwrap_err()["code"],
                "REQUEST_CONFLICT"
            );
            assert_eq!(project, before);
            assert_eq!(
                complete(&mut project, "source", &result, call).unwrap(),
                receipt
            );
        }
        assert_eq!(send(&mut project, &request, "send").unwrap(), sent);
    }

    #[test]
    fn replay_compares_message_numbers_with_the_existing_javascript_semantics() {
        let mut state = state();
        let saved = send(
            &mut state,
            &args("numeric", json!({"points":[1,2,-3]})),
            "call",
        )
        .unwrap();
        let replay = serde_json::from_str(r#"{"points":[1.0,2e0,-3.0]}"#).unwrap();
        assert_eq!(
            send(&mut state, &args("numeric", replay), "another").unwrap(),
            saved
        );
        assert_eq!(
            send(
                &mut state,
                &args("numeric", json!({"points":[1.1,2,-3]})),
                "conflict"
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
    }

    #[test]
    fn accepted_edge_message_queues_original_json_without_ending_sender() {
        let mut state = state();
        let content = json!({"text":"  原文\n","nested":[false,0,null,""]});
        let receipt = send(&mut state, &args("request", content.clone()), "call").unwrap();
        assert_eq!(receipt["accepted"], true);
        assert_eq!(state["messages"][0]["message_id"], receipt["message_id"]);
        assert_eq!(state["messages"][0]["request"]["content"], content);
        assert_eq!(state["tasks"][1]["id"], receipt["target_task_id"]);
        assert_eq!(state["tasks"][1]["status"], "queued");
        assert_eq!(state["tasks"][1]["input"], content);
        assert_eq!(state["tasks"][1]["runId"], "run");
        assert_eq!(
            state["tasks"][1]["incomingMessageId"],
            receipt["message_id"]
        );
        assert_eq!(state["tasks"][1]["nativeInput"][0]["type"], "text");
        assert!(state["tasks"][1]["nativeInput"][0]["text"]
            .as_str()
            .unwrap()
            .contains("来源快照"));
        assert_eq!(state["conversation"][0]["content"], content);
        assert_eq!(
            state["conversation"][0]["source"],
            json!({"kind":"node","nodeId":"source","name":"来源快照"})
        );
        assert_eq!(state["conversation"][0]["messageId"], receipt["message_id"]);
        assert_eq!(state["conversation"][1]["content"]["type"], "messageSent");
        assert_eq!(state["conversation"][1]["content"]["receipt"], receipt);
        assert_eq!(state["tasks"][0]["status"], "running");
        assert!(state["tasks"][0]["terminal"].is_null());
    }

    #[test]
    fn committed_receipt_replays_after_restart_and_edge_edit_without_duplicate_work() {
        let mut state = state();
        let request = args("request", json!({"first":1,"second":[false,null]}));
        let receipt = send(&mut state, &request, "original-call").unwrap();
        state = serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();
        state["tasks"][0]["status"] = json!("completed");
        state["nodes"][0]["status"] = json!("completed");
        let mut edited = edge();
        edited["targetNodeId"] = json!("deleted-or-new-target");
        edited["revision"] = json!(2);
        let reordered = args("request", json!({"second":[false,null],"first":1}));
        assert_eq!(
            deliver(
                &mut state,
                "source",
                &edited,
                &reordered,
                NativeCall::new("source-thread", "source-turn", "replay-call").unwrap(),
            )
            .unwrap(),
            receipt
        );
        assert_eq!(state["tasks"].as_array().unwrap().len(), 2);
        assert_eq!(state["messages"].as_array().unwrap().len(), 1);
        assert_eq!(state["conversation"].as_array().unwrap().len(), 2);
        assert_eq!(state["messages"][0]["request"]["route"]["edge_revision"], 1);
        assert_eq!(
            state["messages"][0]["replayCalls"],
            json!([{"threadId":"source-thread","turnId":"source-turn","callId":"replay-call"}])
        );
        let before = state.clone();
        assert_eq!(
            send(
                &mut state,
                &args("different-request", json!("different")),
                "replay-call"
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        assert_eq!(state, before);
        let mut changed = request.clone();
        changed["reason"] = json!("其他理由");
        assert_eq!(
            send(&mut state, &changed, "new-call").unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        assert_eq!(state, before);
        edited["id"] = json!("another-edge");
        assert_eq!(
            deliver(
                &mut state,
                "source",
                &edited,
                &request,
                NativeCall::new("source-thread", "source-turn", "another-call").unwrap(),
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        assert_eq!(state, before);
        assert_eq!(
            send(&mut state, &request, "original-call").unwrap(),
            receipt
        );
        assert_eq!(state, before);
    }

    #[test]
    fn incoming_tasks_wait_behind_the_node_fifo_and_reuse_its_thread() {
        use std::collections::HashSet;
        let mut state = state();
        state["nodes"][1]["status"] = json!("paused");
        let first = send(
            &mut state,
            &args("first", json!("first message")),
            "first-call",
        )
        .unwrap()["target_task_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let second = send(
            &mut state,
            &args("second", json!("second message")),
            "second-call",
        )
        .unwrap()["target_task_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let admitted = HashSet::from([first.clone(), second.clone()]);
        assert_eq!(crate::workflow_state::next_task(&state, &admitted), None);
        state["nodes"][1]["status"] = json!("idle");
        assert_eq!(
            crate::workflow_state::next_task(&state, &HashSet::from([second.clone()])),
            None
        );
        assert_eq!(
            crate::workflow_state::next_task(&state, &admitted),
            Some(first.clone())
        );
        crate::workflow_state::begin(&mut state, &first).unwrap();
        assert_eq!(state["tasks"][1]["threadId"], "target-thread");
        assert_eq!(crate::workflow_state::next_task(&state, &admitted), None);
        state["tasks"][1]["status"] = json!("completed");
        state["nodes"][1]["status"] = json!("completed");
        assert_eq!(
            crate::workflow_state::next_task(&state, &admitted),
            Some(second)
        );
    }

    #[test]
    fn blocked_completion_preserves_result_waits_for_native_ack_and_replays() {
        let mut state = state();
        let args = json!({"result":{"evidence":[false,null],"text":"原始结果"},"blocked":true,"reason":"需要用户补充事实"});
        let receipt = complete(
            &mut state,
            "source",
            &args,
            NativeCall::new("source-thread", "source-turn", "complete-call").unwrap(),
        )
        .unwrap();
        assert_eq!(
            receipt,
            json!({"accepted":true,"handoffId":null,"status":"waiting_source","taskId":"source-task"})
        );
        assert_eq!(state["tasks"][0]["status"], "running");
        assert_eq!(state["tasks"][0]["result"], args["result"]);
        assert_eq!(state["tasks"][0]["terminal"]["kind"], "blocked");
        assert_eq!(state["tasks"][0]["terminal"]["turnId"], "source-turn");
        assert_eq!(
            send(
                &mut state,
                &super::tests::args("late", json!("late")),
                "late-call"
            )
            .unwrap_err()["code"],
            "SOURCE_NOT_ACTIVE"
        );
        assert!(crate::workflow_state::notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"source-thread","turn":{"id":"source-turn","status":"completed","items":[{"id":"assistant","type":"agentMessage","text":"后续普通输出"}]}})
        ));
        assert_eq!(state["tasks"][0]["status"], "completed");
        assert_eq!(state["tasks"][0]["result"], args["result"]);
        assert_eq!(state["nodes"][0]["status"], "blocked");
        assert_eq!(
            complete(
                &mut state,
                "source",
                &args,
                NativeCall::new("source-thread", "source-turn", "retry-call").unwrap(),
            )
            .unwrap(),
            receipt
        );
        let before = state.clone();
        assert_eq!(
            complete(
                &mut state,
                "source",
                &json!({"result":"different"}),
                NativeCall::new("source-thread", "source-turn", "new-call").unwrap(),
            )
            .unwrap_err()["code"],
            "REQUEST_CONFLICT"
        );
        assert_eq!(state, before);
    }

    #[test]
    fn native_user_message_keeps_received_message_json_and_source_history() {
        let mut state = state();
        let content = json!({"原文":[null,false,0,"  内容\n"],"version":1});
        let receipt = send(&mut state, &args("request", content.clone()), "call").unwrap();
        let task = receipt["target_task_id"].as_str().unwrap();
        crate::workflow_state::begin(&mut state, task).unwrap();
        crate::workflow_state::bind_turn(&mut state, task, "receiving-turn").unwrap();
        let native = json!({"id":"user-item","type":"userMessage","content":[{"type":"inputText","text":"原生包裹的提示词"}]});
        assert!(crate::workflow_state::notification(
            &mut state,
            "item/completed",
            &json!({"threadId":"target-thread","turnId":"receiving-turn","item":native})
        ));
        assert_eq!(state["conversation"][0]["content"], content);
        assert_eq!(
            state["conversation"][0]["text"],
            serde_json::to_string_pretty(&content).unwrap()
        );
        assert_eq!(state["conversation"][0]["source"]["nodeId"], "source");
        assert_eq!(state["conversation"][0]["rawItem"], native);
        assert_eq!(state["conversation"][0]["nativeRole"], "user");
        assert_eq!(state["messages"][0]["request"]["content"], content);
    }

    #[test]
    fn failed_native_completion_after_terminal_result_requires_reconciliation() {
        for native_status in ["failed", "interrupted"] {
            let mut state = state();
            complete(
                &mut state,
                "source",
                &json!({"result":false}),
                NativeCall::new("source-thread", "source-turn", "complete-call").unwrap(),
            )
            .unwrap();
            state["stopRequested"] = json!(native_status == "interrupted");
            assert!(crate::workflow_state::notification(
                &mut state,
                "turn/completed",
                &json!({"threadId":"source-thread","turn":{"id":"source-turn","status":native_status,"error":{"message":"native did not confirm completion"}}})
            ));
            assert_eq!(state["tasks"][0]["status"], "needs_reconciliation");
            assert_eq!(state["tasks"][0]["result"], false);
            assert_eq!(state["nodes"][0]["status"], "blocked");
        }
    }

    #[test]
    fn replies_are_explicit_and_only_return_to_the_original_sender() {
        let mut state = state();
        let first = send(&mut state, &args("request", json!("question")), "call").unwrap();
        let original_id = first["message_id"].as_str().unwrap();
        let target_task = first["target_task_id"].as_str().unwrap();
        crate::workflow_state::begin(&mut state, target_task).unwrap();
        crate::workflow_state::bind_turn(&mut state, target_task, "target-turn").unwrap();
        let mut reply = args("reply", json!({"answer":true}));
        reply["reply_to"] = json!(original_id);
        let reverse = json!({"id":"reverse","sourceNodeId":"target","targetNodeId":"source","condition":"回复来源","revision":1});
        let result = deliver(
            &mut state,
            "target",
            &reverse,
            &reply,
            NativeCall::new("target-thread", "target-turn", "reply-call").unwrap(),
        )
        .unwrap();
        assert_eq!(state["messages"][1]["request"]["reply_to"], original_id);
        assert_eq!(
            state["messages"][1]["target_task_id"],
            result["target_task_id"]
        );
        assert_eq!(state["tasks"][2]["nodeId"], "source");
        assert_eq!(state["tasks"][2]["runId"], "run");
        assert_eq!(state["conversation"][2]["replyTo"], original_id);
        let before = state.clone();
        reply["request_id"] = json!("wrong-direction");
        assert_eq!(
            send(&mut state, &reply, "wrong-call").unwrap_err()["code"],
            "INVALID_REPLY"
        );
        assert_eq!(state, before);
        reply["reply_to"] = json!("nonexistent-message");
        assert_eq!(
            deliver(
                &mut state,
                "target",
                &reverse,
                &reply,
                NativeCall::new("target-thread", "target-turn", "missing-call").unwrap(),
            )
            .unwrap_err()["code"],
            "INVALID_REPLY"
        );
        assert_eq!(state, before);
    }

    #[test]
    fn review_dependencies_gate_dispatch_without_rejecting_message_acceptance() {
        use std::collections::HashSet;
        let mut state = state();
        state["reviewPolicy"]["checkpoints"] =
            json!([{"id":"check","revision":1,"requiredForNodeIds":["target"],"dependsOn":[]}]);
        state["humanReviews"] = json!([{"id":"review","checkpointId":"check","checkpointRevision":1,"version":1,"status":"pending","bundleHash":"hash","upstreamDependencies":[]}]);
        let receipt = send(&mut state, &args("request", json!("review gated")), "call").unwrap();
        let task_id = receipt["target_task_id"].as_str().unwrap().to_owned();
        assert_eq!(state["tasks"][1]["status"], "waiting_review");
        assert_eq!(
            crate::workflow_state::next_task(&state, &HashSet::from([task_id.clone()])),
            None
        );
        state["humanReviews"][0]["status"] = json!("approved");
        state["humanReviews"][0]["decision"] =
            json!({"decision":"approved","reviewId":"review","version":1,"bundleHash":"hash"});
        assert_eq!(
            crate::workflow_state::next_task(&state, &HashSet::from([task_id.clone()])),
            Some(task_id)
        );
    }

    #[test]
    fn all_json_shapes_and_zero_normalization_preserve_the_message_value() {
        for content in [
            Value::Null,
            json!(false),
            json!(0),
            json!(""),
            json!([]),
            json!({}),
            json!([1, false, null, ""]),
        ] {
            let mut state = state();
            send(&mut state, &args("request", content.clone()), "call").unwrap();
            assert_eq!(state["tasks"][1]["input"], content);
            assert_eq!(state["conversation"][0]["content"], content);
        }
        let mut state = state();
        let negative_zero = serde_json::from_str::<Value>(r#"{"x":-0.0,"list":[-0]}"#).unwrap();
        let receipt = send(&mut state, &args("zero", negative_zero), "call").unwrap();
        assert_eq!(
            state["messages"][0]["request"]["content"],
            json!({"x":0,"list":[0]})
        );
        assert_eq!(
            send(
                &mut state,
                &args("zero", json!({"x":0,"list":[0]})),
                "replay"
            )
            .unwrap(),
            receipt
        );
    }

    #[test]
    fn delivery_keeps_a_fixed_attachment_and_the_observed_issue_across_replay() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join(".runtime/verification")
            .join(crate::registration::id().unwrap());
        crate::paths::check_root(&root).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let mut state = state();
        state["project"]["root"] = json!(root);
        state["management"] = json!({"items":[{"id":"issue","kind":"issue","revision":2,"title":"work","comments":[]}],"events":[],"receipts":[],"revision":3});
        state["tasks"][0]["workContext"] =
            json!({"primary_issue_id":"issue","references":[],"observed":[]});
        std::fs::write(root.join("evidence.png"), b"original").unwrap();
        let mut request = args("evidence", json!("look"));
        request["attachments"] = json!([{"path":"evidence.png"}]);
        let receipt = send(&mut state, &request, "call").unwrap();
        let file = &state["messages"][0]["attachments"][0];
        let path = root.join(file["relativePath"].as_str().unwrap());
        assert_eq!(file["size"], 8);
        assert_eq!(state["tasks"][1]["nativeInput"][2]["type"], "localImage");
        assert_eq!(
            state["tasks"][1]["workContext"]["observed"][0]["revision"],
            2
        );
        assert_eq!(
            state["messages"][0]["workContext"],
            state["tasks"][1]["workContext"]
        );
        crate::workflow_state::validate_task(&state, receipt["target_task_id"].as_str().unwrap())
            .unwrap();
        std::fs::write(root.join("evidence.png"), b"changed").unwrap();
        assert_eq!(send(&mut state, &request, "call").unwrap(), receipt);
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        std::fs::write(path, b"tampered").unwrap();
        assert!(crate::workflow_state::validate_task(
            &state,
            receipt["target_task_id"].as_str().unwrap()
        )
        .is_err());
    }

    #[test]
    fn unsupported_or_invalid_message_arguments_fail_before_mutation() {
        let valid = args("request", json!("content"));
        for (field, value) in [
            ("request_id", json!("bad.id")),
            ("reason", json!(" ")),
            ("reason", json!("has\0nul")),
            ("attachments", json!([{"path":"file.txt"}])),
            ("attachments", Value::Null),
            ("work_context", json!({"unexpected":true})),
            ("to_node_id", json!("forged")),
            ("route", json!({"edge_id":"other","edge_revision":2})),
            ("fromNodeId", json!("forged")),
            ("reply_to", json!("bad.id")),
        ] {
            let mut state = state();
            let before = state.clone();
            let mut input = valid.clone();
            input[field] = value;
            assert_eq!(
                send(&mut state, &input, "call").unwrap_err()["code"],
                -32602,
                "{field}"
            );
            assert_eq!(state, before, "{field}");
        }
        let mut state = state();
        let before = state.clone();
        let mut input = valid;
        input.as_object_mut().unwrap().remove("content");
        assert_eq!(
            send(&mut state, &input, "call").unwrap_err()["code"],
            -32602
        );
        assert_eq!(state, before);
    }

    #[test]
    fn only_the_live_source_execution_can_submit_new_writes() {
        for (field, value) in [
            ("status", json!("completed")),
            ("pauseRequested", json!(true)),
            ("stopRequested", json!(true)),
            ("terminal", json!({"kind":"complete"})),
        ] {
            let mut state = state();
            state["tasks"][0][field] = value;
            let before = state.clone();
            assert_eq!(
                send(&mut state, &args("request", json!(null)), "call").unwrap_err()["code"],
                "SOURCE_NOT_ACTIVE",
                "{field}"
            );
            assert_eq!(state, before);
        }
        let mut state = state();
        let request = args("request", json!(false));
        let receipt = send(&mut state, &request, "call").unwrap();
        state["tasks"][0]["previousTurnIds"] = json!(["source-turn"]);
        state["tasks"][0]["turnId"] = json!("resumed-turn");
        assert_eq!(
            send(&mut state, &request, "old-turn-replay").unwrap(),
            receipt
        );
        let before = state.clone();
        assert_eq!(
            send(&mut state, &args("new-request", json!(false)), "new-call").unwrap_err()["code"],
            "SOURCE_NOT_ACTIVE"
        );
        assert_eq!(state, before);
        assert_eq!(
            deliver(
                &mut state,
                "source",
                &edge(),
                &request,
                NativeCall::new("forged-thread", "resumed-turn", "call").unwrap(),
            )
            .unwrap_err()["code"],
            "PERMISSION_DENIED"
        );
        assert_eq!(state, before);
        let mut wrong_edge = edge();
        wrong_edge["sourceNodeId"] = json!("target");
        assert_eq!(
            deliver(
                &mut state,
                "source",
                &wrong_edge,
                &request,
                NativeCall::new("source-thread", "resumed-turn", "call").unwrap(),
            )
            .unwrap_err()["code"],
            "PERMISSION_DENIED"
        );
        assert_eq!(state, before);
    }
}
