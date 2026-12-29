use super::*;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::Path,
    thread,
    time::Duration,
};
fn endpoint(address: SocketAddr) -> Endpoint {
    Endpoint {
        address,
        pid: 42,
        instance_id: "ef".repeat(32),
        token: "ab".repeat(32),
        workbench: PathBuf::from(r"G:\workspace"),
        executable: PathBuf::from(r"G:\bin\mixcat-engine.exe"),
        identified: true,
    }
}
#[test]
fn server_identity_proof_matches_the_independent_node_hmac_sha256_vector() {
    let endpoint = endpoint("127.0.0.1:12345".parse().unwrap());
    let reply=endpoint.handshake_reply(&json!({"id":"hello","handshake":{"nonce":"cd".repeat(32),"instanceId":"ef".repeat(32)}})).unwrap();
    // Captured independently with node:crypto createHmac over the protocol array.
    assert_eq!(
        reply["result"]["proof"],
        "ac643d9312402230cb1bbafe9d60bf9fb45259d8381488765cd8399da6311342"
    );
    assert!(!reply.to_string().contains(&"ab".repeat(32)));
}
#[test]
fn an_unrelated_process_on_the_recorded_port_never_receives_the_capability_or_command() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = endpoint(listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut reader = BufReader::new(stream);
        let mut first = String::new();
        reader.read_line(&mut first).unwrap();
        let request: Value = serde_json::from_str(&first).unwrap();
        assert!(request.get("token").is_none());
        assert!(request.get("envelope").is_none());
        writeln!(
            reader.get_mut(),
            "{}",
            json!({"id":request["id"],"result":{"proof":"00".repeat(32)}})
        )
        .unwrap();
        let mut remaining = String::new();
        reader.read_to_string(&mut remaining).unwrap();
        assert!(remaining.is_empty());
        assert!(!first.contains(&"ab".repeat(32)));
    });
    assert!(exchange(
        &endpoint,
        json!({"id":"mutation","envelope":{"id":"once","command":{"type":"delete_project"}}}),
        Duration::from_secs(3)
    )
    .unwrap_err()
    .contains("identity"));
    server.join().unwrap();
}
#[test]
fn a_lost_write_response_is_not_resent_and_the_next_explicit_receipt_query_can_succeed() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = endpoint(listener.local_addr().unwrap());
    let identity = endpoint.clone();
    let server = thread::spawn(move || {
        for inspect in [false, true] {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut input = String::new();
            reader.read_line(&mut input).unwrap();
            let handshake: Value = serde_json::from_str(&input).unwrap();
            writeln!(
                reader.get_mut(),
                "{}",
                identity.handshake_reply(&handshake).unwrap()
            )
            .unwrap();
            input.clear();
            reader.read_line(&mut input).unwrap();
            let request: Value = serde_json::from_str(&input).unwrap();
            assert!(identity.authorized(&request["token"]));
            if inspect {
                assert_eq!(request["inspectId"], "once");
                writeln!(
                    reader.get_mut(),
                    "{}",
                    json!({"id":request["id"],"result":{"id":"once","status":"succeeded"}})
                )
                .unwrap();
            } else {
                assert_eq!(request["envelope"]["id"], "once");
            }
        }
    });
    assert!(exchange(
        &endpoint,
        json!({"id":"write","envelope":{"id":"once","command":{"type":"snapshot"}}}),
        Duration::from_secs(3)
    )
    .is_err());
    assert_eq!(
        exchange(
            &endpoint,
            json!({"id":"reconcile","inspectId":"once"}),
            Duration::from_secs(3)
        )
        .unwrap()["status"],
        "succeeded"
    );
    server.join().unwrap();
}
#[test]
fn the_os_lease_and_private_record_are_scoped_to_the_workspace_and_current_user() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification")
        .join(format!(
            "connection-private-{}",
            random_hex_32_bytes().unwrap()
        ));
    fs::create_dir_all(&directory).unwrap();
    let root = directory.canonicalize().unwrap();
    #[cfg(windows)]
    let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    let lease = EngineLease::acquire(&root).unwrap();
    assert!(EngineLease::acquire(&root).is_err());
    let endpoint = lease.publish("127.0.0.1:12345".parse().unwrap()).unwrap();
    let path = state_directory(&root).unwrap().join("connection.v1");
    #[cfg(windows)]
    {
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes
            .windows(endpoint.token.len())
            .any(|window| window == endpoint.token.as_bytes()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    drop(lease);
    assert!(EngineLease::acquire(&root).is_ok());
    assert!(state_directory(Path::new("C:\\")).is_err());
}

#[test]
fn agent_executable_prefers_configured_override_and_rejects_missing_paths() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../.runtime/verification")
        .join(format!("agent-exe-{}", random_hex_32_bytes().unwrap()));
    fs::create_dir_all(&directory).unwrap();
    let fake = directory.join("agy-test.cmd");
    fs::write(&fake, "@echo off\r\n").unwrap();

    let canonical_fake = fs::canonicalize(&fake).unwrap();
    let resolved = agent_executable(
        "MIXCAT_TEST_UNSET_AGENT_BIN",
        "definitely-missing-agent-bin",
        Some(&fake),
    );
    assert_eq!(resolved, Some(canonical_fake.clone()));

    let via_codex = codex_executable_with(Some(&fake));
    #[cfg(windows)]
    assert_eq!(via_codex, None, "codex must not accept Windows batch scripts");
    #[cfg(not(windows))]
    assert_eq!(via_codex, Some(canonical_fake));

    let missing = directory.join("does-not-exist.cmd");
    assert_eq!(
        agent_executable(
            "MIXCAT_TEST_UNSET_AGENT_BIN",
            "definitely-missing-agent-bin",
            Some(&missing)
        ),
        None
    );

    let _ = fs::remove_dir_all(&directory);
}
