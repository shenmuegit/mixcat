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
        || ["nodeId", "mode", "instruction", "agent"]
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
}
