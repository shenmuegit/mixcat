use super::{
    tests::{fixture_path, stage},
    *,
};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::Path,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::{Duration, Instant},
};

#[derive(Default)]
struct Gate {
    open: Mutex<bool>,
    changed: Condvar,
}
impl Gate {
    fn release(&self) {
        *self.open.lock().unwrap() = true;
        self.changed.notify_all();
    }
    fn wait(&self) {
        let (_guard, result) = self
            .changed
            .wait_timeout_while(self.open.lock().unwrap(), Duration::from_secs(15), |open| {
                !*open
            })
            .unwrap();
        assert!(!result.timed_out(), "fixture gate timed out");
    }
}
fn until(action: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !action() {
        assert!(Instant::now() < deadline, "fixture condition timed out");
        thread::sleep(Duration::from_millis(2));
    }
}
struct Response {
    status: u16,
    body: Vec<u8>,
    disconnect: bool,
    headers: Vec<(String, String)>,
}
impl Response {
    fn json(value: Value) -> Self {
        Self {
            status: 200,
            body: value.to_string().into_bytes(),
            disconnect: false,
            headers: Vec::new(),
        }
    }
    fn bytes(body: Vec<u8>) -> Self {
        Self {
            status: 200,
            body,
            disconnect: false,
            headers: Vec::new(),
        }
    }
}
struct Server {
    base: String,
    seen: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Server {
    fn new(handler: impl Fn(&str) -> Response + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let handler = Arc::new(handler);
        let worker = thread::spawn(move || {
            let mut workers = Vec::new();
            while !stopped.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(value) => value,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(error) => panic!("{error}"),
                };
                let handler = handler.clone();
                let requests = requests.clone();
                workers.push(thread::spawn(move || {
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut first = String::new();
                    reader.read_line(&mut first).unwrap();
                    let mut length = 0;
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" || line.is_empty() {
                            break;
                        }
                        let (name, value) = line.split_once(':').unwrap();
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                    }
                    let mut body = vec![0; length];
                    reader.read_exact(&mut body).unwrap();
                    requests.lock().unwrap().push(first.trim().into());
                    let response = handler(first.trim());
                    if response.disconnect {
                        return;
                    }
                    let mut headers = format!(
                        "HTTP/1.1 {} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n",
                        response.status,
                        response.body.len()
                    );
                    for (name, value) in response.headers {
                        headers.push_str(&format!("{name}: {value}\r\n"));
                    }
                    headers.push_str("\r\n");
                    let _ = stream.write_all(headers.as_bytes());
                    let _ = stream.write_all(&response.body);
                }));
            }
            for worker in workers {
                worker.join().unwrap();
            }
        });
        Self {
            base,
            seen,
            stop,
            worker: Some(worker),
        }
    }
    fn count(&self, method: &str) -> usize {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|line| line.starts_with(method))
            .count()
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(worker) = self.worker.take() {
            worker.join().unwrap();
        }
    }
}

