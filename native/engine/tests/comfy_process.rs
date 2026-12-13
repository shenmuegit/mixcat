#[allow(dead_code)]
mod support;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use support::Engine;

fn root() -> PathBuf {
    let parent = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime")
        .join("verification")
        .join("comfy-process");
    assert!(
        parent.is_absolute()
            && !parent
                .to_string_lossy()
                .to_ascii_lowercase()
                .starts_with("c:")
    );
    for p in parent.ancestors() {
        if let Ok(info) = fs::symlink_metadata(p) {
            assert!(!info.is_symlink());
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                assert_eq!(info.file_attributes() & 0x400, 0);
            }
        }
    }
    fs::create_dir_all(&parent).unwrap();
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let path = parent.join(format!("case-{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir(&path).unwrap();
    path
}
fn legacy(root: &Path, mode: &str, id: &str) -> Value {
    let result = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .args(["--import", "tsx", "native/engine/tests/comfy-process.ts"])
        .arg(root)
        .args([mode, id])
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}
fn selected(engine: &Engine, id: &str) {
    let reply=engine.request(json!({"id":"select","envelope":{"id":"select","command":{"type":"snapshot","projectId":id}}}));
    assert_eq!(reply["result"]["snapshot"]["selected"]["project"]["id"], id);
}
#[test]
fn verified_candidate_uses_the_persisted_iso_qualification_time() {
    let base = root();
    let existing = legacy(&base, "seed", "");
    let id = existing["projectId"].as_str().unwrap();
    let project = base.join("图像项目");
    let version = "a".repeat(64);
    {
        let db = rusqlite::Connection::open(project.join(".mixcat/comfy/state.sqlite")).unwrap();
        let record =
            json!([{"selection":{"versionId":version},"qualifiedAt":"2026-12-10T00:00:00.000Z"}]);
        db.execute(
            "INSERT INTO runtime_records(id,body) VALUES ('candidates',?1)",
            [record.to_string()],
        )
        .unwrap();
    }
    let engine = Engine::start(&base);
    let result=engine.request(json!({"id":"validate","comfyMaintenance":{"operation":"activate","projectId":id,"root":project,"versionId":version}}));
    // The candidate is qualified. Its missing archived combination still blocks startup.
    assert_eq!(result["error"], "Comfy 完整组合记录不存在。");
}
#[test]
fn maintenance_cannot_switch_an_unqualified_or_unresolved_project() {
    for mode in ["pending", "seed"] {
        let base = root();
        let existing = legacy(&base, mode, "");
        let id = existing["projectId"].as_str().unwrap();
        let engine = Engine::start(&base);
        let request = json!({"projectId":id,"operation":"activate","root":base.join("图像项目"),"versionId":"1".repeat(64)});
        let reply = engine.request(json!({"id":"maintenance","comfyMaintenance":request}));
        let error = reply["error"].as_str().unwrap();
        if mode == "pending" {
            assert!(error.contains("受理不明"), "{error}");
        } else {
            assert!(error.contains("已验证的候选"), "{error}");
        }
        selected(&engine, id);
        let versions = command(&engine, id, json!({"type":"versions"}));
        assert_eq!(versions["versions"], existing["versions"]);
    }
}
#[test]
fn assistant_turn_lists_original_tools_and_reads_the_project_run_without_private_fields() {
    let base = root();
    let existing = legacy(&base, "image", "");
    let id = existing["projectId"].as_str().unwrap();
    let path = base.join("图像项目");
    let home = base.join("host-codex");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join("auth.json"),
        r#"{"tokens":{"access_token":"fixture-access","account_id":"fixture-account"}}"#,
    )
    .unwrap();
    for dir in [&base, &path] {
        fs::write(dir.join("app-server"), include_str!("workflow-server.cjs")).unwrap();
    }
    fs::write(
        path.join("business-session.mjs"),
        include_str!("comfy-session.mjs"),
    )
    .unwrap();
    let engine = Engine::start(&base);
    selected(&engine, id);
    let feedback = command(
        &engine,
        id,
        json!({"type":"feedback","runId":existing["run"]["id"],"assetId":existing["file"]["id"]}),
    );
    let mut input = json!({"type":"send_message","projectId":id,"nodeId":"comfy-assistant","mode":"codex","input":[{"type":"text","text":feedback["text"]},feedback["attachments"][0]]});
    let mut bad = input.clone();
    bad["input"][1]["path"] = json!(path.join("output.png"));
    let rejected = engine.request(json!({"id":"fake","envelope":{"id":"fake","command":bad}}));
    assert!(rejected["error"].is_string());
    let response = engine.request(json!({"id":"send","envelope":{"id":"send","command":input}}));
    assert!(response["error"].is_null(), "{}", response["error"]);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        if let Ok(message) = fs::read_to_string(path.join("edge-failure")) {
            panic!("{message}")
        }
        if let Ok(data) = fs::read_to_string(path.join("comfy-result.json")) {
            if let Ok(report) = serde_json::from_str::<Value>(&data) {
                assert_eq!(report["id"], existing["run"]["id"]);
                assert_eq!(report["assets"][0], existing["file"]);
                break;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "原生助手尚未完成工具调用。"
        );
        std::thread::sleep(std::time::Duration::from_millis(80));
    }
    fs::write(feedback["path"].as_str().unwrap(), b"changed").unwrap();
    input["input"][0]["text"] = json!("文件已替换");
    let rejected =
        engine.request(json!({"id":"modified","envelope":{"id":"modified","command":input}}));
    assert!(rejected["error"].is_string());
}
fn command(engine: &Engine, project: &str, mut input: Value) -> Value {
    input["projectId"] = json!(project);
    let response = engine.request(json!({"id":"request","comfyWorkspace":input}));
    assert!(response["error"].is_null(), "{}", response["error"]);
    response["result"].clone()
}
#[test]
fn original_comfy_records_are_readable_without_starting_the_graph_editor() {
    let root = root();
    let existing = legacy(&root, "seed", "");
    let project = existing["projectId"].as_str().unwrap();
    let run = &existing["run"]["id"];
    let engine = Engine::start(&root);
    selected(&engine, project);
    let versions = command(&engine, project, json!({"type":"versions"}));
    assert_eq!(versions["versions"], existing["versions"]);
    let summary = command(
        &engine,
        project,
        json!({"type":"request","request":{"type":"summary"}}),
    );
    assert_eq!(summary["runtime"]["status"], "unprepared");
    let page = command(&engine, project, json!({"type":"runs","selectedRunId":run}));
    assert_eq!(page["selectedRun"]["id"], *run);
    assert_eq!(page["runs"][0]["status"], "succeeded");
    let detail = command(
        &engine,
        project,
        json!({"type":"request","request":{"type":"read_run","runId":run}}),
    );
    assert_eq!(detail["assets"][0], existing["file"]);
    let feedback = json!({"type":"feedback","runId":run,"assetId":existing["file"]["id"]});
    let sent = command(&engine, project, feedback.clone());
    assert!(sent["text"]
        .as_str()
        .unwrap()
        .contains(existing["file"]["sha256"].as_str().unwrap()));
    let path = Path::new(sent["path"].as_str().unwrap());
    assert!(path.starts_with(&root));
    assert_eq!(fs::read_to_string(path).unwrap(), "测试成果");
    fs::write(path, "changed").unwrap();
    let invalid=engine.request(json!({"id":"tampered","comfyWorkspace":{"type":"feedback","projectId":project,"runId":run,"assetId":existing["file"]["id"]}}));
    assert!(invalid["error"].is_string());
    let wrong = engine
        .request(json!({"id":"wrong","comfyWorkspace":{"type":"runs","projectId":"missing"}}));
    assert!(wrong["error"].is_string());
    drop(engine);
    assert_eq!(
        legacy(&root, "read", project)["versions"],
        versions["versions"]
    );
}
#[test]
fn unfinished_native_submission_fences_deletion_but_clean_projects_can_close_and_delete() {
    for mode in ["pending", "seed"] {
        let base = root();
        let existing = legacy(&base, mode, "");
        let id = existing["projectId"].as_str().unwrap();
        let path = base.join("图像项目");
        let engine = Engine::start(&base);
        selected(&engine, id);
        let _ = command(&engine, id, json!({"type":"versions"}));
        let _ = command(&engine, id, json!({"type":"close"}));
        let reply=engine.request(json!({"id":"remove","envelope":{"id":"remove","command":{"type":"delete_project","projectId":id,"confirmedRoot":path}}}));
        if mode == "pending" {
            assert!(
                reply["error"]
                    .as_str()
                    .is_some_and(|s| s.contains("状态待核对")),
                "{reply}"
            );
            assert!(path.is_dir());
            assert_eq!(
                command(&engine, id, json!({"type":"versions"}))["versions"],
                existing["versions"]
            );
        } else {
            assert!(reply["error"].is_null(), "{reply}");
            assert!(!path.exists());
        }
    }
}
