use serde_json::{json, Value};
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub fn application(envelope: &Value) -> Result<&str, String> {
    let id = envelope["id"]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or("Invalid command ID")?;
    let command = envelope
        .get("command")
        .and_then(Value::as_object)
        .ok_or("Invalid engine command")?;
    static FIELDS: std::sync::OnceLock<std::collections::HashMap<String, Vec<String>>> =
        std::sync::OnceLock::new();
    let commands = FIELDS.get_or_init(|| {
        serde_json::from_str(include_str!("../command-fields.json"))
            .expect("workbench command contract")
    });
    let name = command
        .get("type")
        .and_then(Value::as_str)
        .ok_or("Invalid command type")?;
    let fields = commands.get(name).ok_or("Unknown workbench command")?;
    if envelope.as_object().is_none_or(|fields| fields.len() != 2)
        || command.keys().any(|key| !fields.contains(key))
        || command
            .get("projectId")
            .is_some_and(|value| !value.is_string())
        || ["sessionId", "issueId", "mode", "instruction", "agent"]
            .iter()
            .any(|key| command.get(*key).is_some_and(|value| !value.is_string()))
        || command
            .get("executable")
            .is_some_and(|value| !value.is_null() && !value.is_string())
        || name == "send_message" && command.get("input").is_some_and(|value| !value.is_array())
        || command
            .get("work_context")
            .is_some_and(|value| !value.is_object())
        || command
            .get("background")
            .is_some_and(|value| !value.is_boolean())
    {
        return Err("Invalid workbench command fields".into());
    }
    Ok(id)
}