struct Host {
    profile: Value,
}
impl Host {
    fn new(base: &str, protocol: &str) -> Self {
        Self {
            profile: json!({"id":"connection","name":"Test","protocol":protocol,"baseUrl":base,"revision":1,"credentialRevision":1,"configured":true,"allowInsecureHttp":true,"models":{"text":"text-model","image":"image-model","video":"video-model"}}),
        }
    }
}
impl RunHost for Host {
    fn profiles(&self) -> Result<Value, String> {
        Ok(json!([self.profile]))
    }
    fn with_credential(
        &self,
        _id: &str,
        _revision: u64,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Value> {
        action(&json!({"profile":self.profile,"key":"fake-only-key"}))
    }
    fn native_queue(
        &self,
        _expected: &Value,
        _request: &str,
        _actor: &Value,
    ) -> Result<Value, String> {
        Err("unused".into())
    }
}
fn input(run: &Value, kind: &str) -> Value {
    json!({"instanceId":"i","promptId":run["promptId"],"nodeId":"1","sequence":0,"connectionId":"connection","connectionRevision":1,"kind":kind,"model":format!("{kind}-model"),"mode":"text","prompt":"hello","parameters":{}})
}
fn fixture(
    kind: &str,
    host: Arc<dyn RunHost>,
) -> (PathBuf, Arc<Mutex<ComfyStore>>, Value, Arc<ComfyRuns>) {
    let root = fixture_path("runs-regression");
    let store = Arc::new(Mutex::new(ComfyStore::open(&root, "p").unwrap()));
    let run = stage(&store.lock().unwrap(), kind);
    let runs = ComfyRuns::new(store.clone(), host).unwrap();
    (root, store, run, runs)
}
fn oracle(mode: &str) -> Value {
    crate::test_oracle::run(
        "native/engine/tests/comfy-runs-oracle.ts",
        mode,
        &fixture_path("runs-regression-oracle"),
    )
}
fn seed_remote(store: &ComfyStore, run: &Value, waiting: bool) {
    store.insert_provider_job(&json!({"id":"saved-job","runId":run["id"],"fingerprint":"saved-fingerprint","input":input(run,"video"),"credentialRevision":1,"status":"remote_running","createdAt":now(),"updatedAt":now(),"waiting":waiting,"assets":[],"remote":{"protocol":"ark-video","id":"known-video"},"nextPollAt":0})).unwrap();
}

#[test]
#[cfg(windows)]
fn restore_legacy_connection_preserves_the_accepted_job_and_downloads_without_a_create() {
    use crate::comfy_host::Slot;
    use base64::Engine as _;
    let root = fixture_path("legacy-connection");
    let store = ComfyStore::open(&root, "p").unwrap();
    let run = stage(&store, "video");
    seed_remote(&store, &run, false);
    let origin = Arc::new(std::sync::OnceLock::<String>::new());
    let registered = origin.clone();
    let server = Server::new(move |line| {
        if line.starts_with("GET /result.mp4 ") {
            return Response::bytes(b"0000ftypisom0000".to_vec());
        }
        assert!(line.starts_with("GET ") && line.contains("known-video"));
        Response::json(
            json!({"id":"known-video","status":"succeeded","content":{"video_url":format!("{}/result.mp4",registered.get().unwrap())}}),
        )
    });
    origin.set(server.base.clone()).unwrap();
    let profile = json!({"id":"connection","name":"Existing","baseUrl":format!("{}/",server.base),"protocol":"ark","models":{"video":"video-model"},"configured":true,"revision":1,"credentialRevision":1});
    let path = root.join(".mixcat/comfy/providers.json");
    let legacy =
        base64::engine::general_purpose::STANDARD.encode(b"v10-opaque-original-client-data");
    fs::write(
        &path,
        json!({"version":1,"entries":[{"profile":profile,"ciphertext":legacy}]}).to_string(),
    )
    .unwrap();
    drop(store);
    let slot = Slot::new(&root, "p", Arc::default());
    let settings = |value: Value| slot.command(&value, true);
    let before = settings(json!({"op":"list"})).unwrap();
    assert!(settings(json!({"op":"remove","id":"connection","expectedRevision":1})).is_err());
    let restore = json!({"op":"restore","projectId":"p","id":"connection","expectedRevision":1,"credentialRevision":1,
        "protocol":"ark","baseUrl":profile["baseUrl"],"allowInsecureHttp":true,"key":"synthetic-existing-key"});
    for (field, wrong) in [
        ("protocol", json!("vidu")),
        ("baseUrl", json!("https://unrelated.invalid/")),
        ("expectedRevision", json!(2)),
        ("allowInsecureHttp", json!(false)),
        ("credentialRevision", json!(2)),
        ("models", json!({})),
    ] {
        let mut changed = restore.clone();
        changed[field] = wrong;
        assert!(settings(changed).is_err());
    }
    let profiles = settings(restore.clone()).unwrap();
    assert_eq!(before[0]["configured"], false);
    assert_eq!(profiles, json!([profile]));
    assert!(settings(restore).is_err());
    let data = fs::read_to_string(&path).unwrap();
    assert!(data.contains(&legacy));
    assert!(!data.contains("synthetic-existing-key"));
    let id = &run["id"];
    let read = || {
        slot.request(
            &json!({"type":"read_run","runId":id}),
            &json!({"kind":"user"}),
        )
        .unwrap()
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    let recovered = loop {
        let view = read();
        if view["recoveredAssets"][0].is_object() {
            break view;
        }
        assert!(Instant::now() < deadline, "{view}");
        thread::sleep(Duration::from_millis(100));
    };
    assert!(!recovered.to_string().contains("synthetic-existing-key"));
    let output =
        crate::comfy_artifacts::verified_path(&root, &recovered["recoveredAssets"][0]).unwrap();
    assert_eq!(fs::read(output).unwrap(), b"0000ftypisom0000");
    slot.close(false).unwrap();
    assert_eq!(read()["recoveredAssets"], recovered["recoveredAssets"]);
    assert_eq!(server.count("GET "), 2);
    assert_eq!(server.count("POST "), 0);
    slot.close(false).unwrap();
}

#[test]
fn comfy_runs_lost_acceptance_remains_uncertain_across_reopen_without_another_create() {
    let expected = oracle("uncertain");
    let server = Server::new(|_| {
        let mut response = Response::json(json!({}));
        response.disconnect = true;
        response
    });
    let host = Arc::new(Host::new(&server.base, "ark"));
    let (root, store, run, runs) = fixture("text", host.clone());
    let accepted = runs.submit(&input(&run, "text")).unwrap();
    runs.drain().unwrap();
    runs.close().unwrap();
    store.lock().unwrap().close().unwrap();
    let reopened = Arc::new(Mutex::new(ComfyStore::open(root, "p").unwrap()));
    let runs = ComfyRuns::new(reopened, host).unwrap();
    runs.read(text(&run["id"])).unwrap();
    let replay = runs.submit(&input(&run, "text")).unwrap();
    let job = runs.job(text(&replay["jobId"])).unwrap();
    assert_eq!(
        json!({"same":replay["jobId"]==accepted["jobId"],"status":job["status"],"failure":job["failure"]["outcome"],"guard":runs.assert_mutable("connection",1).unwrap_err(),"posts":server.count("POST ")}),
        expected
    );
    runs.close().unwrap();
}

#[test]
fn comfy_runs_saved_image_source_recovers_without_regeneration_and_stays_intermediate() {
    let expected = oracle("image-source");
    let available = Arc::new(AtomicBool::new(false));
    let downloaded = available.clone();
    let origin = Arc::new(Mutex::new(String::new()));
    let response_origin = origin.clone();
    let server = Server::new(move |line| {
        if line.starts_with("POST ") {
            Response::json(
                json!({"data":[{"url":format!("{}/image.png",response_origin.lock().unwrap())}]}),
            )
        } else if downloaded.load(Ordering::SeqCst) {
            Response::bytes(vec![0x89, b'P', b'N', b'G', 13, 10, 26, 10])
        } else {
            let mut response = Response::json(json!({}));
            response.status = 503;
            response
        }
    });
    *origin.lock().unwrap() = server.base.clone();
    let host = Arc::new(Host::new(&server.base, "ark"));
    let (root, store, run, runs) = fixture("image", host.clone());
    let accepted = runs.submit(&input(&run, "image")).unwrap();
    runs.drain().unwrap();
    let first = runs.job(text(&accepted["jobId"])).unwrap();
    assert_eq!(first["status"], expected["first"]["status"], "{first}");
    assert!(!first.to_string().contains("/image.png"));
    runs.close().unwrap();
    store.lock().unwrap().close().unwrap();
    available.store(true, Ordering::SeqCst);
    thread::sleep(Duration::from_millis(5100));
    let reopened = Arc::new(Mutex::new(ComfyStore::open(root, "p").unwrap()));
    let runs = ComfyRuns::new(reopened, host).unwrap();
    let view = runs.read(text(&run["id"])).unwrap();
    let job = runs.job(text(&accepted["jobId"])).unwrap();
    assert_eq!(
        json!({"first":{"status":first["status"],"failure":first["failure"]["outcome"],"assets":first["assets"].as_array().unwrap().len()},"after":{"status":job["status"],"bytes":job["assets"].as_array().unwrap().iter().map(|asset|asset["bytes"].clone()).collect::<Vec<_>>(),"mime":job["assets"].as_array().unwrap().iter().map(|asset|asset["mime"].clone()).collect::<Vec<_>>(),"waiting":job["waiting"]},"run":{"status":view["status"],"assets":view["assets"].as_array().unwrap().len(),"recoveredAssets":view["recoveredAssets"].as_array().unwrap().len()},"posts":server.count("POST "),"transfers":server.count("GET ")}),
        expected
    );
    runs.close().unwrap();
}

#[test]
fn comfy_runs_remote_cancellation_distinguishes_confirmed_cancellation_from_record_deletion() {
    for (mode, protocol) in [("cancel", "vidu"), ("delete", "minimax-global")] {
        let expected = oracle(mode);
        let server = Server::new(|line| {
            if line.contains("/cancel ") {
                Response::json(json!({}))
            } else if line.starts_with("DELETE ") {
                Response::json(json!({"action":"deleted"}))
            } else if line.starts_with("POST ") {
                Response::json(
                    json!({"task_id":"cancel-known","id":"cancel-known","base_resp":{"status_code":0}}),
                )
            } else {
                Response::json(json!({"task":{"status":"queued"},"base_resp":{"status_code":0}}))
            }
        });
        let (_, _, run, runs) = fixture("video", Arc::new(Host::new(&server.base, protocol)));
        let accepted = runs.submit(&input(&run, "video")).unwrap();
        runs.drain().unwrap();
        let view = runs.stop(text(&run["id"]), "cancel_remote").unwrap();
        let job = runs.job(text(&accepted["jobId"])).unwrap();
        let seen = server.seen.lock().unwrap().clone();
        assert_eq!(
            json!({"status":job["status"],"waiting":job["waiting"],"cancelOutcome":job["cancelOutcome"],"runWaiting":view["waiting"],"posts":seen.iter().filter(|line|line.starts_with("POST ")&&!line.contains("/cancel ")).count(),"queries":server.count("GET "),"cancellations":seen.iter().filter(|line|line.starts_with("DELETE ")||line.contains("/cancel ")).count()}),
            expected
        );
        runs.close().unwrap();
    }
}

#[test]
fn comfy_runs_stop_waiting_persists_while_a_recovery_query_is_pending() {
    let entered = Arc::new(Gate::default());
    let query = entered.clone();
    let release = Arc::new(Gate::default());
    let waiting = release.clone();
    let server = Server::new(move |_| {
        query.release();
        waiting.wait();
        Response::json(json!({"id":"known-video","status":"running"}))
    });
    let (_, store, run, runs) = fixture("video", Arc::new(Host::new(&server.base, "ark")));
    seed_remote(&store.lock().unwrap(), &run, true);
    let reading = runs.clone();
    let id = text(&run["id"]).to_string();
    let reader = thread::spawn(move || reading.read(&id));
    entered.wait();
    let stopped = runs.stop(text(&run["id"]), "stop_waiting").unwrap();
    assert_eq!(stopped["waiting"], false);
    assert_eq!(runs.job("saved-job").unwrap()["waiting"], false);
    release.release();
    reader.join().unwrap().unwrap();
    assert_eq!(runs.job("saved-job").unwrap()["waiting"], false);
    runs.close().unwrap();
}

struct NativeHost {
    host: Host,
    result: Value,
    stop: Value,
    inspections: AtomicUsize,
    stops: AtomicUsize,
    entered: Option<Arc<Gate>>,
    release: Option<Arc<Gate>>,
    data: Option<String>,
}
impl NativeHost {
    fn new(result: Value, stop: Value) -> Self {
        Self {
            host: Host::new("http://127.0.0.1:1", "ark"),
            result,
            stop,
            inspections: AtomicUsize::new(0),
            stops: AtomicUsize::new(0),
            entered: None,
            release: None,
            data: None,
        }
    }
}
impl RunHost for NativeHost {
    fn profiles(&self) -> Result<Value, String> {
        self.host.profiles()
    }
    fn with_credential(
        &self,
        id: &str,
        revision: u64,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Value> {
        self.host.with_credential(id, revision, action)
    }
    fn native_queue(
        &self,
        _expected: &Value,
        _request: &str,
        _actor: &Value,
    ) -> Result<Value, String> {
        Err("unused".into())
    }
    fn native_inspect(&self, _prompt: &str) -> Result<Value, String> {
        self.inspections.fetch_add(1, Ordering::SeqCst);
        if let Some(entered) = &self.entered {
            entered.release();
        }
        if let Some(release) = &self.release {
            release.wait();
        }
        Ok(self.result.clone())
    }
    fn native_stop(&self, prompt: &str) -> Result<Value, String> {
        self.stops.fetch_add(1, Ordering::SeqCst);
        let mut result = self.stop.clone();
        if let Some(object) = result.as_object_mut() {
            object.entry("promptId").or_insert_with(|| json!(prompt));
            object.entry("instanceId").or_insert_with(|| json!("i"));
        }
        Ok(result)
    }
    fn native_data(&self) -> Option<String> {
        self.data.clone()
    }
}

#[test]
fn comfy_runs_confirmed_removal_wins_over_a_stale_inspection() {
    let entered = Arc::new(Gate::default());
    let release = Arc::new(Gate::default());
    let mut native = NativeHost::new(
        json!({"status":"queued"}),
        json!({"removed":true,"interrupted":false}),
    );
    native.entered = Some(entered.clone());
    native.release = Some(release.clone());
    let host = Arc::new(native);
    let (_, _, run, runs) = fixture("text", host.clone());
    let reading = runs.clone();
    let id = text(&run["id"]).to_string();
    let reader = thread::spawn(move || reading.read(&id));
    entered.wait();
    assert_eq!(
        runs.stop(text(&run["id"]), "stop_waiting").unwrap()["status"],
        "cancelled"
    );
    release.release();
    assert_eq!(reader.join().unwrap().unwrap()["status"], "cancelled");
    assert_eq!(
        runs.stop(text(&run["id"]), "stop_waiting").unwrap()["status"],
        "cancelled"
    );
    assert_eq!(host.stops.load(Ordering::SeqCst), 1);
    runs.close().unwrap();
}

fn database(root: &Path) -> rusqlite::Connection {
    rusqlite::Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap()
}
#[test]
fn comfy_runs_confirmed_native_removal_survives_persistence_failure_and_close_retry() {
    let host = Arc::new(NativeHost::new(
        json!({}),
        json!({"removed":true,"interrupted":false}),
    ));
    let (root, store, run, runs) = fixture("text", host.clone());
    let db = database(&root);
    db.execute_batch("CREATE TRIGGER reject_native BEFORE UPDATE ON runs WHEN json_extract(NEW.body,'$.nativeStop')='removed' BEGIN SELECT RAISE(ABORT,'private-fixture-storage-error');END;").unwrap();
    assert_eq!(
        runs.stop(text(&run["id"]), "stop_waiting").unwrap_err(),
        PERSISTENCE
    );
    assert_eq!(runs.close().unwrap_err(), PERSISTENCE);
    assert_eq!(host.stops.load(Ordering::SeqCst), 1);
    db.execute_batch("DROP TRIGGER reject_native").unwrap();
    runs.close().unwrap();
    store.lock().unwrap().close().unwrap();
    let reopened = Arc::new(Mutex::new(ComfyStore::open(root, "p").unwrap()));
    let runs = ComfyRuns::new(reopened, host.clone()).unwrap();
    assert_eq!(runs.read(text(&run["id"])).unwrap()["status"], "cancelled");
    assert_eq!(host.stops.load(Ordering::SeqCst), 1);
    runs.close().unwrap();
}

#[test]
fn comfy_runs_native_results_use_the_saved_instance_generation_and_immutable_snapshot() {
    let mut native = NativeHost::new(
        json!({"status":"succeeded","outputs":{"1":{"files":[{"filename":"result.txt","subfolder":"","type":"output"}]}}}),
        Value::Null,
    );
    native.data = Some(".mixcat/comfy/g/new/data".into());
    let (root, store, run, runs) = fixture("text", Arc::new(native));
    let old = root.join(".mixcat/comfy/g/old/data/output");
    let new = root.join(".mixcat/comfy/g/new/data/output");
    for path in [&old, &new] {
        crate::paths::check_path(path).unwrap();
        fs::create_dir_all(path).unwrap();
    }
    fs::write(old.join("result.txt"), "old-generation-result").unwrap();
    fs::write(new.join("result.txt"), "new-generation-result").unwrap();
    store.lock().unwrap().save_runtime_records(&json!({"instance-data:i":".mixcat/comfy/g/old/data","selection":{"data":".mixcat/comfy/g/new/data"}})).unwrap();
    let result = runs.read(text(&run["id"])).unwrap();
    let artifact = &result["assets"][0];
    let path = root.join(text(&artifact["relativePath"]));
    assert_eq!(fs::read_to_string(&path).unwrap(), "old-generation-result");
    fs::write(old.join("result.txt"), "overwritten").unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), "old-generation-result");
    runs.close().unwrap();
}

#[test]
fn comfy_runs_submit_uses_javascript_integer_semantics_and_rejects_closed_work_before_validation() {
    let server = Server::new(|_| {
        Response::json(json!({"choices":[{"message":{"content":"integer accepted"}}]}))
    });
    let (_, _, run, runs) = fixture("text", Arc::new(Host::new(&server.base, "ark")));
    let mut request = input(&run, "text");
    request["sequence"] = json!(0.0);
    request["connectionRevision"] = json!(1.0);
    let accepted = runs.submit(&request).unwrap();
    runs.drain().unwrap();
    let replay = runs.submit(&input(&run, "text")).unwrap();
    assert_eq!(accepted["jobId"], replay["jobId"]);
    assert_eq!(
        runs.job(text(&accepted["jobId"])).unwrap()["text"],
        "integer accepted"
    );
    assert_eq!(server.count("POST "), 1);
    runs.suspend().unwrap();
    assert_eq!(
        runs.submit(&Value::Null).unwrap_err(),
        "Provider jobs closed."
    );
    runs.close().unwrap();
}

#[test]
fn comfy_runs_native_list_refresh_is_coalesced_bounded_and_drained_on_close() {
    let entered = Arc::new(Gate::default());
    let release = Arc::new(Gate::default());
    let mut native = NativeHost::new(json!({}), Value::Null);
    native.entered = Some(entered.clone());
    native.release = Some(release.clone());
    let host = Arc::new(native);
    let (_, store, run, runs) = fixture("text", host.clone());
    {
        let store = store.lock().unwrap();
        for index in 0..6 {
            let request = format!("extra-{index}");
            store.begin_operation(&request, &request).unwrap();
            let extra = store
                .create_run(&json!({"requestId":request,"observation":run["observation"]}))
                .unwrap();
            store
                .update_run(
                    text(&extra["id"]),
                    &json!({"status":"queued","promptId":format!("prompt-{index}")}),
                )
                .unwrap();
        }
    }
    let stopped = runs.stop(text(&run["id"]), "stop_waiting").unwrap();
    assert_eq!(stopped["waiting"], false);
    let page = runs.list(None, Some(text(&run["id"]))).unwrap();
    assert_eq!(page["selectedRun"]["waiting"], false);
    until(|| host.inspections.load(Ordering::SeqCst) == 4);
    for _ in 0..5 {
        runs.list(None, None).unwrap();
    }
    assert_eq!(host.inspections.load(Ordering::SeqCst), 4);
    let closing = runs.clone();
    let done = Arc::new(AtomicBool::new(false));
    let complete = done.clone();
    let closer = thread::spawn(move || {
        let result = closing.close();
        complete.store(true, Ordering::SeqCst);
        result
    });
    thread::sleep(Duration::from_millis(20));
    assert!(!done.load(Ordering::SeqCst));
    release.release();
    closer.join().unwrap().unwrap();
    assert!(done.load(Ordering::SeqCst));
}

#[test]
fn comfy_runs_close_retains_accepted_remote_identity_through_a_failed_write() {
    let entered = Arc::new(Gate::default());
    let gate = entered.clone();
    let release = Arc::new(Gate::default());
    let waiting = release.clone();
    let server = Server::new(move |line| {
        if line.starts_with("POST ") {
            gate.release();
            waiting.wait();
            Response::json(json!({"id":"accepted-once"}))
        } else {
            Response::json(json!({"id":"accepted-once","status":"running"}))
        }
    });
    let host = Arc::new(Host::new(&server.base, "ark"));
    let (root, store, run, runs) = fixture("video", host.clone());
    let accepted = runs.submit(&input(&run, "video")).unwrap();
    entered.wait();
    runs.suspend().unwrap();
    let db = database(&root);
    db.execute_batch("CREATE TRIGGER reject_acceptance BEFORE UPDATE ON provider_jobs WHEN json_type(NEW.body,'$.remote')='object' BEGIN SELECT RAISE(ABORT,'private-acceptance-storage-error');END;").unwrap();
    let closing = runs.clone();
    let closer = thread::spawn(move || closing.close());
    release.release();
    assert_eq!(closer.join().unwrap().unwrap_err(), PERSISTENCE);
    assert_eq!(runs.close().unwrap_err(), PERSISTENCE);
    let view = runs.job(text(&accepted["jobId"])).unwrap();
    assert_eq!(view["status"], "remote_running");
    assert_eq!(view["waiting"], false);
    assert!(!view.to_string().contains("accepted-once"));
    db.execute_batch("DROP TRIGGER reject_acceptance").unwrap();
    runs.close().unwrap();
    store.lock().unwrap().close().unwrap();
    thread::sleep(Duration::from_millis(5100));
    let reopened = Arc::new(Mutex::new(ComfyStore::open(root, "p").unwrap()));
    let runs = ComfyRuns::new(reopened, host).unwrap();
    runs.read(text(&run["id"])).unwrap();
    assert_eq!(server.count("POST "), 1);
    assert_eq!(server.count("GET "), 1);
    assert!(server
        .seen
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.starts_with("GET ") && line.contains("accepted-once")));
    runs.close().unwrap();
}

