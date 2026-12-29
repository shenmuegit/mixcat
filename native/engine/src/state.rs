use serde_json::{json, Value};
use std::path::Path;

pub(crate) fn decode(root: &Path, schema: i64, body: &str) -> Result<Value, String> {
    decode_project(root, schema, body, true)
}

pub(crate) fn decode_project(
    root: &Path,
    schema: i64,
    body: &str,
    reopening: bool,
) -> Result<Value, String> {
    if !(1..=4).contains(&schema) {
        return Err("项目数据版本不受当前应用支持。".into());
    }
    let mut state: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let summary = state
        .get("project")
        .and_then(Value::as_object)
        .ok_or("项目摘要格式不正确，无法读取或保存。")?;
    for field in ["id", "name", "root", "status", "mode", "updatedAt"] {
        if !summary.get(field).is_some_and(Value::is_string) {
            return Err("项目摘要格式不正确，无法读取或保存。".into());
        }
    }
    if ![
        "idle",
        "running",
        "pausing",
        "paused",
        "blocked",
        "completed",
    ]
    .contains(&state["project"]["status"].as_str().unwrap())
        || !["codex", "antigravity", "demo"].contains(&state["project"]["mode"].as_str().unwrap())
        || state["project"].get("template").is_some_and(|value| {
            ![
                "research-analysis",
                "content-creation",
                "bug-fix",
                "web-product",
                "comfyui",
            ]
            .contains(&value.as_str().unwrap_or(""))
        })
    {
        return Err("项目摘要格式不正确，无法读取或保存。".into());
    }
    let stored_root = Path::new(state["project"]["root"].as_str().unwrap());
    if stored_root.canonicalize().map_err(|e| e.to_string())?
        != root.canonicalize().map_err(|e| e.to_string())?
    {
        return Err("该项目数据记录了不同的原始目录。MVP 暂不支持复制或搬迁会话数据，请使用原目录或全新的项目目录。".into());
    }
    if schema < 4 {
        if state["reviewPolicy"].is_null() {
            state["reviewPolicy"] = json!({"revision":0,"checkpoints":[]});
        }
        if state["humanReviews"].is_null() {
            state["humanReviews"] = json!([]);
        }
    }
    crate::history::migrate(&mut state, reopening)?;
    for field in [
        "nodes",
        "tasks",
        "handoffs",
        "activities",
        "conversation",
        "messages",
        "humanReviews",
    ] {
        if !state.get(field).is_some_and(Value::is_array) {
            return Err(format!("Invalid project array: {field}"));
        }
    }
    if !state["reviewPolicy"].is_object()
        || !state["reviewPolicy"]["revision"]
            .as_u64()
            .is_some_and(|revision| revision <= 9_007_199_254_740_991)
        || !state["reviewPolicy"]["checkpoints"].is_array()
    {
        return Err("项目核对数据缺失或格式不正确，无法读取或保存。".into());
    }
    Ok(state)
}