pub fn channel(name: &str, input: Value) -> Result<Value, String> {
    if !matches!(
        name,
        "canvases" | "documentMedia" | "comfyWorkspace" | "comfyProviders"
    ) || !input.is_object()
    {
        return Err("工作台存储请求格式不正确。".into());
    }
    // Only the native host supplies the outer request, including its identity.
    Ok(json!({"id":format!("workbench-{name}"),(name):input}))
}
pub fn feed(mut cursor: Value) -> Result<Value, String> {
    if !cursor.as_object().is_some_and(|fields| {
        fields.iter().all(|(key, value)| {
            matches!(key.as_str(), "generation" | "revision")
                && value.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
        })
    }) {
        return Err("信息流更新版本不正确。".into());
    }
    cursor["id"] = json!("workbench-feed");
    cursor["subscribeFeed"] = Value::Bool(true);
    Ok(cursor)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn engine_channels_never_accept_raw_protocol_messages() {
        for (name, input) in [
            ("canvases", json!({"operation":"list"})),
            (
                "documentMedia",
                json!({"operation":"read","source":{"kind":"notes"},"href":"test"}),
            ),
            ("comfyWorkspace", json!({"type":"versions","projectId":"p"})),
            ("comfyProviders", json!({"op":"list","projectId":"p"})),
        ] {
            let output = channel(name, input.clone()).unwrap();
            assert_eq!(output[name], input);
            assert_eq!(output.as_object().unwrap().len(), 2);
            assert!(output["id"].is_string());
        }
        for name in [
            "token",
            "envelope",
            "comfyMaintenance",
            "comfyGuest",
            "comfyReply",
            "subscribeComfy",
        ] {
            assert!(channel(name, json!({})).is_err());
        }
        let request = feed(json!({"generation":22,"revision":73})).unwrap();
        assert_eq!(request["subscribeFeed"], true);
        assert_eq!(request["revision"], 73);
        for input in [
            json!(null),
            json!({"generation":-1}),
            json!({"revision":1.5}),
            json!({"token":"x"}),
            json!({"projectId":"p"}),
        ] {
            assert!(feed(input).is_err());
        }
    }
    #[test]
    fn application_uses_the_full_contract_and_keeps_other_protocols_private() {
        let table: Value = serde_json::from_str(include_str!("../command-fields.json")).unwrap();
        for name in table.as_object().unwrap().keys() {
            let input = json!({"id":"unchanged","command":{"type":name}});
            assert_eq!(application(&input).unwrap(), "unchanged", "{name}");
        }
        for name in [
            "comfyMaintenance",
            "comfyGuest",
            "token",
            "subscribe",
            "engine_command",
        ] {
            assert!(application(&json!({"id":"x","command":{"type":name}})).is_err());
        }
        assert!(application(
            &json!({"id":"x","command":{"type":"update_note","input":{"title":"新笔记"}}})
        )
        .is_ok());
        assert!(
            application(&json!({"id":"x","command":{"type":"snapshot","token":"unexpected"}}))
                .is_err()
        );
        assert!(
            application(&json!({"id":"x","command":{"type":"send_message","input":{}}})).is_err()
        );
        assert!(
            application(&json!({"id":"x","command":{"type":"snapshot"},"comfyGuest":{}})).is_err()
        );
    }
    #[test]
    fn workbench_protocol_accepts_session_commands_and_rejects_retired_workflow_commands() {
        assert!(application(&json!({"id":"cmd-1","command":{"type":"stop_session","projectId":"p1","sessionId":"s1"}})).is_ok());
        assert!(application(&json!({"id":"cmd-2","command":{"type":"send_message","projectId":"p1","issueId":"i1","mode":"codex","input":[]}})).is_ok());
        assert!(application(&json!({"id":"cmd-3","command":{"type":"send_message","projectId":"p1","sessionId":"s1","mode":"codex","input":[]}})).is_ok());
        assert!(application(&json!({"id":"cmd-4","command":{"type":"start","projectId":"p1","issueId":"i1","mode":"codex","instruction":"Go"}})).is_ok());
        assert!(application(&json!({"id":"cmd-5","command":{"type":"save_session","projectId":"p1","session":{"name":"Chat"}}})).is_ok());
        assert!(application(&json!({"id":"cmd-6","command":{"type":"delete_session","projectId":"p1","sessionId":"s1"}})).is_ok());
        assert!(application(&json!({"id":"cmd-7","command":{"type":"pause_session","projectId":"p1","sessionId":"s1"}})).is_ok());
        assert!(application(&json!({"id":"cmd-8","command":{"type":"resume_session","projectId":"p1","sessionId":"s1"}})).is_ok());
        assert!(application(&json!({"id":"cmd-9","command":{"type":"steer_session_message","projectId":"p1","sessionId":"s1","taskId":"t2","activeTaskId":"t1","expectedTurnId":"turn-1"}})).is_ok());
        assert!(application(&json!({"id":"cmd-10","command":{"type":"reset_sessions","projectId":"p1","confirmed":true}})).is_ok());
        assert!(application(
            &json!({"id":"cmd-11","command":{"type":"catalog","projectId":"p1","sessionId":"s1"}})
        )
        .is_ok());
        assert!(application(&json!({"id":"cmd-12","command":{"type":"read_history","projectId":"p1","sessionId":"s1"}})).is_ok());

        for invalid in [
            json!({"id":"bad-1","command":{"type":"stop_session","projectId":"p1","sessionId":123}}),
            json!({"id":"bad-2","command":{"type":"send_message","projectId":"p1","issueId":456,"mode":"codex","input":[]}}),
            json!({"id":"bad-3","command":{"type":"send_message","projectId":"p1","nodeId":"n1","mode":"codex","input":[]}}),
            json!({"id":"bad-4","command":{"type":"catalog","projectId":"p1","nodeId":"n1"}}),
            json!({"id":"bad-5","command":{"type":"read_history","projectId":"p1","nodeId":"n1"}}),
            json!({"id":"bad-6","command":{"type":"create_project","name":"Demo","root":"G:\\demo","goal":"retired"}}),
        ] {
            assert!(
                application(&invalid).is_err(),
                "expected error for {invalid}"
            );
        }

        for retired in [
            "save_edge",
            "save_edge_layout",
            "delete_edge",
            "save_node",
            "delete_node",
            "move_node",
            "move_nodes",
            "save_group",
            "delete_group",
            "save_review_policy",
            "template_setup",
            "configure_template",
            "reset_workflow",
            "pause",
            "resume",
            "stop",
            "pause_node",
            "resume_node",
            "steer_node_message",
            "create_demo",
        ] {
            assert!(
                application(&json!({"id":"cmd-x","command":{"type":retired,"projectId":"p1"}}))
                    .is_err(),
                "retired command {retired} must be rejected"
            );
        }
    }
}
