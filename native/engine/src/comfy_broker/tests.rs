use super::*;
use crate::{comfy_runs::RunHost, comfy_store::ComfyStore};
use base64::Engine;
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

struct Host(Value);
impl RunHost for Host {
    fn profiles(&self) -> Result<Value, String> {
        Ok(json!([self.0]))
    }
    fn with_credential(
        &self,
        _id: &str,
        _revision: u64,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Value> {
        action(&json!({"profile":self.0,"key":"fake-only-key"}))
    }
    fn native_queue(
        &self,
        _expected: &Value,
        _request_id: &str,
        _actor: &Value,
    ) -> Result<Value, String> {
        Err("unused".into())
    }
}
fn fixture() -> PathBuf {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification")
        .join(format!(
            "comfy-broker-{}",
            crate::registration::id().unwrap()
        ));
    crate::paths::check_root(&path).unwrap();
    fs::create_dir_all(&path).unwrap();
    path
}
fn substitute(value: &Value, from: &str, to: &str) -> Value {
    match value {
        Value::String(value) => json!(value.replace(from, to)),
        Value::Array(items) => json!(items
            .iter()
            .map(|value| substitute(value, from, to))
            .collect::<Vec<_>>()),
        Value::Object(items) => Value::Object(
            items
                .iter()
                .map(|(name, value)| (name.clone(), substitute(value, from, to)))
                .collect(),
        ),
        value => value.clone(),
    }
}
fn read_vendor_request(stream: impl Read) -> Vec<u8> {
    use std::io::{BufRead, BufReader};
    let mut request = BufReader::new(stream);
    let mut header = String::new();
    let mut length = None;
    loop {
        header.clear();
        assert!(request.read_line(&mut header).unwrap() > 0);
        if header == "\r\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = Some(value.trim().parse::<usize>().unwrap());
            }
        }
    }
    // The client can send headers and JSON in separate writes. Closing with
    // unread body bytes can reset the connection before the reply arrives.
    let mut body = vec![0; length.unwrap()];
    request.read_exact(&mut body).unwrap();
    body
}

