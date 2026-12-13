use super::{native_workflow_content, workspace_content, ComfyUpdates};
use crate::comfy_runtime::preparation::file_hash;
use crate::comfy_runtime::{directory, ensure_root, inside, prepare_runtime};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use std::{
    fs::{self, FileTimes, OpenOptions},
    net::TcpListener,
    path::{Path, PathBuf},
};

fn relative(root: &Path, path: &Path) -> Result<String, String> {
    super::relative(root, path)
}
fn files(root: &Path, path: &Path) -> Result<Vec<PathBuf>, String> {
    let path = inside(root, path)?;
    let shared = inside(root, &root.join(".mixcat/comfy/data/models"))?;
    if path == shared {
        return Ok(Vec::new());
    }
    let mut entries = fs::read_dir(&path)
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    entries.sort_by(|a, b| {
        a.file_name()
            .to_string_lossy()
            .encode_utf16()
            .cmp(b.file_name().to_string_lossy().encode_utf16())
    });
    let mut result = Vec::new();
    for entry in entries {
        let path = inside(root, &entry.path())?;
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        if kind.is_symlink() {
            return Err("Comfy 数据不能包含链接。".into());
        }
        if kind.is_dir() {
            result.extend(files(root, &path)?);
        } else if kind.is_file() {
            crate::files::checked_file(&path, true).map_err(|_| "Comfy 数据不能包含链接。")?;
            result.push(path);
        } else {
            return Err("Comfy 数据文件类型不受支持。".into());
        }
    }
    Ok(result)
}
fn copy_tree(root: &Path, source: &Path, destination: &Path) -> Result<(), String> {
    for file in files(root, source)? {
        let target = inside(
            root,
            &destination.join(
                file.strip_prefix(source)
                    .map_err(|error| error.to_string())?,
            ),
        )?;
        let metadata = fs::symlink_metadata(&file).map_err(|error| error.to_string())?;
        directory(root, target.parent().unwrap())?;
        fs::copy(&file, &target).map_err(|error| error.to_string())?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.access_mode(0x100);
        }
        options
            .open(&target)
            .map_err(|error| error.to_string())?
            .set_times(
                FileTimes::new()
                    .set_accessed(metadata.accessed().map_err(|error| error.to_string())?)
                    .set_modified(metadata.modified().map_err(|error| error.to_string())?),
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
fn clone_environment(
    updates: &ComfyUpdates,
    source: &Value,
    version_id: &str,
    workspace: &Value,
) -> Result<Value, String> {
    let root = updates.catalog.root()?;
    let parent = directory(&root, Path::new(".mixcat/comfy/g"))?;
    let generation = format!("v-{}", crate::registration::id()?);
    let base = inside(&root, &parent.join(&generation))?;
    fs::create_dir(&base).map_err(|error| error.to_string())?;
    let data = directory(&root, &base.join("data"))?;
    copy_tree(
        &root,
        &inside(
            &root,
            &root.join(
                source["data"]
                    .as_str()
                    .ok_or("Comfy 运行选择格式不正确。")?,
            ),
        )?,
        &data,
    )?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    drop(listener);
    Ok(
        json!({"versionId":version_id,"generationId":generation,"data":relative(&root,&data)?,"browser":relative(&root,&directory(&root,&base.join("browser"))?)?,"home":relative(&root,&base)?,"port":port,"graphInitialized":source["graphInitialized"],"workspace":workspace}),
    )
}
fn browser_content(workspace: &Value) -> Result<Value, String> {
    let mut local = workspace["local"].clone();
    let fields = local
        .as_object_mut()
        .ok_or("Comfy 浏览器状态格式不正确。")?;
    fields.shift_remove("Comfy.FeatureUsage");
    let keys = fields.keys().cloned().collect::<Vec<_>>();
    for key in keys {
        if !key.starts_with("Comfy.Workflow.Draft") {
            continue;
        }
        let mut value: Value =
            serde_json::from_str(fields[&key].as_str().ok_or("Comfy 草稿缓存格式不正确。")?)
                .map_err(|error| error.to_string())?;
        value
            .as_object_mut()
            .ok_or("Comfy 草稿缓存格式不正确。")?
            .shift_remove("updatedAt");
        if let Some(entries) = value.get_mut("entries").and_then(Value::as_object_mut) {
            for entry in entries.values_mut() {
                if let Some(entry) = entry.as_object_mut() {
                    entry.shift_remove("updatedAt");
                }
            }
        }
        if key.starts_with("Comfy.Workflow.DraftIndex.v2:") {
            let order = value["order"]
                .as_array()
                .ok_or("Comfy 草稿索引与条目不匹配。")?;
            let mut order = order
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_string)
                        .ok_or("Comfy 草稿索引与条目不匹配。")
                })
                .collect::<Result<Vec<_>, _>>()?;
            order.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let mut keys = value["entries"]
                .as_object()
                .map(|entries| entries.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            if order != keys {
                return Err("Comfy 草稿索引与条目不匹配。".into());
            }
            value["order"] = json!(order);
        }
        if let Some(data) = value["data"].as_str() {
            let graph: Value = serde_json::from_str(data).map_err(|error| error.to_string())?;
            value["data"] = json!(javascript_json(&native_workflow_content(&graph), false));
        }
        fields[&key] = json!(javascript_json(&value, false));
    }
    let mut session = workspace["session"].clone();
    let fields = session
        .as_object_mut()
        .ok_or("Comfy 浏览器状态格式不正确。")?;
    let client = fields
        .get("clientId")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_string();
    fields.shift_remove("clientId");
    let pattern = regex::Regex::new(r"^Comfy\.Workflow\.(ActivePath|OpenPaths):").unwrap();
    fields.retain(|key, _| !pattern.is_match(key));
    for name in ["ActivePath", "OpenPaths"] {
        if let Some(value) = workspace["session"].get(format!("Comfy.Workflow.{name}:{client}")) {
            fields.insert(format!("Comfy.Workflow.{name}"), value.clone());
        }
    }
    Ok(json!({"local":local,"session":session}))
}
fn state_parts(
    updates: &ComfyUpdates,
    selection: &Value,
    workspace: &Value,
) -> Result<Value, String> {
    let root = updates.catalog.root()?;
    let data = inside(
        &root,
        &root.join(
            selection["data"]
                .as_str()
                .ok_or("Comfy 运行选择格式不正确。")?,
        ),
    )?;
    let transport = regex::Regex::new(r"(?i)^temp[\\/]mixcat-([a-f0-9-]{36})\.[a-z0-9]+$").unwrap();
    let retained =
        regex::Regex::new(r"^\.mixcat[\\/]comfy[\\/](?:provider-)?artifacts[\\/]").unwrap();
    let mut contents = Vec::new();
    for file in files(&root, &data)? {
        let name = relative(&data, &file)?;
        let checksum = file_hash(&file)?;
        let artifact = transport
            .captures(&name)
            .and_then(|captures| captures.get(1))
            .map(|id| {
                updates
                    .catalog
                    .storage()?
                    .known_runtime_artifact(id.as_str())
            })
            .transpose()?
            .flatten();
        if let Some(artifact) = artifact {
            let path = artifact["relativePath"]
                .as_str()
                .ok_or("Comfy 成果格式不正确。")?;
            let extension = Path::new(path)
                .extension()
                .map(|extension| format!(".{}", extension.to_string_lossy()))
                .unwrap_or_default();
            if name.replace('\\', "/")
                == format!(
                    "temp/mixcat-{}{extension}",
                    artifact["id"].as_str().unwrap()
                )
                && retained.is_match(path)
                && artifact["sha256"] == checksum
                && file_hash(&inside(&root, &root.join(path))?)? == checksum
            {
                continue;
            }
        }
        contents.push(json!([name, checksum]));
    }
    Ok(
        json!({"versionId":selection["versionId"],"workspace":crate::comfy_store::hash(&javascript_json(&workspace_content(workspace),false)),"browser":crate::comfy_store::hash(&javascript_json(&browser_content(workspace)?,false)),"ledger":updates.catalog.storage()?.runtime_state_hash()?,"files":crate::comfy_store::hash(&javascript_json(&json!(contents),false))}),
    )
}
fn check_root(updates: &ComfyUpdates, root: &Path) -> Result<(), String> {
    if ensure_root(root)? != updates.catalog.root()? {
        return Err("Comfy 维护属于其他项目。".into());
    }
    Ok(())
}
fn recover(updates: &ComfyUpdates, source: &Value, cause: &str) -> Result<(), String> {
    let recovery: Result<(), String> = (|| {
        updates.driver.stop()?;
        updates.driver.start(
            source,
            &updates.catalog.combination(
                source["versionId"]
                    .as_str()
                    .ok_or("Comfy 运行选择格式不正确。")?,
            )?,
        )?;
        updates
            .catalog
            .storage()?
            .save_runtime_records(&json!({"intent":null}))
    })();
    if let Err(error) = recovery {
        updates.catalog.storage()?.save_runtime_records(&json!({"intent":{"source":source,"state":"recovery_failed","reason":format!("Error: {cause}"),"recovery":format!("Error: {error}")}}))?;
        return Err("Comfy 切换失败且旧环境恢复失败；保留全部环境与数据，请重试安全关闭。".into());
    }
    Ok(())
}
pub(super) fn prepare_candidate(
    updates: &ComfyUpdates,
    root: &Path,
    manifest: &Value,
) -> Result<Value, String> {
    check_root(updates, root)?;
    let mut source = updates.catalog.selection()?;
    let version = manifest["backend"]["version"].as_str().unwrap_or_default();
    let tag = manifest["backend"]["tag"].as_str().unwrap_or_default();
    if tag != format!("v{version}")
        || !regex::Regex::new(r"^v[0-9]+\.[0-9]+\.[0-9]+$")
            .unwrap()
            .is_match(tag)
    {
        return Err("Comfy 更新必须指定正式 tag 和完整 SHA。".into());
    }
    let packages = manifest["packages"]
        .as_array()
        .ok_or("Comfy 版本清单格式不正确。")?;
    if !packages.is_empty()
        && !packages.iter().any(|package| {
            package["name"]
                .as_str()
                .unwrap_or_default()
                .replace('_', "-")
                .to_ascii_lowercase()
                == "comfyui-frontend-package"
                && package["version"] == manifest["frontendVersion"]
        })
    {
        return Err("Comfy 前后端依赖清单不匹配。".into());
    }
    prepare_runtime(root, manifest, updates.io.as_deref(), true)?;
    let combination = updates.catalog.pin(manifest)?;
    let workspace = updates.driver.checkpoint()?;
    source["workspace"] = workspace.clone();
    updates.catalog.storage()?.save_runtime_records(
        &json!({"selection":source,"intent":{"source":source,"state":"preparing"}}),
    )?;
    updates.driver.stop()?;
    let result: Result<Value, String> = (|| {
        let checkpoint = clone_environment(
            updates,
            &source,
            source["versionId"]
                .as_str()
                .ok_or("Comfy 运行选择格式不正确。")?,
            &workspace,
        )?;
        let selection = clone_environment(
            updates,
            &checkpoint,
            combination["versionId"].as_str().unwrap(),
            &workspace,
        )?;
        updates.driver.start(&selection, &combination)?;
        updates.driver.qualify(&selection, &combination)?;
        updates.driver.stop()?;
        let parts = state_parts(updates, &source, &workspace)?;
        let source_hash = crate::comfy_store::hash(&javascript_json(&parts, false));
        updates.driver.start(
            &source,
            &updates
                .catalog
                .combination(source["versionId"].as_str().unwrap())?,
        )?;
        let candidate = json!({"selection":selection,"source":source,"checkpoint":checkpoint,"sourceHash":source_hash,"sourceParts":parts,"qualifiedAt":crate::workflow::now()});
        let mut candidates = updates
            .catalog
            .candidates()?
            .into_iter()
            .filter(|candidate| candidate["selection"]["versionId"] != selection["versionId"])
            .collect::<Vec<_>>();
        candidates.push(candidate.clone());
        updates
            .catalog
            .storage()?
            .save_runtime_records(&json!({"candidates":candidates,"intent":null}))?;
        Ok(candidate)
    })();
    match result {
        Ok(candidate) => Ok(candidate),
        Err(error) => {
            recover(updates, &source, &error)?;
            Err(error)
        }
    }
}
pub(super) fn activate_version(
    updates: &ComfyUpdates,
    root: &Path,
    version_id: &str,
) -> Result<Value, String> {
    check_root(updates, root)?;
    let candidate = updates
        .catalog
        .candidates()?
        .into_iter()
        .find(|candidate| candidate["selection"]["versionId"] == version_id)
        .ok_or("Comfy 候选尚未通过原生兼容验证。")?;
    switch(updates, &candidate, false)
}
pub(super) fn rollback_version(
    updates: &ComfyUpdates,
    root: &Path,
    version_id: &str,
) -> Result<Value, String> {
    check_root(updates, root)?;
    let checkpoint = updates
        .catalog
        .storage()?
        .runtime_record(&format!("checkpoint:{version_id}"))?
        .filter(|checkpoint| {
            checkpoint
                .get("workspace")
                .is_some_and(|workspace| !workspace.is_null())
        })
        .ok_or("Comfy 缺少兼容的升级前检查点。")?;
    let selection = clone_environment(updates, &checkpoint, version_id, &checkpoint["workspace"])?;
    switch(
        updates,
        &json!({"selection":selection,"checkpoint":checkpoint,"source":updates.catalog.selection()?,"sourceHash":"","qualifiedAt":""}),
        true,
    )
}
fn switch(updates: &ComfyUpdates, candidate: &Value, rollback: bool) -> Result<Value, String> {
    let mut source = updates.catalog.selection()?;
    let workspace = updates.driver.checkpoint()?;
    source["workspace"] = workspace.clone();
    updates.catalog.storage()?.save_runtime_records(
        &json!({"selection":source,"intent":{"source":source,"state":"checkpointing"}}),
    )?;
    updates.driver.stop()?;
    let result: Result<Value, String> = (|| {
        let parts = state_parts(updates, &source, &workspace)?;
        if !rollback
            && (candidate["source"]["versionId"] != source["versionId"]
                || candidate["sourceHash"]
                    != crate::comfy_store::hash(&javascript_json(&parts, false)))
        {
            let changed = parts
                .as_object()
                .unwrap()
                .iter()
                .filter(|(key, value)| candidate["sourceParts"].get(*key) != Some(*value))
                .map(|(key, _)| key.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!(
                "Comfy 项目在验证后已变更，请重新准备候选：{changed}"
            ));
        }
        let checkpoint = clone_environment(
            updates,
            &source,
            source["versionId"]
                .as_str()
                .ok_or("Comfy 运行选择格式不正确。")?,
            &workspace,
        )?;
        let target = &candidate["selection"];
        updates.catalog.storage()?.save_runtime_records(
            &json!({"intent":{"source":source,"target":target,"state":"starting"}}),
        )?;
        let combination = updates.catalog.combination(
            target["versionId"]
                .as_str()
                .ok_or("Comfy 运行选择格式不正确。")?,
        )?;
        updates.driver.start(target, &combination)?;
        updates.driver.qualify(target, &combination)?;
        let mut records = json!({"selection":target});
        records[format!("checkpoint:{}", source["versionId"].as_str().unwrap())] = checkpoint;
        records["intent"] = Value::Null;
        updates.catalog.storage()?.save_runtime_records(&records)?;
        Ok(target.clone())
    })();
    match result {
        Ok(target) => Ok(target),
        Err(error) => {
            recover(updates, &source, &error)?;
            Err(error)
        }
    }
}
