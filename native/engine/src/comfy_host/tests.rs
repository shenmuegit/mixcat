use super::*;
use crate::comfy_runtime::{
    process::tests::{manifest, FixtureIo, Launcher},
    start_selected_runtime,
    updates::EXTENSION_FILES,
};
use std::{fs, thread, time::Duration};

fn fixture() -> PathBuf {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime/verification/comfy-host")
        .join(crate::registration::id().unwrap());
    crate::paths::check_root(&path).unwrap();
    fs::create_dir_all(&path).unwrap();
    path
}
#[test]
fn first_workspace_reads_share_one_owner_while_the_view_mounts() {
    let root = fixture();
    let slot = Arc::new(Slot::new(&root, "project", Arc::default()));
    let start = Arc::new(std::sync::Barrier::new(4));
    let reads = ["summary", "versions", "runs", "list"].map(|kind| {
        let slot = slot.clone();
        let start = start.clone();
        thread::spawn(move || {
            start.wait();
            match kind {
                "summary" => slot.request(&json!({"type":"summary"}), &json!({"kind":"user"})),
                "list" => slot.command(&json!({"op":"list"}), true),
                _ => slot.command(&json!({"type":kind}), false),
            }
        })
    });
    let results = reads.map(|job| job.join().unwrap());
    for result in results {
        result.unwrap();
    }
    slot.close(false).unwrap();
}