#[test]
fn comfy_runs_close_drains_cancel_and_retries_only_persistence_after_confirmed_cancellation() {
    let entered = Arc::new(Gate::default());
    let gate = entered.clone();
    let release = Arc::new(Gate::default());
    let waiting = release.clone();
    let server = Server::new(move |line| {
        if line.contains("/cancel ") {
            gate.release();
            waiting.wait();
            Response::json(json!({}))
        } else {
            Response::json(json!({"task_id":"cancel-once"}))
        }
    });
    let host = Arc::new(Host::new(&server.base, "vidu"));
    let (root, store, run, runs) = fixture("video", host.clone());
    let accepted = runs.submit(&input(&run, "video")).unwrap();
    runs.drain().unwrap();
    let stopping = runs.clone();
    let job = text(&accepted["jobId"]).to_string();
    let stopper = thread::spawn(move || stopping.stop_job(&job, "cancel_remote"));
    entered.wait();
    let db = database(&root);
    db.execute_batch("CREATE TRIGGER reject_cancel BEFORE UPDATE ON provider_jobs WHEN json_type(NEW.body,'$.cancelOutcome')='text' BEGIN SELECT RAISE(ABORT,'private-cancel-storage-error');END;").unwrap();
    let closing = runs.clone();
    let closer = thread::spawn(move || closing.close());
    release.release();
    assert_eq!(stopper.join().unwrap().unwrap_err(), PERSISTENCE);
    assert_eq!(closer.join().unwrap().unwrap_err(), PERSISTENCE);
    db.execute_batch("DROP TRIGGER reject_cancel").unwrap();
    runs.close().unwrap();
    store.lock().unwrap().close().unwrap();
    let reopened = Arc::new(Mutex::new(ComfyStore::open(root, "p").unwrap()));
    let runs = ComfyRuns::new(reopened, host).unwrap();
    let result = runs.job(text(&accepted["jobId"])).unwrap();
    assert_eq!(result["status"], "cancelled");
    assert_eq!(result["cancelOutcome"], "cancelled");
    assert_eq!(result["waiting"], false);
    assert_eq!(server.count("POST "), 2);
    runs.close().unwrap();
}