#[test]
fn vendor_waits_for_the_entire_request_when_headers_and_body_arrive_separately() {
    let header = b"POST /chat HTTP/1.1\r\nContent-Length: 7\r\n\r\n";
    let body = br#"{"a":1}"#;
    let request = read_vendor_request(header.as_slice().chain(body.as_slice()));
    assert_eq!(request, body);
}
#[test]
fn comfy_broker_real_http_authentication_jobs_artifact_integrity_and_close_match_typescript() {
    let directory = fixture();
    let oracle = crate::test_oracle::run(
        "native/engine/tests/comfy-broker-oracle.ts",
        "http",
        &directory,
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let vendor = format!("http://{}", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let posts = Arc::new(AtomicUsize::new(0));
    let counted = posts.clone();
    let worker = thread::spawn(move || {
        while !stopped.load(Ordering::SeqCst) {
            let (mut stream, _) = match listener.accept() {
                Ok(value) => value,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                Err(_) => break,
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let payload = read_vendor_request(&mut stream);
            assert!(serde_json::from_slice::<Value>(&payload)
                .unwrap()
                .is_object());
            counted.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"choices":[{"message":{"content":"through broker"}}]}"#;
            let _=write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
        }
    });
    let root = directory.join("rust");
    fs::create_dir(&root).unwrap();
    let store = ComfyStore::open(&root, "p").unwrap();
    store.begin_operation("queue", "queue").unwrap();
    let staged = store
        .stage_run(
            "queue",
            &oracle["observation"],
            &oracle["payload"],
            &json!({"kind":"user"}),
        )
        .unwrap();
    let prompt = staged["run"]["promptId"].as_str().unwrap().to_owned();
    store
        .finish_submission(
            "queue",
            Some(&json!({"status":200,"body":{"prompt_id":prompt}})),
        )
        .unwrap();
    let actual_root = store.root.clone();
    let mut other_prompts = Vec::new();
    for (name, instance, marker) in [
        ("peer", "i", "$PEER"),
        ("foreign-instance", "foreign", "$FOREIGN"),
    ] {
        store.begin_operation(name, name).unwrap();
        let mut observation = oracle["observation"].clone();
        observation["instanceId"] = json!(instance);
        let staged = store
            .stage_run(
                name,
                &observation,
                &oracle["payload"],
                &json!({"kind":"user"}),
            )
            .unwrap();
        let prompt = staged["run"]["promptId"].as_str().unwrap().to_string();
        store
            .finish_submission(
                name,
                Some(&json!({"status":200,"body":{"prompt_id":prompt}})),
            )
            .unwrap();
        other_prompts.push((marker.to_string(), prompt));
    }
    let input = actual_root.join(".mixcat/comfy/data/input/reference.png");
    fs::create_dir_all(input.parent().unwrap()).unwrap();
    fs::write(&input, [137, 80, 78, 71, 13, 10, 26, 10]).unwrap();
    let generation = actual_root.join(".mixcat/comfy/generations/current/data/input/reference.png");
    fs::create_dir_all(generation.parent().unwrap()).unwrap();
    fs::write(generation, [137, 80, 78, 71, 13, 10, 26, 10]).unwrap();
    let runs = ComfyRuns::new(
        Arc::new(Mutex::new(store)),
        Arc::new(Host(substitute(&oracle["profile"], "$VENDOR", &vendor))),
    )
    .unwrap();
    let mut broker = ComfyBroker::start(runs.clone(), "i").unwrap();
    assert!(broker.origin.starts_with("http://127.0.0.1:"));
    assert_eq!(broker.token.len(), 64);
    assert_eq!(
        broker.descriptor(),
        json!({"origin":broker.origin,"token":broker.token})
    );
    let mut markers = vec![
        ("$TOKEN".to_owned(), broker.token.clone()),
        ("$PROMPT".into(), prompt),
        ("$ROOT".into(), actual_root.to_string_lossy().into_owned()),
    ];
    markers.extend(other_prompts);
    let client: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    for original in oracle["steps"].as_array().unwrap() {
        let mut step = original.clone();
        for (from, to) in &markers {
            step = substitute(&step, from, to);
        }
        if step["drain"] == true {
            runs.drain().unwrap();
        }
        if step["tamper"] == true {
            fs::write(&input, "changed").unwrap();
        }
        if let Some(data) = step["recordData"].as_str() {
            runs.store
                .lock()
                .unwrap()
                .save_runtime_records(&json!({"instance-data:i":data}))
                .unwrap();
        }
        let url = format!("{}{}", broker.origin, step["path"].as_str().unwrap());
        let mut response = if step["method"] == "POST" {
            let mut request = client.post(&url);
            for (name, value) in step["headers"].as_object().unwrap() {
                request = request.header(name, value.as_str().unwrap());
            }
            let body = step["raw"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| step["body"].to_string());
            request.send(body).unwrap()
        } else {
            let mut request = client.get(&url);
            for (name, value) in step["headers"].as_object().unwrap() {
                request = request.header(name, value.as_str().unwrap());
            }
            request.call().unwrap()
        };
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let cache = response
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let bytes = response.body_mut().read_to_vec().unwrap();
        let body = if content_type.starts_with("application/json") {
            serde_json::from_slice::<Value>(&bytes).unwrap()
        } else {
            json!(base64::engine::general_purpose::STANDARD.encode(bytes))
        };
        if original["expected"]["body"]["jobId"] == "$JOB"
            && !markers.iter().any(|(from, _)| from == "$JOB")
        {
            markers.push(("$JOB".into(), body["jobId"].as_str().unwrap().into()));
        }
        if original["expected"]["body"]["id"] == "$ARTIFACT"
            && !markers.iter().any(|(from, _)| from == "$ARTIFACT")
        {
            markers.push(("$ARTIFACT".into(), body["id"].as_str().unwrap().into()));
        }
        if original["expected"]["body"]["id"] == "$GENARTIFACT"
            && !markers.iter().any(|(from, _)| from == "$GENARTIFACT")
        {
            markers.push(("$GENARTIFACT".into(), body["id"].as_str().unwrap().into()));
        }
        let mut actual = json!({"status":status,"type":content_type,"cache":cache,"body":body});
        for (to, from) in &markers {
            actual = substitute(&actual, from, to);
        }
        assert_eq!(actual, original["expected"], "Broker step: {original}");
    }
    assert_eq!(
        posts.load(Ordering::SeqCst),
        oracle["posts"].as_u64().unwrap() as usize
    );
    let mut other = ComfyBroker::start(runs.clone(), "i").unwrap();
    assert_ne!(other.token, broker.token);
    let response = client
        .get(format!("{}/v1/connections", other.origin))
        .header("Authorization", format!("Bearer {}", broker.token))
        .header("X-Mixcat-Instance", "i")
        .call()
        .unwrap();
    assert_eq!(response.status().as_u16(), 403);
    let mut incomplete =
        std::net::TcpStream::connect(broker.origin.trim_start_matches("http://")).unwrap();
    write!(incomplete,"POST /v1/jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nX-Mixcat-Instance: i\r\nX-Mixcat-Prompt: {}\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n\r\n{{",broker.token,markers.iter().find(|(name,_)|name=="$PROMPT").unwrap().1).unwrap();
    thread::sleep(Duration::from_millis(30));
    let origin = broker.origin.clone();
    let closing = std::time::Instant::now();
    broker.close().unwrap();
    assert!(closing.elapsed() < Duration::from_secs(2));
    broker.close().unwrap();
    assert!(client.get(&origin).call().is_err());
    let response = client
        .get(format!("{}/v1/connections", other.origin))
        .header("Authorization", format!("Bearer {}", other.token))
        .header("X-Mixcat-Instance", "i")
        .call()
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    other.close().unwrap();
    runs.close().unwrap();
    drop(runs);
    stop.store(true, Ordering::SeqCst);
    worker.join().unwrap();
}

#[test]
fn comfy_broker_releases_host_when_the_last_run_owner_finishes_a_callback() {
    use std::sync::{mpsc, Condvar};
    struct ClosingHost {
        broker: Mutex<Option<ComfyBroker>>,
        entered: mpsc::Sender<()>,
        done: mpsc::Sender<()>,
        gate: Arc<(Mutex<bool>, Condvar)>,
    }
    impl RunHost for ClosingHost {
        fn profiles(&self) -> Result<Value, String> {
            self.entered.send(()).unwrap();
            let (lock, changed) = &*self.gate;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = changed.wait(open).unwrap();
            }
            Ok(json!([]))
        }
        fn with_credential(
            &self,
            _id: &str,
            _revision: u64,
            _action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
        ) -> Result<Value, Value> {
            Err(Value::Null)
        }
        fn native_queue(
            &self,
            _expected: &Value,
            _request_id: &str,
            _actor: &Value,
        ) -> Result<Value, String> {
            Err("unused".into())
        }
    }
    impl Drop for ClosingHost {
        fn drop(&mut self) {
            if let Some(mut broker) = self.broker.get_mut().unwrap().take() {
                broker.close().unwrap();
            }
            let _ = self.done.send(());
        }
    }
    let root = fixture();
    let store = Arc::new(Mutex::new(ComfyStore::open(&root, "p").unwrap()));
    let (entered, reached) = mpsc::channel();
    let (done, closed) = mpsc::channel();
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let host = Arc::new(ClosingHost {
        broker: Mutex::new(None),
        entered,
        done,
        gate: gate.clone(),
    });
    let runs = ComfyRuns::new(store, host.clone()).unwrap();
    let broker = ComfyBroker::start(runs.clone(), "i").unwrap();
    let origin = broker.origin.clone();
    let token = broker.token.clone();
    *host.broker.lock().unwrap() = Some(broker);
    let client = thread::spawn(move || {
        let _ = ureq::get(format!("{origin}/v1/connections"))
            .header("Authorization", format!("Bearer {token}"))
            .header("X-Mixcat-Instance", "i")
            .call();
    });
    reached.recv_timeout(Duration::from_secs(3)).unwrap();
    drop(runs);
    drop(host);
    let (lock, changed) = &*gate;
    *lock.lock().unwrap() = true;
    changed.notify_all();
    closed
        .recv_timeout(Duration::from_secs(2))
        .expect("Broker shutdown must not wait for its own blocking callback");
    client.join().unwrap();
}
