//! Explicit live proof: ordinary AppCommands, native receipts, and real input.
use super::{
    command, native, proof, snapshot,
    vendor::{Vendor, KEY},
    verify::{asynchronous, evaluate},
    workspace,
};
use crate::engine_connection::EngineConnection;
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::atomic::Ordering,
    time::{Duration, Instant, SystemTime},
};
use tauri::{AppHandle, Manager, Webview};
fn turn(engine: &EngineConnection, project: &str, text: &str) -> Result<Value, String> {
    let started = command(
        engine,
        json!({"type":"send_message","projectId":project,"sessionId":"comfy-assistant","mode":"codex","input":[{"type":"text","text_elements":[],"text":text}]}),
    )?;
    let task = started["snapshot"]["selected"]["tasks"]
        .as_array()
        .and_then(|tasks| tasks.last())
        .and_then(|task| task["id"].as_str())
        .ok_or("模型回合没有受理任务标识。")?;
    for index in 0..900 {
        let state = command(
            engine,
            json!({"type":"snapshot","projectId":project,"background":true}),
        )?["snapshot"]["selected"]
            .clone();
        if let Some(task) = proof::task(&state, task)? {
            return Ok(task);
        }
        if index % 15 == 0 {
            eprintln!("Actual native task {task}: waiting for its persisted outcome");
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    Err("Actual model turn timed out".into())
}
fn image(
    engine: &EngineConnection,
    root: &Path,
    receipt: &Value,
    width: u32,
    height: u32,
) -> Result<Value, String> {
    let run_id = receipt["run"]["submission"]["runId"]
        .as_str()
        .ok_or("模型提交回执没有运行标识。")?;
    let run = workspace(
        engine,
        root_project(receipt)?,
        json!({"type":"read_run","runId":run_id}),
    )?;
    let mut result = proof::image(root, &run, width, height, KEY)?;
    let raw = proof::raw_image(root, run_id)?;
    proof::image(
        root,
        &json!({"status":"succeeded","assets":[raw.clone()],"recoveredAssets":[]}),
        32,
        32,
        KEY,
    )?;
    if raw["sha256"] == run["assets"][0]["sha256"] {
        return Err("原生缩放结果与供应商原图没有分离。".into());
    }
    result["submission"] = receipt["run"]["submission"].clone();
    result["edits"] = receipt["edits"].clone();
    Ok(result)
}
fn root_project(receipt: &Value) -> Result<&str, String> {
    receipt["run"]["receipt"]["result"]["observation"]["projectId"]
        .as_str()
        .ok_or_else(|| "模型运行回执没有项目身份。".into())
}
struct Restore {
    view: Webview,
    armed: bool,
}
impl Restore {
    fn finish(&mut self) -> Result<(), String> {
        asynchronous(&self.view, include_str!("verify-restore.js"))?;
        self.armed = false;
        Ok(())
    }
}
impl Drop for Restore {
    fn drop(&mut self) {
        if self.armed {
            if let Err(error) = self.finish() {
                eprintln!("恢复原生验收画布失败，需保留宿主处理：{error}");
            }
        }
    }
}
pub(super) fn run(
    app: &AppHandle,
    engine: &EngineConnection,
    root: &Path,
    project: &str,
) -> Result<Value, String> {
    let workbench =
        std::env::var_os("MIXCAT_ROOT").ok_or("Use the verification launcher with MIXCAT_ROOT.")?;
    let workbench = super::protocol::canonical(Path::new(&workbench))?;
    if root != workbench.join(".runtime/m10/p") {
        return Err("模型验收只接受工作区内既有的专用 proof 项目路径。".into());
    }
    let selected = snapshot(engine, Some(project))?;
    if selected["selected"]["tasks"].as_array().map(Vec::len) != Some(0) {
        return Err("Proof project must be genuinely fresh".into());
    }
    if command(engine, json!({"type":"connect_account"}))?["snapshot"]["account"]["authenticated"]
        != true
    {
        return Err(
            "Official model account must be authenticated before this explicit proof.".into(),
        );
    }
    let vendor = Vendor::start()?;
    native(
        engine,
        json!({"comfyProviders":{"projectId":project,"op":"save","expectedRevision":0,"input":{"name":"Task10 local fake image fixture","protocol":"ark","baseUrl":vendor.origin,"allowInsecureHttp":true,"key":KEY,"models":{"image":"native-image-model"}}}}),
        Duration::from_secs(30),
    )?;
    let empty = workspace(engine, project, json!({"type":"read_graph"}))?;
    if empty["workflow"]["nodes"].as_array().map(Vec::len) != Some(0) {
        return Err("Proof project must have a genuinely empty native graph".into());
    }
    let expected = empty["observation"]["instanceId"]
        .as_str()
        .ok_or("模型验收缺少运行实例。")?;
    let view = &super::verify::bind_view(app, engine, project, expected)?;
    evaluate(view,format!("(()=>{{const app=window.comfyAPI.app.app,active=app.extensionManager.workflow.activeWorkflow;if(active.isModified||!active.isTemporary||app.rootGraph.nodes.length)throw Error('验收原图必须为空且没有未保存修改。');window.__mixcatNativeVerification={{graph:app.rootGraph.serialize(),initialState:structuredClone(active.changeTracker.initialState),modified:false,path:active.path,subgraphPath:{},selection:{}}};return true}})()",empty["subgraphPath"],empty["selectedNodeIds"]))?;
    let mut restore = Restore {
        view: view.clone(),
        armed: true,
    };
    let baseline = proof::operation_ids(root)?;
    let first=turn(engine,project,"这是已批准的本地假供应商验收：请从当前空 ComfyUI 画布自动搭建参考图片生成流程，使用已配置的 Task10 连接和默认图像模型。用原生空白图片作为32×32参考图，生成后用原生缩放得到16×24，并由原生 SaveImage 保存。请先查项目上下文、实际节点 schema 和当前图，通过 Mixcat Comfy 工具搭建、回读、运行、查询最终原生结果。本轮仅授权一次 image 创建；不调用 text/video，不安装节点，不用 shell/browser 绕过画布工具。无需再次确认，完成后报告实际 runId、最终文件和尺寸。")?;
    let first_receipts = proof::receipts(root, project, &first, &baseline)?;
    let first_result = image(engine, root, &first_receipts, 16, 24)?;
    if vendor.counts.image.load(Ordering::Acquire) != 1 {
        return Err("第一回合没有严格使用一次图像创建。".into());
    }
    let first_graph = workspace(engine, project, json!({"type":"read_graph"}))?;
    asynchronous(view,"(()=>{const app=window.comfyAPI.app.app;const node=app.rootGraph.nodes.find(n=>n.type==='ImageScale');const widget=node.widgets.find(w=>w.name==='width');widget.value=24;widget.callback?.(24);app.rootGraph.change();return true})()")?;
    let manual = workspace(engine, project, json!({"type":"read_graph"}))?;
    if manual["observation"]["revision"] == first_graph["observation"]["revision"]
        || proof::dimensions(&manual) != Some((24, 24))
    {
        return Err("原生 widget 的人工宽度修改未回读。".into());
    }
    let second=turn(engine,project,&format!("我已经手动把缩放宽度改为24，现在应为24×24。请先回读当前图和上一次结果 {}，保留我的宽度，仅将高度改成16，再用同一已配置的本地假供应商运行一次并查询最终原生文件。本轮只授权一次 image 创建，不调用 text/video。请报告实际结果。",first_result["run"]["id"].as_str().unwrap()))?;
    if second["nativeThreadId"] != first["nativeThreadId"] || second["turnId"] == first["turnId"] {
        return Err("第二回合没有继续同一原生会话。".into());
    }
    let previous = first_receipts["operationIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect::<Vec<_>>();
    let second_receipts = proof::receipts(root, project, &second, &previous)?;
    if second_receipts["edits"][0]["intent"]["observation"] != manual["observation"] {
        return Err("第二回合编辑没有基于人工修改后的观察回执。".into());
    }
    let second_result = image(engine, root, &second_receipts, 24, 16)?;
    if second_result["run"]["id"] == first_result["run"]["id"]
        || second_result["run"]["promptId"] == first_result["run"]["promptId"]
        || second_result["run"]["assets"][0]["sha256"] == first_result["run"]["assets"][0]["sha256"]
    {
        return Err("第二次原生结果没有独立身份。".into());
    }
    let reread = workspace(
        engine,
        project,
        json!({"type":"read_run","runId":first_result["run"]["id"]}),
    )?;
    if reread != first_result["run"] {
        return Err("第一次已完成原生结果发生变化。".into());
    }
    if vendor.counts.image.load(Ordering::Acquire) != 2
        || vendor.counts.text.load(Ordering::Acquire) != 0
        || vendor.counts.video.load(Ordering::Acquire) != 0
    {
        return Err("模型调用超出两次本地图像授权。".into());
    }
    let final_graph = workspace(engine, project, json!({"type":"read_graph"}))?;
    if proof::dimensions(&final_graph) != Some((24, 16)) {
        return Err("原生最终图没有保留人工宽度。".into());
    }
    let keyboard = keyboard(app, engine, view, root, project, &final_graph)?;
    restore.finish()?;
    let evidence = json!({"realModel":true,"officialGuest":true,"rustEngine":true,"rustDesktop":true,"empty":empty,"firstTask":first,"secondTask":second,"firstResult":first_result,"secondResult":second_result,"manual":{"method":"programmatic native widget callback, not Windows input","graph":manual},"finalGraph":final_graph,"modelPassed":true,"keyboardPassed":keyboard["passed"],"keyboard":keyboard,"imageCreates":2,"textCreates":0,"videoCreates":0});
    if evidence.to_string().contains(KEY) {
        return Err("验收证据含有本地假凭据。".into());
    }
    Ok(evidence)
}
fn keyboard(
    app: &AppHandle,
    engine: &EngineConnection,
    view: &Webview,
    root: &Path,
    project: &str,
    final_graph: &Value,
) -> Result<Value, String> {
    asynchronous(view,"(()=>{const app=window.comfyAPI.app.app;app.canvas.deselectAllNodes();document.getElementById('graph-canvas').focus();window.proofKeys=[];window.addEventListener('keydown',e=>proofKeys.push({key:e.key,ctrl:e.ctrlKey,target:e.target.id,trusted:e.isTrusted}),true);return true})()")?;
    let window = app.get_window("main").ok_or("验收窗口已关闭。")?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    view.set_focus().map_err(|e| e.to_string())?;
    evaluate(
        view,
        "document.getElementById('graph-canvas').focus();true".into(),
    )?;
    let directory = root.parent().ok_or("验收目录不正确。")?;
    let started = SystemTime::now();
    fs::write(directory.join("keyboard-ready.json"),json!({"pid":std::process::id(),"windowLabel":"main","title":window.title().map_err(|e|e.to_string())?,"projectId":project}).to_string()).map_err(|e|e.to_string())?;
    println!("KEYBOARD READY: exact owned native window; waiting bounded 180 seconds for controller marker");
    let deadline = Instant::now() + Duration::from_secs(180);
    while Instant::now() < deadline {
        if fs::metadata(directory.join("keyboard-done"))
            .and_then(|m| m.modified())
            .is_ok_and(|modified| modified >= started)
        {
            break;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    let events = asynchronous(view, "window.proofKeys")?;
    let graph = workspace(engine, project, json!({"type":"read_graph"}))?;
    let marker = fs::metadata(directory.join("keyboard-done"))
        .and_then(|m| m.modified())
        .is_ok_and(|modified| modified >= started);
    let trusted = events.as_array().is_some_and(|events| {
        events.iter().any(|event| {
            event["key"]
                .as_str()
                .is_some_and(|key| key.eq_ignore_ascii_case("a"))
                && event["ctrl"] == true
                && event["trusted"] == true
        })
    });
    let passed = marker
        && trusted
        && graph["selectedNodeIds"].as_array().map(Vec::len)
            == final_graph["workflow"]["nodes"].as_array().map(Vec::len);
    if !passed {
        return Err("真实控制器键盘输入与全选回读未通过。".into());
    }
    Ok(json!({"passed":passed,"events":events,"graph":graph}))
}