#[test]
fn desktop_callback_can_admit_a_native_submission_and_reopen_its_verified_output() {
    let root = fixture();
    let bridge = Arc::new(crate::comfy_rpc::Bridge::default());
    let epoch = bridge
        .control(&json!({"comfyConnect":true}))
        .unwrap()
        .unwrap()["generation"]
        .clone();
    let slot = Arc::new(Slot::new(&root, "project", bridge.clone()));
    let workspace = slot.current().unwrap();
    // Inject only the official installation and process boundary. The store,
    // broker, editor protocol, signed HTTP request and saved run are real.
    let assets = root.join("assets");
    fs::create_dir_all(&assets).unwrap();
    fs::write(assets.join("runtime-manifest.json"), manifest().to_string()).unwrap();
    for file in EXTENSION_FILES {
        let target = assets.join("mixcat").join(file);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::copy(native::assets().unwrap().join("mixcat").join(file), target).unwrap();
    }
    workspace
        .host
        .launch(|mut options| {
            options.preparation_io = Some(Arc::new(FixtureIo));
            options.launcher = Some(Arc::new(Launcher));
            start_selected_runtime(workspace.service.store.clone(), &assets, options, None)
        })
        .unwrap();
    struct FixtureGuard(Arc<Slot>);
    impl Drop for FixtureGuard {
        fn drop(&mut self) {
            if let Ok(w) = self.0.workspace.try_lock() {
                if let Some(native) = w.as_ref().and_then(|w| w.host.running()) {
                    let url = format!(
                        "{}/test/exit",
                        native.session.instance["origin"].as_str().unwrap()
                    );
                    let _ = ureq::Agent::config_builder()
                        .proxy(None)
                        .timeout_global(Some(Duration::from_secs(3)))
                        .build()
                        .new_agent()
                        .get(&url)
                        .call();
                }
            }
        }
    }
    let _guard = FixtureGuard(slot.clone());
    drop(workspace);
    let post = |v: Value| bridge.control(&v).unwrap().unwrap();
    let next = || post(json!({"subscribeComfy":epoch}));
    let answer = |msg: &Value, result: Value| {
        assert_eq!(
            post(
                json!({"comfyReply":{"type":"comfy_reply","generation":epoch,"projectId":"project","id":msg["id"],"result":result}})
            ),
            true
        )
    };
    let read = |slot: Arc<Slot>| {
        thread::spawn(move || slot.request(&json!({"type":"read_graph"}), &json!({"kind":"user"})))
    };
    let pending = read(slot.clone());
    let open = next();
    assert_eq!(open["request"]["type"], "open_project");
    assert!(!open.to_string().contains("token"));
    let instance = &open["instanceId"];
    let origin = open["request"]["origin"].as_str().unwrap();
    let generation = &open["request"]["generationId"];
    let key = format!("legacy-workflow-backup:{}", generation.as_str().unwrap());
    let backup = || {
        slot.current()
            .unwrap()
            .service
            .store
            .lock()
            .unwrap()
            .runtime_record(&key)
            .unwrap()
    };
    let legacy =
        json!({"local":{"Comfy.OpenWorkflowsPaths:one":"old"},"session":{"workflow":"original"}});
    let storage = json!({"type":"storage","generation":epoch,"projectId":"project",
        "instanceId":instance,"generationId":generation,"acquired":legacy});
    for (field, value) in [
        ("generation", json!("expired")),
        ("instanceId", json!("replaced")),
        ("generationId", json!("other")),
        ("acquired", json!({"local":{"unrelated":"x"},"session":{}})),
        ("acquired", json!({"local":{},"session":{"workflow":42}})),
        ("acquired", json!({"local":{},"session":{},"extra":{}})),
    ] {
        let mut invalid = storage.clone();
        invalid[field] = value;
        assert!(slot.guest(&invalid).is_err());
    }
    let mut empty = storage.clone();
    empty["acquired"] = json!({"local":{},"session":{}});
    assert_eq!(slot.guest(&empty).unwrap(), json!({"ok":true}));
    assert_eq!(backup(), None);
    assert_eq!(slot.guest(&storage).unwrap(), json!({"ok":true}));
    answer(&open, json!({"ready":false}));
    assert!(pending.join().unwrap().is_err());
    assert_eq!(backup(), Some(legacy.clone()));
    let pending = read(slot.clone());
    let retry = next();
    assert_eq!(retry["request"]["type"], "open_project");
    assert_eq!(retry["instanceId"], *instance);
    let mut changed = storage.clone();
    changed["acquired"]["session"]["workflow"] = json!("new");
    assert_eq!(slot.guest(&changed).unwrap(), json!({"ok":true}));
    assert_eq!(backup(), Some(legacy));
    answer(&retry, json!({"ready":true,"instanceId":instance}));
    let graph = next();
    assert!(slot.guest(&storage).is_err());
    assert_eq!(graph["request"]["type"], "read_graph");
    let observation = json!({"projectId":"project","instanceId":instance,"workflowId":"graph","tabId":"tab","revision":"r1"});
    let view = json!({"workflow":{"nodes":[]},"observation":observation,"subgraphPath":[],"selectedNodeIds":[]});
    answer(&graph, view.clone());
    assert_eq!(pending.join().unwrap().unwrap(), view);
    let request = json!({"type":"queue_graph","requestId":"stable","expected":observation});
    let pending = {
        let slot = slot.clone();
        let request = request.clone();
        thread::spawn(move || slot.request(&request, &json!({"kind":"user"})))
    };
    let check = next();
    assert_eq!(check["request"]["type"], "read_graph");
    answer(&check, view);
    let queue = next();
    assert_eq!(queue["request"]["type"], "native_queue");
    let mut admit = json!({"type":"admit","generation":"expired","projectId":"project","instanceId":instance,
        "sessionId":queue["request"]["sessionId"],"source":observation,
        "payload":{"client_id":"native","prompt":{},"extra_data":{"comfy_usage_source":"comfyui-frontend","extra_pnginfo":{"workflow":{}}}}});
    assert!(slot.guest(&admit).is_err());
    admit["generation"] = epoch.clone();
    let submitted = slot.guest(&admit).unwrap();
    assert_eq!(submitted["status"], 200);
    answer(&queue, json!({"ok":true}));
    let run = pending.join().unwrap().unwrap();
    assert_eq!(run["status"], "queued");
    assert_eq!(run["promptId"], submitted["body"]["prompt_id"]);
    assert!(slot.guest(&admit).is_err());
    let replay = slot.request(&request, &json!({"kind":"user"})).unwrap();
    assert_eq!(replay["id"], run["id"]);
    let checkpoint = json!({"projectId":"project","instanceId":instance,"savedTabs":{"paths":[],"activePath":null},
        "snapshot":{"tabs":[],"active":null,"local":{"theme":"dark"},"session":{}}});
    assert!(slot.detach("expired", &checkpoint).is_err());
    let mut unsaved = checkpoint.clone();
    unsaved["snapshot"]["tabs"] = json!([{"path":"changed","temporary":false,"modified":true}]);
    assert!(slot.detach(epoch.as_str().unwrap(), &unsaved).is_err());
    slot.detach(epoch.as_str().unwrap(), &checkpoint).unwrap();
    post(json!({"comfyDisconnect":epoch}));
    assert!(slot.guest(&admit).is_err());
    let directory = root.join(".mixcat/comfy/data/output");
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("fixture.png"), b"first").unwrap();
    let url = format!(
        "{origin}/test/succeed?id={}",
        run["promptId"].as_str().unwrap()
    );
    let agent = ureq::Agent::config_builder()
        .proxy(None)
        .timeout_global(Some(Duration::from_secs(5)))
        .build()
        .new_agent();
    agent.get(&url).call().unwrap();
    // The engine must retain the output even if the editor has no subscriber.
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        let saved = slot
            .current()
            .unwrap()
            .service
            .store
            .lock()
            .unwrap()
            .get_run(run["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        if saved["status"] == "succeeded" {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{saved}");
        thread::sleep(Duration::from_millis(50));
    }
    let epoch = post(json!({"comfyConnect":true}))["generation"].clone();
    let next = || post(json!({"subscribeComfy":epoch}));
    let answer = |msg: &Value, result: Value| {
        assert_eq!(
            post(
                json!({"comfyReply":{"type":"comfy_reply","generation":epoch,"projectId":"project","id":msg["id"],"result":result}})
            ),
            true
        )
    };
    let pending = read(slot.clone());
    let reopen = next();
    assert_eq!(reopen["request"]["type"], "open_project");
    assert_eq!(reopen["request"]["workspace"], checkpoint["snapshot"]);
    assert_eq!(&reopen["instanceId"], instance);
    answer(&reopen, json!({"ready":true,"instanceId":instance}));
    answer(
        &next(),
        json!({"workflow":{"nodes":[]},"observation":observation,"subgraphPath":[],"selectedNodeIds":[]}),
    );
    pending.join().unwrap().unwrap();
    let read_run = json!({"type":"read_run","runId":run["id"]});
    let completed = slot.request(&read_run, &json!({"kind":"user"})).unwrap();
    assert_eq!(completed["status"], "succeeded");
    fs::write(directory.join("fixture.png"), b"next").unwrap();
    let path = verified_path(&root, &completed["assets"][0]).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"first");
    let closing = {
        let slot = slot.clone();
        thread::spawn(move || slot.close(false))
    };
    let close = next();
    assert_eq!(close["request"]["type"], "close_project");
    answer(&close, json!({"paths":[],"activePath":null}));
    closing.join().unwrap().unwrap();
    let reopened = slot.request(&read_run, &json!({"kind":"user"})).unwrap();
    assert_eq!(reopened["assets"], completed["assets"]);
    slot.close(false).unwrap();
}
