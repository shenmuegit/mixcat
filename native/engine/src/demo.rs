use crate::{
    delivery::{self, NativeCall},
    workflow_state,
};
use serde_json::{json, Value};

fn list<'a>(value: &'a Value, field: &str) -> &'a [Value] {
    value[field].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn id(prefix: &str) -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(format!(
        "{prefix}{}",
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ))
}

fn message(
    state: &mut Value,
    thread: &str,
    turn: &str,
    text: &str,
    phase: &str,
    items: &mut Vec<Value>,
) -> Result<(), String> {
    let item = json!({"type":"agentMessage","id":id("demo-message-")?,"text":text,"phase":phase,"memoryCitation":null,"delivery":null,"questions":null});
    workflow_state::notification(
        state,
        "item/agentMessage/delta",
        &json!({"threadId":thread,"turnId":turn,"itemId":item["id"],"delta":text}),
    );
    workflow_state::notification(
        state,
        "item/completed",
        &json!({"threadId":thread,"turnId":turn,"item":item}),
    );
    items.push(item);
    Ok(())
}

fn send(
    state: &mut Value,
    task: &Value,
    thread: &str,
    turn: &str,
    target: &str,
    content: Value,
    reason: &str,
) -> Result<(), String> {
    let source = task["nodeId"].as_str().ok_or("演练来源节点不存在。")?;
    let edge = list(state, "edges")
        .iter()
        .find(|edge| edge["sourceNodeId"] == source && edge["targetNodeId"] == target)
        .cloned()
        .ok_or_else(|| format!("演练节点到 {target} 没有条件边。"))?;
    let request = id("")?;
    let call_id = id("demo-call-")?;
    let call = NativeCall::new(thread, turn, &call_id).ok_or("演练调用缺少会话标识。")?;
    delivery::deliver(
        state,
        source,
        &edge,
        &json!({"request_id":request,"content":content,"reason":reason}),
        call,
    )
    .map_err(|error| {
        error["message"]
            .as_str()
            .unwrap_or("Demo MCP tool failed.")
            .to_owned()
    })?;
    Ok(())
}

