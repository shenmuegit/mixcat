use crate::{
    comfy_store::validation::{text, validate_observation, validate_request},
    files::{checked_file, file_identity},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    path::{Component, Path},
};

const LIMIT: u64 = 8 * 1024 * 1024;
fn workflow_file(root: &Path, path: &str) -> Result<(Value, Value), String> {
    let path = root.join(path);
    let invalid = "Comfy 工作流必须为项目内最多 8 MiB 的普通文件，不能使用链接。";
    let changed = "Comfy 工作流文件在捕获时发生变化，请重试。";
    if !path.starts_with(root) || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(invalid.into());
    }
    let open = || checked_file(&path, true).ok().flatten().ok_or(invalid);
    let file = open()?;
    let identity = file_identity(&file)?;
    let before = file.metadata().map_err(|_| invalid)?;
    if before.len() > LIMIT {
        return Err(invalid.into());
    }
    let mut bytes = Vec::new();
    (&file)
        .take(before.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| changed)?;
    let after = file.metadata().map_err(|_| changed)?;
    if bytes.len() as u64 != before.len()
        || after.len() != before.len()
        || after.modified().ok() != before.modified().ok()
        || file_identity(&open()?)? != identity
    {
        return Err(changed.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (before.ctime(), before.ctime_nsec()) != (after.ctime(), after.ctime_nsec()) {
            return Err(changed.into());
        }
    }
    let content = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let workflow = serde_json::from_slice(content).map_err(|_| "Comfy 工作流 JSON 格式不正确。")?;
    let metadata = json!({"bytes":bytes.len(),"sha256":format!("{:x}",Sha256::digest(&bytes))});
    Ok((workflow, metadata))
}

pub fn capture(
    root: &Path,
    project: &str,
    name: &str,
    args: &Value,
) -> Result<(Value, Option<Value>), String> {
    let fields: &[&str] = match name {
        "get_comfy_workflow" => &[],
        "apply_comfy_workflow" => &["observation", "request_id", "workflow", "workflow_path"],
        "restore_comfy_workflow" => &[
            "observation",
            "request_id",
            "version_id",
            "recovery_request_id",
        ],
        "inspect_comfy_nodes" => &["node_types"],
        "run_comfy_workflow" => &["observation", "request_id"],
        "get_comfy_run" => &["run_id"],
        "stop_comfy_run" => &["run_id", "action"],
        _ => return Err("Comfy 操作不受支持。".into()),
    };
    if !args
        .as_object()
        .is_some_and(|obj| obj.keys().all(|key| fields.contains(&key.as_str())))
    {
        return Err("Comfy 工具参数不受支持；身份由原生会话决定。".into());
    }
    let mut captured = None;
    let mut request = if fields.contains(&"observation") {
        validate_observation(&args["observation"])?;
        if args["observation"]["projectId"] != project {
            return Err("Comfy 画布项目身份冲突。".into());
        }
        if !crate::mcp::identifier(&args["request_id"], 128) {
            return Err("Comfy request_id 不正确。".into());
        }
        json!({"requestId":args["request_id"],"expected":args["observation"]})
    } else {
        json!({})
    };
    request["type"] = json!(match name {
        "get_comfy_workflow" => "read_graph",
        "apply_comfy_workflow" => {
            request["workflow"] = match (args.get("workflow"), args.get("workflow_path")) {
                (Some(data), None) => data.clone(),
                (None, Some(path)) => {
                    let (data, info) = workflow_file(root, text(path)?)?;
                    captured = Some(info);
                    data
                }
                _ => return Err("请只提供 workflow 或 workflow_path。".into()),
            };
            "apply_graph"
        }
        "restore_comfy_workflow" => {
            request["versionId"] = args["version_id"].clone();
            if let Some(id) = args.get("recovery_request_id") {
                request["recoveryRequestId"] = id.clone()
            }
            "restore_graph"
        }
        "inspect_comfy_nodes" => {
            let kinds = args["node_types"]
                .as_array()
                .ok_or("Comfy 节点类型格式不正确。")?;
            if !(1..=50).contains(&kinds.len())
                || kinds
                    .iter()
                    .enumerate()
                    .any(|(i, x)| kinds[..i].contains(x))
            {
                return Err("请提供 1–50 个不重复的原生节点类型。".into());
            }
            request["nodeTypes"] = args["node_types"].clone();
            "inspect_nodes"
        }
        "run_comfy_workflow" => "queue_graph",
        "get_comfy_run" => {
            request["runId"] = args["run_id"].clone();
            "read_run"
        }
        "stop_comfy_run" => {
            request["runId"] = args["run_id"].clone();
            request["action"] = args["action"].clone();
            "stop_run"
        }
        _ => unreachable!(),
    });
    validate_request(&request)?;
    Ok((request, captured))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn tool_capture_hashes_verified_local_bytes_and_rejects_ambiguous_input() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join(".runtime/verification/capture")
            .join(crate::registration::id().unwrap());
        crate::paths::check_root(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        let input = br#"{"nodes":[]}"#;
        fs::write(root.join("workflow.json"), input).unwrap();
        let mut args = json!({"request_id":"stable","observation":{"projectId":"project","instanceId":"instance","tabId":"tab","workflowId":"workflow","revision":"v1"},"workflow_path":"workflow.json"});
        let run = |args: &Value| capture(&root, "project", "apply_comfy_workflow", args);
        let (request, metadata) = run(&args).unwrap();
        assert_eq!(request["workflow"], json!({"nodes":[]}));
        assert_eq!(
            metadata.unwrap(),
            json!({"bytes":input.len(),"sha256":crate::comfy_store::hash(std::str::from_utf8(input).unwrap())})
        );
        assert!(capture(&root, "other", "apply_comfy_workflow", &args).is_err());
        args["workflow"] = json!({});
        assert!(run(&args).is_err());
        args.as_object_mut().unwrap().remove("workflow");
        args["workflow_path"] = json!("../workflow.json");
        assert!(run(&args).is_err());
        args["workflow_path"] = json!("workflow.json");
        fs::hard_link(root.join("workflow.json"), root.join("also.json")).unwrap();
        assert!(run(&args).is_err());
    }
}
