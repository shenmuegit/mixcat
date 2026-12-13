use super::{id, workspace};
use crate::engine_connection::EngineConnection;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Webview};
pub(super) fn evaluate(view: &Webview, script: String) -> Result<Value, String> {
    let wrapped = format!(
        "({})({})",
        include_str!("evaluate.js"),
        serde_json::to_string(&script).map_err(|e| e.to_string())?
    );
    let result = crate::verification::evaluate(view, &wrapped, Duration::from_secs(10))?;
    if result["ok"] != true {
        return Err(result["error"]
            .as_str()
            .unwrap_or("Comfy 页面求值失败。")
            .into());
    }
    Ok(result["value"].clone())
}
pub(super) fn asynchronous(view: &Webview, expression: &str) -> Result<Value, String> {
    let key = serde_json::to_string(&id()).unwrap();
    evaluate(view,format!("(()=>{{window[{key}]={{done:false}};Promise.resolve().then(async()=>({expression})).then(value=>window[{key}]={{done:true,value}},error=>window[{key}]={{done:true,error:String(error.message||error)}});return true}})()"))?;
    let started = Instant::now();
    loop {
        let result = evaluate(view, format!("window[{key}]"))?;
        if result["done"] == true {
            let _ = view.eval(format!("delete window[{key}]"));
            return if let Some(error) = result["error"].as_str() {
                Err(error.into())
            } else {
                Ok(result["value"].clone())
            };
        }
        if started.elapsed() > Duration::from_secs(60) {
            return Err("Comfy 原生验证页面操作超时。".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}
pub(super) fn bind_view(
    app: &AppHandle,
    engine: &EngineConnection,
    project: &str,
    instance: &str,
) -> Result<Webview, String> {
    let views = app
        .webviews()
        .into_values()
        .filter(|view| view.label().starts_with("comfy-"))
        .collect::<Vec<_>>();
    if views.len() != 1 {
        return Err("原生验收必须只有一个自有 Comfy 子视图。".into());
    }
    let view = &views[0];
    let identity = asynchronous(
        view,
        "fetch('/mixcat/identity',{redirect:'error',cache:'no-store'}).then(r=>r.json())",
    )?;
    if identity["instanceId"] != instance || identity["admission"] != true {
        return Err("Comfy 验收页面属于其他运行实例。".into());
    }
    let generation = super::native(
        engine,
        json!({"comfyWorkspace":{"type":"bind","projectId":project}}),
        Duration::from_secs(30),
    )?;
    super::native(
        engine,
        json!({"comfyWorkspace":{"type":"layout","projectId":project,"generation":generation["generation"],"bounds":{"x":0,"y":30,"width":1400,"height":900}}}),
        Duration::from_secs(90),
    )?;
    Ok(view.clone())
}

pub(super) fn run(
    app: &AppHandle,
    engine: &EngineConnection,
    project: &str,
) -> Result<Value, String> {
    let graph = workspace(engine, project, json!({"type":"read_graph"}))?;
    let instance = graph["observation"]["instanceId"]
        .as_str()
        .ok_or("Comfy 画布身份不正确。")?;
    let view = &bind_view(app, engine, project, instance)?;
    let schema = workspace(
        engine,
        project,
        json!({"type":"inspect_nodes","nodeTypes":["EmptyImage","CreateVideo","SaveVideo"]}),
    )?;
    if !schema["missing"]
        .as_array()
        .is_some_and(|missing| missing.is_empty())
    {
        return Err("原生视频节点不可用。".into());
    }
    evaluate(
        view,
        format!(
            "window.__mixcatNativeOriginalContext={}",
            json!({"subgraphPath":graph["subgraphPath"],"selectedNodeIds":graph["selectedNodeIds"]})
        ),
    )?;
    let prepared = match asynchronous(view, include_str!("verify-prepare.js")) {
        Ok(value) => value,
        Err(error) => {
            let restored = asynchronous(view, include_str!("verify-restore.js"));
            return Err(match restored {
                Ok(_) => error,
                Err(restore) => format!("{error}；恢复原工作流失败：{restore}"),
            });
        }
    };
    let result = (|| {
        let current = workspace(engine, project, json!({"type":"read_graph"}))?;
        let run = workspace(
            engine,
            project,
            json!({"type":"queue_graph","requestId":id(),"expected":current["observation"]}),
        )?;
        let run_id = run["id"].as_str().ok_or("原生队列没有返回运行标识。")?;
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut final_run;
        loop {
            final_run = workspace(engine, project, json!({"type":"read_run","runId":run_id}))?;
            if matches!(
                final_run["status"].as_str(),
                Some("succeeded" | "failed" | "cancelled")
            ) {
                break;
            }
            if Instant::now() >= deadline {
                return Err("原生视频运行未在既有验证期限内完成。".into());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if final_run["status"] != "succeeded" {
            return Err("原生视频运行失败。".into());
        }
        let playback = asynchronous(view, include_str!("verify-playback.js"))?;
        if playback["passed"] != true {
            return Err("原生视频预览未确认播放进度。".into());
        }
        Ok(
            json!({"passed":true,"nativeVideoPassed":true,"realModel":false,"officialGuest":true,"rustEngine":true,"rustDesktop":true,"projectId":project,"instanceId":instance,"chromiumVersion":app.webview_version().map_err(|e|e.to_string())?,"nativeVideoRun":final_run,"playback":playback,"prepared":prepared}),
        )
    })();
    let restored = asynchronous(view, include_str!("verify-restore.js"));
    match (result, restored) {
        (Ok(value), Ok(_)) => Ok(value),
        (Err(error), Ok(_)) => Err(error),
        (_, Err(error)) => Err(format!("原生验证恢复原画布失败，需保留宿主处理：{error}")),
    }
}
