#[allow(dead_code)]
#[path = "../../desktop/src/maintenance/proof.rs"]
mod proof;
#[path = "../../desktop/src/maintenance/vendor.rs"]
mod vendor;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::PathBuf,
    sync::atomic::Ordering,
};
#[test]
fn local_model_fixture_accepts_only_the_exact_bearer_and_two_image_creates() {
    let server = vendor::Vendor::start().unwrap();
    let call = |key: &str| {
        let mut stream = TcpStream::connect(server.origin.trim_start_matches("http://")).unwrap();
        let body=json!({"model":"native-image-model","prompt":"fixture","image":["data:image/png;base64,cG5n"]}).to_string();
        write!(stream,"POST /images/generations HTTP/1.1\r\nAuthorization: Bearer {key}\r\nContent-Length: {}\r\n\r\n{body}",body.len()).unwrap();
        let mut result = String::new();
        stream.read_to_string(&mut result).unwrap();
        result
    };
    assert!(call(&vendor::KEY.to_ascii_lowercase()).starts_with("HTTP/1.1 400"));
    assert_eq!(server.counts.image.load(Ordering::Acquire), 0);
    for _ in 0..2 {
        assert!(call(vendor::KEY).starts_with("HTTP/1.1 200"));
    }
    assert!(call(vendor::KEY).starts_with("HTTP/1.1 400"));
    assert!(vendor::respond("/chat/completions", &json!({}), &server.counts).is_err());
    assert_eq!(server.counts.text.load(Ordering::Acquire), 1);
    assert_eq!(server.counts.video.load(Ordering::Acquire), 0);
}
#[test]
fn model_proof_rechecks_committed_receipts_turn_identity_and_native_png_bytes() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification/model-proof")
        .join(format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
    fs::create_dir_all(root.join(".mixcat/comfy/workflows")).unwrap();
    let graph = b"{\"nodes\":[]}";
    let hash = format!("{:x}", Sha256::digest(graph));
    fs::write(
        root.join(format!(".mixcat/comfy/workflows/{hash}.json")),
        graph,
    )
    .unwrap();
    let db = rusqlite::Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE metadata(id INTEGER,project_id TEXT);INSERT INTO metadata VALUES(1,'p');CREATE TABLE operations(request_id TEXT,kind TEXT,body TEXT,intent TEXT);").unwrap();
    let edit = json!({"status":"committed","result":{"requestId":"edit","observation":{"projectId":"p"},"beforeVersionId":hash,"afterVersionId":hash}});
    db.execute(
        "INSERT INTO operations VALUES('edit','edit',?,NULL)",
        [edit.to_string()],
    )
    .unwrap();
    let run =
        json!({"status":"committed","result":{"id":"run","requestId":"queue","promptId":"prompt"}});
    let intent = json!({"runId":"run","payload":{"prompt_id":"prompt"},"actor":{"kind":"codex","sessionId":"comfy-assistant","nativeThreadId":"thread","turnId":"turn","callId":"call"}});
    db.execute(
        "INSERT INTO operations VALUES('queue','run',?,?)",
        [run.to_string(), intent.to_string()],
    )
    .unwrap();
    let task = json!({"nativeThreadId":"thread","turnId":"turn"});
    let captured = proof::receipts(&root, "p", &task, &[]).unwrap();
    assert_eq!(captured["run"]["submission"]["actor"]["callId"], "call");
    assert!(proof::receipts(
        &root,
        "p",
        &json!({"nativeThreadId":"thread","turnId":"other"}),
        &[]
    )
    .is_err());
    let mut png = vec![0; 24];
    png[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    png[16..20].copy_from_slice(&16u32.to_be_bytes());
    png[20..24].copy_from_slice(&24u32.to_be_bytes());
    fs::write(root.join("native.png"), &png).unwrap();
    let result = json!({"status":"succeeded","assets":[{"relativePath":"native.png","bytes":png.len(),"sha256":format!("{:x}",Sha256::digest(&png))}],"recoveredAssets":[]});
    proof::image(&root, &result, 16, 24, "fake-secret").unwrap();
    assert!(proof::image(&root, &result, 24, 16, "fake-secret").is_err());
    png[23] = 1;
    fs::write(root.join("native.png"), &png).unwrap();
    assert!(proof::image(&root, &result, 16, 24, "fake-secret").is_err());
}
