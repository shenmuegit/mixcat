use super::*;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

fn fixture() -> PathBuf {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification")
        .join(format!(
            "comfy-providers-{}",
            crate::registration::id().unwrap()
        ));
    crate::paths::check_root(&path).unwrap();
    fs::create_dir_all(&path).unwrap();
    path
}
fn replace(value: &Value, from: &str, to: &str) -> Value {
    match value {
        Value::String(text) => json!(text.replace(from, to)),
        Value::Array(items) => json!(items
            .iter()
            .map(|item| replace(item, from, to))
            .collect::<Vec<_>>()),
        Value::Object(items) => Value::Object(
            items
                .iter()
                .map(|(name, item)| (name.clone(), replace(item, from, to)))
                .collect(),
        ),
        value => value.clone(),
    }
}
fn run_mode(mode: &str) {
    use base64::Engine;
    let directory = fixture();
    let expected = crate::test_oracle::run(
        "native/engine/tests/comfy-providers-oracle.ts",
        mode,
        &directory,
    );
    let root = directory.join("rust");
    fs::create_dir(&root).unwrap();
    fs::write(
        root.join("input.png"),
        base64::engine::general_purpose::STANDARD
            .decode(expected["png"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    for file in expected["files"].as_array().unwrap() {
        let mut bytes = base64::engine::general_purpose::STANDARD
            .decode(expected["png"].as_str().unwrap())
            .unwrap();
        bytes.resize(file["bytes"].as_u64().unwrap() as usize, 0);
        fs::write(root.join(file["name"].as_str().unwrap()), bytes).unwrap();
    }
    for case in expected["cases"].as_array().unwrap() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let expanded = replace(case, "$ORIGIN", &origin);
        let summary = expanded["summary"] == true;
        let responses = expanded["responses"].as_array().unwrap().clone();
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let server_seen = seen.clone();
        let server_stop = stop.clone();
        let handle = thread::spawn(move || {
            let mut index = 0;
            while !server_stop.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(value) => value,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(error) => panic!("{error}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let first = first.split_whitespace().collect::<Vec<_>>();
                let mut length = 0;
                let mut auth = Value::Null;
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
                    if name.eq_ignore_ascii_case("authorization") {
                        auth = json!(value.trim());
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let parsed = if body.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_slice::<Value>(&body).unwrap()
                };
                server_seen.lock().unwrap().push(if summary {json!({"method":first[0],"path":first[1],"auth":auth,"bodyBytes":body.len(),"model":parsed["model"],"prompt":parsed["prompt"],"images":parsed["images"].as_array().unwrap().len()})} else {json!({"method":first[0],"path":first[1],"auth":auth,"body":parsed})});
                let response = responses
                    .get(index)
                    .cloned()
                    .unwrap_or_else(|| json!({"status":500}));
                index += 1;
                if response["hang"] == true {
                    while !server_stop.load(Ordering::SeqCst) {
                        thread::sleep(Duration::from_millis(2));
                    }
                    continue;
                }
                if response["disconnect"] == true {
                    continue;
                }
                let mut body = if let Some(bytes) = response["bytes"].as_str() {
                    base64::engine::general_purpose::STANDARD
                        .decode(bytes)
                        .unwrap()
                } else {
                    response["raw"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| response.get("body").unwrap_or(&json!({})).to_string())
                        .into_bytes()
                };
                if let Some(repeat) = response["repeatBytes"].as_u64() {
                    body=base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6pFkAAAAASUVORK5CYII=").unwrap();
                    body.resize(body.len() + repeat as usize, 0);
                }
                let mut headers = format!("HTTP/1.1 {} Fixture\r\nContent-Type: application/json\r\nConnection: close\r\n", response["status"].as_u64().unwrap_or(200));
                let mut has_length = false;
                if let Some(values) = response["headers"].as_object() {
                    for (name, value) in values {
                        if name.eq_ignore_ascii_case("content-length") {
                            has_length = true;
                        }
                        headers.push_str(&format!("{name}: {}\r\n", value.as_str().unwrap()));
                    }
                }
                if response.get("repeatBytes").is_some() {
                    headers.push_str("Transfer-Encoding: chunked\r\n");
                    has_length = true;
                }
                if !has_length {
                    headers.push_str(&format!("Content-Length: {}\r\n", body.len()));
                }
                headers.push_str("\r\n");
                let _ = stream.write_all(headers.as_bytes());
                if response["hangBody"] == true {
                    while !server_stop.load(Ordering::SeqCst) {
                        thread::sleep(Duration::from_millis(2));
                    }
                    continue;
                }
                if response.get("repeatBytes").is_some() {
                    for chunk in body.chunks(64 * 1024) {
                        if stream
                            .write_all(format!("{:x}\r\n", chunk.len()).as_bytes())
                            .and_then(|_| stream.write_all(chunk))
                            .and_then(|_| stream.write_all(b"\r\n"))
                            .is_err()
                        {
                            break;
                        }
                    }
                    let _ = stream.write_all(b"0\r\n\r\n");
                } else {
                    let _ = stream.write_all(&body);
                }
            }
        });
        let provider_root = if expanded["blockedStorage"] == true {
            let path = root.join("blocked");
            fs::create_dir(&path).unwrap();
            fs::write(path.join(".mixcat"), "blocked").unwrap();
            path
        } else {
            root.clone()
        };
        let provider = ComfyProviders::with_timeouts(
            &provider_root,
            expanded.get("timeouts").unwrap_or(&json!({})),
        )
        .unwrap();
        let connection = &expanded["connection"];
        let input = &expanded["input"];
        let result = match expanded["call"].as_str().unwrap() {
            "generateText" => provider.generate_text(connection, input),
            "generateImage" => provider.generate_image(connection, input),
            "submitVideo" => provider.submit_video(connection, input),
            "queryVideo" => provider.query_video(connection, input),
            "cancelVideo" => provider.cancel_video(connection, input),
            "materialize" => provider.materialize(connection, input),
            call => panic!("Unknown call {call}"),
        };
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();
        let mut actual = match result {
            Ok(mut value) => {
                if expanded["call"] == "materialize" {
                    let bytes =
                        fs::read(provider_root.join(value["relativePath"].as_str().unwrap()))
                            .unwrap();
                    let id = value["id"].as_str().unwrap().to_owned();
                    value["id"] = json!("$ID");
                    value["relativePath"] =
                        json!(value["relativePath"].as_str().unwrap().replace(&id, "$ID"));
                    json!({"value":value,"bytes":base64::engine::general_purpose::STANDARD.encode(bytes)})
                } else {
                    json!({"value":value})
                }
            }
            Err(error) => json!({"error":error}),
        };
        if expanded["call"] == "materialize" {
            actual["fileCount"] = json!(fs::read_dir(
                provider_root.join(".mixcat/comfy/provider-artifacts")
            )
            .map(|files| files.count())
            .unwrap_or(0));
        }
        assert_eq!(
            replace(&actual, &origin, "$ORIGIN"),
            case["expected"],
            "{mode}: {case}"
        );
        assert_eq!(
            replace(&json!(*seen.lock().unwrap()), &origin, "$ORIGIN"),
            case["requests"],
            "{mode}: {case}"
        );
    }
}
#[test]
fn comfy_provider_text_success_rejection_and_requests_match_typescript() {
    run_mode("text");
}
#[test]
fn comfy_provider_image_protocols_partial_outputs_and_reference_integrity_match_typescript() {
    run_mode("images");
}
#[test]
fn comfy_provider_video_submit_query_cancellation_and_model_contracts_match_typescript() {
    run_mode("videos");
}
#[test]
fn comfy_provider_failures_never_retry_creation_or_expose_credentials() {
    run_mode("failures");
}
#[test]
fn comfy_provider_downloads_bound_streams_verify_media_and_clean_partial_files_like_typescript() {
    run_mode("downloads");
}
#[test]
fn comfy_provider_vidu_reference_request_bound_counts_escaped_json_bytes_like_typescript() {
    run_mode("request-bounds");
}
