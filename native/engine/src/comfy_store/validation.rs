use mixcat_engine::store::javascript_json;
use serde_json::Value;

pub fn bounded(value: &Value) -> Result<(), String> {
    if javascript_json(value, false).len() > 8 * 1024 * 1024 {
        return Err("Comfy 消息大小超过 8 MiB 或格式不正确。".into());
    }
    Ok(())
}
pub fn object(value: &Value) -> Result<(), String> {
    value
        .as_object()
        .map(|_| ())
        .ok_or_else(|| "Comfy 消息格式不正确。".into())
}
pub fn text(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|value| {
            !crate::session_model::js_trim(value).is_empty()
                && value.encode_utf16().count() <= 1000
                && !value.contains('\0')
        })
        .ok_or_else(|| "Comfy 标识格式不正确。".into())
}
fn uuid(value: &Value) -> bool {
    let Some(value) = value.as_str() else {
        return false;
    };
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}
pub fn validate_prompt(value: &Value) -> Result<(), String> {
    bounded(value)?;
    object(value)?;
    object(&value["prompt"])?;
    object(&value["extra_data"])?;
    object(&value["extra_data"]["extra_pnginfo"])?;
    object(&value["extra_data"]["extra_pnginfo"]["workflow"])?;
    if value.as_object().unwrap().keys().any(|key| {
        ![
            "client_id",
            "prompt",
            "prompt_id",
            "number",
            "front",
            "partial_execution_targets",
            "extra_data",
        ]
        .contains(&key.as_str())
    }) || value["extra_data"].as_object().unwrap().keys().any(|key| {
        !["comfy_usage_source", "extra_pnginfo", "preview_method"].contains(&key.as_str())
    }) || value["extra_data"]["extra_pnginfo"]
        .as_object()
        .unwrap()
        .keys()
        .any(|key| key != "workflow")
        || value["extra_data"]["comfy_usage_source"] != "comfyui-frontend"
        || !value["client_id"]
            .as_str()
            .is_some_and(|value| value.encode_utf16().count() <= 1000)
        || value.get("number").is_some_and(|value| !value.is_number())
        || value.get("front").is_some_and(|value| !value.is_boolean())
    {
        return Err("Comfy 提交数据不正确。".into());
    }
    if value.get("prompt_id").is_some_and(|value| !uuid(value)) {
        return Err("Comfy prompt_id 不正确。".into());
    }
    if let Some(targets) = value.get("partial_execution_targets") {
        for target in targets.as_array().ok_or("Comfy 部分执行目标不正确。")? {
            text(target)?;
        }
    }
    if let Some(preview) = value["extra_data"].get("preview_method") {
        text(preview)?;
    }
    Ok(())
}
pub fn validate_observation(value: &Value) -> Result<(), String> {
    object(value)?;
    for key in ["projectId", "instanceId", "workflowId", "tabId", "revision"] {
        text(&value[key])?;
    }
    Ok(())
}
pub fn same_observation(a: &Value, b: &Value) -> bool {
    ["projectId", "instanceId", "workflowId", "tabId", "revision"]
        .iter()
        .all(|key| a[key] == b[key])
}
pub fn validate_graph(
    value: &Value,
    project_id: &str,
    instance_id: Option<&str>,
) -> Result<(), String> {
    bounded(value)?;
    object(value)?;
    object(&value["workflow"])?;
    validate_observation(&value["observation"])?;
    if value["observation"]["projectId"] != project_id
        || instance_id.is_some_and(|id| value["observation"]["instanceId"] != id)
    {
        return Err("Comfy 画布身份冲突。".into());
    }
    for key in ["subgraphPath", "selectedNodeIds"] {
        for item in value[key].as_array().ok_or("Comfy 上下文格式不正确。")? {
            text(item)?;
        }
    }
    Ok(())
}
pub fn validate_request(value: &Value) -> Result<(), String> {
    bounded(value)?;
    object(value)?;
    match value["type"].as_str() {
        Some("read_graph" | "summary") => return Ok(()),
        Some("apply_graph") => object(&value["workflow"])?,
        Some("restore_graph") => {
            text(&value["versionId"])?;
            if let Some(recovery) = value.get("recoveryRequestId") {
                text(recovery)?;
                if *recovery == value["requestId"] {
                    return Err("Comfy 恢复必须使用新的请求标识。".into());
                }
            }
        }
        Some("queue_graph") => {}
        Some("inspect_nodes") => {
            for kind in value["nodeTypes"]
                .as_array()
                .ok_or("Comfy 节点类型格式不正确。")?
            {
                text(kind)?;
            }
            return Ok(());
        }
        Some("read_run") => {
            text(&value["runId"])?;
            return Ok(());
        }
        Some("stop_run") => {
            text(&value["runId"])?;
            if !matches!(
                value["action"].as_str(),
                Some("stop_waiting" | "cancel_remote")
            ) {
                return Err("Comfy 停止操作不正确。".into());
            }
            return Ok(());
        }
        _ => return Err("Comfy 操作不受支持。".into()),
    }
    text(&value["requestId"])?;
    validate_observation(&value["expected"])
}
pub fn validate_native_queue(value: &Value) -> Result<(), String> {
    bounded(value)?;
    object(value)?;
    if !value["number"].is_number()
        || !value["batchCount"].as_f64().is_some_and(|count| {
            count >= 1.0 && count <= 9_007_199_254_740_991.0 && count.fract() == 0.0
        })
    {
        return Err("Comfy 原生队列参数不正确。".into());
    }
    let options = &value["options"];
    object(options)?;
    if options
        .as_object()
        .unwrap()
        .keys()
        .any(|key| !["queueNodeIds", "intent"].contains(&key.as_str()))
    {
        return Err("Comfy 原生队列选项不受支持。".into());
    }
    if let Some(targets) = options.get("queueNodeIds") {
        for target in targets.as_array().ok_or("Comfy 部分执行目标不正确。")? {
            text(target)?;
        }
    }
    if let Some(intent) = options.get("intent") {
        object(intent)?;
        if intent
            .as_object()
            .unwrap()
            .keys()
            .any(|key| !["trigger_source", "subscribe_to_run"].contains(&key.as_str()))
            || intent
                .get("subscribe_to_run")
                .is_some_and(|value| !value.is_boolean())
        {
            return Err("Comfy 队列意图不正确。".into());
        }
        if let Some(source) = intent.get("trigger_source") {
            text(source)?;
        }
    }
    Ok(())
}