pub fn execute(state: &mut Value, task_id: &str) -> Result<(), String> {
    let task = list(state, "tasks")
        .iter()
        .find(|task| task["id"] == task_id)
        .cloned()
        .ok_or("演练任务不存在。")?;
    if task["status"] != "running" || !task["turnId"].is_null() || task["mode"] != "demo" {
        return Err("演练只可执行已经开始且尚未绑定轮次的演练任务。".into());
    }
    let thread = match task["threadId"].as_str() {
        Some(thread) => thread.to_owned(),
        None => id("demo-thread-")?,
    };
    let turn = id("demo-turn-")?;
    workflow_state::bind_thread(state, task_id, &thread)?;
    workflow_state::bind_turn(state, task_id, &turn)?;
    workflow_state::notification(
        state,
        "turn/started",
        &json!({"threadId":thread,"turn":{"id":turn,"status":"inProgress","items":[]}}),
    );
    let mut items = Vec::new();
    let result = (|| {
        message(
            state,
            &thread,
            &turn,
            "确定性演练：读取项目任务并执行预设流程，不调用模型。",
            "commentary",
            &mut items,
        )?;
        if !list(&task["nodeSnapshot"], "tools")
            .iter()
            .any(|tool| tool == "get_project_context")
        {
            return Err("演练节点没有 get_project_context 工具权限。".into());
        }
        if task["nodeId"] == "plan" {
            send(
                state,
                &task,
                &thread,
                &turn,
                "implement",
                json!({"summary":format!("任务：{}。步骤：整理发布清单、独立审查、根据反馈修订。",task["instruction"].as_str().unwrap_or("完成演练"))}),
                "规划已准备好，需要实现节点形成清单。",
            )?;
            message(
                state,
                &thread,
                &turn,
                "演练规划已通过条件边交给实现节点。",
                "final_answer",
                &mut items,
            )?;
        } else if task["nodeId"] == "implement" {
            let revised = task["input"]["verdict"] == "changes_requested";
            let summary = if revised {
                "发布清单：验证构建、备份数据、部署新版本、检查健康状态；失败时回滚到备份版本并恢复数据。"
            } else {
                "发布清单：验证构建、备份数据、部署新版本、检查健康状态。"
            };
            send(
                state,
                &task,
                &thread,
                &turn,
                "review",
                json!({"summary":summary}),
                if revised {
                    "已按审查反馈补充恢复步骤，请复审。"
                } else {
                    "初稿完成，需要独立审查。"
                },
            )?;
            message(
                state,
                &thread,
                &turn,
                if revised {
                    "演练已按反馈补充回滚步骤，提交复审。"
                } else {
                    "演练已提交清单初稿，等待审查。"
                },
                "final_answer",
                &mut items,
            )?;
        } else if task["nodeId"] == "review" {
            let has_rollback = task["input"]["summary"]
                .as_str()
                .is_some_and(|summary| summary.contains("回滚"));
            if has_rollback {
                if !list(&task["nodeSnapshot"], "tools")
                    .iter()
                    .any(|tool| tool == "complete_task")
                {
                    return Err("演练节点没有 complete_task 工具权限。".into());
                }
                let call_id = id("demo-call-")?;
                delivery::complete(
                    state,
                    "review",
                    &json!({"result":{"summary":"通过","verdict":"approved"}}),
                    NativeCall::new(&thread, &turn, &call_id).unwrap(),
                )
                .map_err(|error| {
                    error["message"]
                        .as_str()
                        .unwrap_or("Demo MCP tool failed.")
                        .to_owned()
                })?;
                message(
                    state,
                    &thread,
                    &turn,
                    "演练复审通过：清单包含回滚步骤，流程完成。",
                    "final_answer",
                    &mut items,
                )?;
            } else {
                send(
                    state,
                    &task,
                    &thread,
                    &turn,
                    "implement",
                    json!({"summary":"缺少回滚","verdict":"changes_requested"}),
                    "清单缺少失败后的恢复步骤。",
                )?;
                message(
                    state,
                    &thread,
                    &turn,
                    "演练审查发现缺少回滚步骤，已提交返工请求。",
                    "final_answer",
                    &mut items,
                )?;
            }
        } else {
            return Err(
                "Deterministic demo only supports the plan, implement, and review nodes.".into(),
            );
        }
        Ok::<(), String>(())
    })();
    let error = result.as_ref().err().map(|message|json!({"message":message,"codexErrorInfo":null,"additionalDetails":null,"misalignment":null}));
    workflow_state::notification(
        state,
        "turn/completed",
        &json!({"threadId":thread,"turn":{"id":turn,"status":if result.is_ok(){"completed"}else{"failed"},"items":items,"error":error}}),
    );
    // Script failures belong to the recorded Turn and must be committed with its history.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn project() -> Value {
        let templates: Value =
            serde_json::from_str(include_str!("../project-templates.json")).unwrap();
        let mut state = templates["demo"].clone();
        state["project"] = json!({"id":"demo-project","root":"G:\\code\\mixcat","name":"Demo","mode":"demo","template":"demo","status":"running"});
        for field in [
            "tasks",
            "conversation",
            "messages",
            "humanReviews",
            "activities",
            "handoffs",
            "archivedNodes",
            "workflowReceipts",
        ] {
            state[field] = json!([]);
        }
        state["stopRequested"] = json!(false);
        let mut snapshot = state["nodes"][0].clone();
        snapshot.as_object_mut().unwrap().remove("threads");
        snapshot.as_object_mut().unwrap().remove("status");
        state["nodes"][0]["status"] = json!("starting");
        state["tasks"] = json!([{"id":"plan-task","nodeId":"plan","instruction":"release checklist","input":null,"status":"running","threadId":null,"turnId":null,
            "runId":"demo-run","mode":"demo","terminal":null,"attempt":1,"nodeSnapshot":snapshot,"reviewDependencies":[],"result":null,"error":null}]);
        state
    }

    #[test]
    fn planning_turn_binds_demo_identifiers_and_delivers_a_durable_message_receipt() {
        let mut state = project();
        execute(&mut state, "plan-task").unwrap();
        let task = &state["tasks"][0];
        assert_eq!(task["status"], "completed");
        assert!(task["threadId"]
            .as_str()
            .unwrap()
            .starts_with("demo-thread-"));
        assert!(task["turnId"].as_str().unwrap().starts_with("demo-turn-"));
        assert_eq!(state["messages"].as_array().unwrap().len(), 1);
        assert_eq!(state["messages"][0]["fromNodeId"], "plan");
        assert_eq!(state["messages"][0]["toNodeId"], "implement");
        assert!(state["messages"][0]["request"]["content"]["summary"]
            .as_str()
            .unwrap()
            .contains("release checklist"));
        assert_eq!(
            state["tasks"][1]["id"],
            state["messages"][0]["target_task_id"]
        );
        assert!(state["conversation"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["content"]["type"] == "messageSent"
                && entry["content"]["receipt"]["accepted"] == true));
        assert!(task["result"].as_str().unwrap().contains("演练规划"));
    }

    #[test]
    fn configured_demo_runs_the_same_five_turn_review_and_revision_flow() {
        let mut state = project();
        for index in 0..5 {
            let task_id = state["tasks"][index]["id"].as_str().unwrap().to_owned();
            if index > 0 {
                workflow_state::begin(&mut state, &task_id).unwrap();
            }
            execute(&mut state, &task_id).unwrap();
        }
        assert_eq!(
            state["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|task| task["nodeId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["plan", "implement", "review", "implement", "review"]
        );
        assert!(state["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|task| task["status"] == "completed" && task["mode"] == "demo"));
        assert_eq!(state["messages"].as_array().unwrap().len(), 4);
        assert_eq!(state["handoffs"], json!([]));
        assert_eq!(
            state["messages"][2]["request"]["content"]["verdict"],
            "changes_requested"
        );
        assert!(state["messages"][3]["request"]["content"]["summary"]
            .as_str()
            .unwrap()
            .contains("回滚"));
        assert_eq!(
            state["tasks"][4]["result"],
            json!({"summary":"通过","verdict":"approved"})
        );
        assert_eq!(state["tasks"][4]["terminal"]["kind"], "complete");
        assert_eq!(state["tasks"][1]["threadId"], state["tasks"][3]["threadId"]);
        assert_ne!(state["tasks"][1]["turnId"], state["tasks"][3]["turnId"]);
        assert_eq!(state["tasks"][2]["threadId"], state["tasks"][4]["threadId"]);
        let final_output = state["conversation"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| {
                entry["taskId"] == state["tasks"][4]["id"]
                    && entry["rawItem"]["phase"] == "final_answer"
            })
            .unwrap();
        assert!(final_output["text"]
            .as_str()
            .unwrap()
            .contains("演练复审通过"));
        assert_eq!(state["project"]["status"], "completed");
    }

    #[test]
    fn a_scripted_tool_error_finishes_the_recorded_demo_turn_as_failed() {
        let mut state = project();
        state["edges"] = json!([]);
        execute(&mut state, "plan-task").unwrap();
        assert_eq!(state["tasks"][0]["status"], "failed");
        assert!(state["tasks"][0]["error"]
            .as_str()
            .unwrap()
            .contains("implement 没有条件边"));
        assert!(state["tasks"][0]["threadId"]
            .as_str()
            .unwrap()
            .starts_with("demo-thread-"));
        assert!(state["tasks"][0]["turnId"]
            .as_str()
            .unwrap()
            .starts_with("demo-turn-"));
        assert_eq!(state["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(state["messages"], json!([]));
        assert!(state["conversation"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["rawItem"]["type"] == "agentMessage"
                && entry["rawItem"]["phase"] == "commentary"));
        let before = state.clone();
        assert!(execute(&mut state, "plan-task").is_err());
        assert_eq!(state, before);
    }

    #[test]
    fn a_human_answer_continuation_resumes_its_original_demo_thread() {
        let mut state = project();
        workflow_state::bind_thread(&mut state, "plan-task", "demo-thread-original").unwrap();
        workflow_state::bind_turn(&mut state, "plan-task", "demo-turn-question").unwrap();
        crate::reviews::tool(
            &mut state,
            "plan",
            "request_review",
            &json!({"request_id":"question","title":"Continue?","content":"release checklist"}),
            "demo-thread-original",
            "demo-turn-question",
            "demo-call-question",
        )
        .unwrap();
        workflow_state::notification(
            &mut state,
            "turn/completed",
            &json!({"threadId":"demo-thread-original","turn":{"id":"demo-turn-question","status":"completed","items":[],"error":null}}),
        );
        let review = state["humanReviews"][0].clone();
        crate::reviews::edit(&mut state,&json!({"type":"decide_review","reviewId":review["id"],"version":review["version"],"bundleHash":review["bundleHash"],"decision":"approved","comment":"  continue\nexact answer  "}),"demo-answer").unwrap();
        let continuation = state["humanReviews"][0]["decision"]["continuationTaskId"]
            .as_str()
            .unwrap()
            .to_owned();
        state["nodes"][0]["threads"]["demo"] = json!("demo-thread-newer");
        workflow_state::begin(&mut state, &continuation).unwrap();
        execute(&mut state, &continuation).unwrap();
        let task = state["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|task| task["id"] == continuation)
            .unwrap();
        assert_eq!(task["threadId"], "demo-thread-original");
        assert_eq!(task["mode"], "demo");
        assert_eq!(task["status"], "completed");
        assert_eq!(
            state["humanReviews"][0]["decision"]["comment"],
            "  continue\nexact answer  "
        );
        assert_eq!(state["messages"][0]["threadId"], "demo-thread-original");
        assert_eq!(state["tasks"][2]["mode"], "demo");
    }
}
