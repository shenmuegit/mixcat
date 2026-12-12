use mixcat_engine::codex::{
    runtime_environment, CodexClient, CodexEvent, CodexOptions, CodexServerRequestToken,
};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

static CASE: AtomicUsize = AtomicUsize::new(0);
const TIMEOUT: Duration = Duration::from_secs(3);

fn node_executable() -> PathBuf {
    env::var_os("MIXCAT_TEST_NODE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("node"))
}

fn request_token(event: CodexEvent) -> CodexServerRequestToken {
    match event {
        CodexEvent::ServerRequest { token, .. } => token,
        other => panic!("Expected a server request, received {other:?}"),
    }
}

struct Fixture {
    client: Arc<CodexClient>,
    root: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/codex-tests")
            .join(format!(
                "case-{}-{}",
                std::process::id(),
                CASE.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        fs::write(root.join("app-server"), FIXTURE).unwrap();
        let executable = node_executable();
        let client = CodexClient::with_server_requests(CodexOptions {
            executable,
            cwd: root.clone(),
            home: root.join("native-home"),
        });
        Self {
            client: Arc::new(client),
            root,
        }
    }

    fn rpc(&self, method: &str, params: Value) -> Value {
        self.client.rpc(method, params, TIMEOUT).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.client.close().unwrap();
        fs::remove_dir_all(&self.root).unwrap();
    }
}

const FIXTURE: &str = r#"
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
let initialized = false;
const approvals = new Map();
const input = createInterface({input:process.stdin});
input.on('line', line => {
  const message = JSON.parse(line);
  if (typeof message.method !== 'string') {
    const original = approvals.get(JSON.stringify(message.id));
    if (original !== undefined) write({id:original,result:message});
    return;
  }
  if (message.method === 'initialize') {
    if (JSON.stringify(message.params) !== JSON.stringify({clientInfo:{name:'mixcat',title:'Mixcat',version:'0.1.0'},capabilities:{experimentalApi:true,requestAttestation:false}})) process.exit(9);
    write({id:message.id,result:{userAgent:'fixture/1',codexHome:process.env.CODEX_HOME}}); return;
  }
  if (message.method === 'initialized') {
    initialized = true; write({method:'thread/started',params:{thread:{id:'fixture-thread'}}}); return;
  }
  if (!initialized) { write({id:message.id,error:{code:-32002,message:'Not initialized'}}); return; }
  if (message.method === 'probe/hang') return;
  if (message.method === 'probe/pause-input') { setInterval(()=>{},1000); input.pause(); process.stdin.pause(); write({id:message.id,result:{pid:process.pid}}); return; }
  if (message.method === 'probe/delayed') { setTimeout(()=>write({id:message.id,result:message.params}),message.params.delay); return; }
  if (message.method === 'probe/exit') { process.exit(3); return; }
  if (message.method === 'probe/reply-then-exit') { process.stdout.write(JSON.stringify({id:message.id,result:{completed:true}}),()=>process.exit(0)); return; }
  if (message.method === 'probe/malformed') { process.stdout.write('not-json\n'); return; }
  if (message.method === 'probe/missing-result') { write({id:message.id}); return; }
  if (message.method === 'probe/error') { write({id:message.id,error:{code:-32602,message:'Invalid request',data:{reason:'fixture'}}}); return; }
  if (message.method === 'probe/hold-pipes') {
    const helper=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{cwd:process.cwd(),env:process.env,stdio:[message.params.stdin?'inherit':'ignore','inherit','inherit'],detached:true,windowsHide:true});
    helper.once('spawn',()=>write({id:message.id,result:{parentPid:process.pid,helperPid:helper.pid}})); return;
  }
  if (message.method === 'probe/duplicate-request') {
    write({id:'duplicate',method:'item/tool/call'}); write({id:'duplicate',method:'item/tool/call'}); return;
  }
  if (message.method === 'probe/invalid-request') { write({id:{invalid:true},method:'item/tool/call'}); return; }
  if (message.method === 'probe/approval') {
    const id = message.params.requestId ?? 'risk-request';
    approvals.set(JSON.stringify(id),message.id);
    write({id,method:message.params.method,params:{threadId:'fixture-thread',turnId:'fixture-turn'}}); return;
  }
  if (message.method === 'probe/resolve-request') {
    write({method:'serverRequest/resolved',params:{requestId:message.params.requestId ?? 'risk-request'}});
    write({id:message.id,result:{}}); return;
  }
  if (message.method === 'probe/environment') {
    write({id:message.id,result:{cwd:process.cwd(),argv:process.argv.slice(2),home:process.env.CODEX_HOME,temp:process.env.TEMP,tmp:process.env.TMP,
      tmpdir:process.env.TMPDIR,systemTmp:tmpdir(),cache:process.env.XDG_CACHE_HOME,profile:process.env.USERPROFILE,appdata:process.env.APPDATA,npmReady:!!lstatSync(process.env.APPDATA+'/npm',{throwIfNoEntry:false})?.isDirectory(),apiKeyPresent:!!process.env.OPENAI_API_KEY}}); return;
  }
  write({id:message.id,result:{method:message.method,params:message.params}});
});
"#;

#[test]
fn real_stdio_initializes_routes_notifications_and_isolates_project_environment() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    let info = fixture.client.info();
    assert_eq!(info.initialize.as_ref().unwrap()["userAgent"], "fixture/1");
    assert_eq!(
        info.initialize.as_ref().unwrap()["codexHome"],
        fixture.root.join("native-home").to_string_lossy().as_ref()
    );
    assert!(info.executable.unwrap().is_absolute());
    assert!(info
        .version
        .as_ref()
        .is_some_and(|version| version.starts_with(char::is_numeric)));
    let event = fixture.client.receive_event(TIMEOUT).unwrap();
    assert_eq!(
        event,
        CodexEvent::Notification {
            method: "thread/started".into(),
            params: json!({"thread":{"id":"fixture-thread"}}),
        }
    );
    assert_eq!(
        fixture.rpc("account/read", json!({"refreshToken":false})),
        json!({"method":"account/read","params":{"refreshToken":false}})
    );
    let runtime = fixture.rpc("probe/environment", json!({}));
    assert_eq!(
        runtime["argv"],
        json!([
            "--listen",
            "stdio://",
            "-c",
            "cli_auth_credentials_store=\"file\""
        ])
    );
    for field in ["home", "temp", "tmp", "cache", "profile", "appdata"] {
        assert!(
            PathBuf::from(runtime[field].as_str().unwrap()).starts_with(&fixture.root),
            "{field}"
        );
    }
    assert_eq!(runtime["tmpdir"], runtime["tmp"]);
    assert_eq!(runtime["systemTmp"], runtime["tmp"]);
    assert_eq!(runtime["apiKeyPresent"], false);
    assert_eq!(runtime["npmReady"], cfg!(windows));
}

#[test]
fn server_requests_keep_string_and_numeric_ids_and_answer_only_pending_requests_once() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    fixture.client.receive_event(TIMEOUT).unwrap();
    for id in [json!("risk-request"), json!(1)] {
        let response = fixture
            .client
            .start_request(
                "probe/approval",
                json!({"method":"item/tool/call","requestId":id}),
            )
            .unwrap();
        let incoming = fixture.client.receive_event(TIMEOUT).unwrap();
        let CodexEvent::ServerRequest {
            id: actual,
            method,
            params,
            token,
        } = incoming
        else {
            panic!("Expected a server request")
        };
        assert_eq!(actual, id);
        assert_eq!(method, "item/tool/call");
        assert_eq!(
            params,
            json!({"threadId":"fixture-thread","turnId":"fixture-turn"})
        );
        fixture
            .client
            .respond(&token, json!({"answer":"Selected"}))
            .unwrap();
        assert_eq!(
            response.wait(TIMEOUT).unwrap(),
            json!({"id":id,"result":{"answer":"Selected"}})
        );
        assert!(fixture.client.respond(&token, json!({})).is_err());
    }
    let response = fixture
        .client
        .start_request("probe/approval", json!({"method":"item/tool/call"}))
        .unwrap();
    let token = request_token(fixture.client.receive_event(TIMEOUT).unwrap());
    fixture
        .client
        .reject(
            &token,
            json!({"code":-32601,"message":"Host adapter unavailable"}),
        )
        .unwrap();
    assert_eq!(
        response.wait(TIMEOUT).unwrap(),
        json!({"id":"risk-request","error":{"code":-32601,"message":"Host adapter unavailable"}})
    );
    assert!(fixture
        .client
        .reject(&token, json!({"code":-32601,"message":"again"}))
        .is_err());
}

#[test]
fn concurrent_rpcs_match_out_of_order_replies_and_timeout_does_not_poison_later_calls() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture
            .client
            .rpc("turn/start", json!({}), TIMEOUT)
            .unwrap_err()
            .outcome,
        Some("not-sent")
    );
    fixture.client.connect().unwrap();
    let slow = fixture
        .client
        .start_request("probe/delayed", json!({"name":"slow","delay":120}))
        .unwrap();
    let fast = fixture
        .client
        .start_request("probe/delayed", json!({"name":"fast","delay":1}))
        .unwrap();
    assert_eq!(
        fast.wait(TIMEOUT).unwrap(),
        json!({"name":"fast","delay":1})
    );
    assert_eq!(
        slow.wait(TIMEOUT).unwrap(),
        json!({"name":"slow","delay":120})
    );
    let unknown = fixture
        .client
        .rpc(
            "probe/delayed",
            json!({"name":"late","delay":60}),
            Duration::from_millis(1),
        )
        .unwrap_err();
    assert_eq!(unknown.outcome, Some("unknown"));
    assert_eq!(
        fixture.rpc("probe/delayed", json!({"name":"next","delay":100})),
        json!({"name":"next","delay":100})
    );
}

#[test]
fn service_errors_preserve_codes_and_data_and_missing_results_remain_unknown() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    let error = fixture
        .client
        .rpc("probe/error", json!({}), TIMEOUT)
        .unwrap_err();
    assert_eq!(error.message, "Invalid request");
    assert_eq!(error.code, Some(-32602));
    assert_eq!(error.data, Some(json!({"reason":"fixture"})));
    assert_eq!(error.outcome, None);
    assert_eq!(
        fixture
            .client
            .rpc("probe/missing-result", json!({}), TIMEOUT)
            .unwrap_err()
            .outcome,
        Some("unknown")
    );
    assert_eq!(
        fixture.rpc("account/read", json!({})),
        json!({"method":"account/read","params":{}})
    );
}

#[test]
fn service_exit_and_bad_protocol_drain_pending_requests_once_and_allow_reconnect() {
    for method in [
        "probe/exit",
        "probe/malformed",
        "probe/duplicate-request",
        "probe/invalid-request",
    ] {
        let fixture = Fixture::new();
        fixture.client.connect().unwrap();
        let events = fixture.client.take_events().unwrap();
        let pending = fixture
            .client
            .start_request("probe/hang", json!({}))
            .unwrap();
        assert_eq!(
            fixture
                .client
                .rpc(method, json!({}), TIMEOUT)
                .unwrap_err()
                .outcome,
            Some("unknown")
        );
        assert_eq!(pending.wait(TIMEOUT).unwrap_err().outcome, Some("unknown"));
        assert_eq!(
            fixture
                .client
                .rpc("turn/start", json!({}), TIMEOUT)
                .unwrap_err()
                .outcome,
            Some("not-sent")
        );
        fixture.client.close().unwrap();
        assert_eq!(
            events
                .try_iter()
                .filter(|event| matches!(event, CodexEvent::Disconnected { .. }))
                .count(),
            1,
            "{method}"
        );
        fixture.client.connect().unwrap();
        assert_eq!(
            fixture.rpc("account/read", json!({})),
            json!({"method":"account/read","params":{}})
        );
    }
}

#[test]
fn resolved_or_closed_host_requests_reject_late_answers_and_close_drains_rpcs() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    let events = fixture.client.take_events().unwrap();
    events.recv_timeout(TIMEOUT).unwrap();
    let pending = fixture
        .client
        .start_request(
            "probe/approval",
            json!({"method":"item/tool/requestUserInput"}),
        )
        .unwrap();
    let first_token = request_token(events.recv_timeout(TIMEOUT).unwrap());
    fixture.rpc("probe/resolve-request", json!({}));
    assert!(fixture.client.respond(&first_token, json!({})).is_err());
    assert!(
        matches!(events.recv_timeout(TIMEOUT).unwrap(), CodexEvent::Notification {method,..} if method == "serverRequest/resolved")
    );
    let second = fixture
        .client
        .start_request(
            "probe/approval",
            json!({"method":"item/tool/requestUserInput"}),
        )
        .unwrap();
    let second_token = request_token(events.recv_timeout(TIMEOUT).unwrap());
    fixture.client.close().unwrap();
    assert_eq!(pending.wait(TIMEOUT).unwrap_err().outcome, Some("unknown"));
    assert_eq!(second.wait(TIMEOUT).unwrap_err().outcome, Some("unknown"));
    assert!(fixture.client.respond(&second_token, json!({})).is_err());
    assert_eq!(
        fixture
            .client
            .rpc("turn/start", json!({}), TIMEOUT)
            .unwrap_err()
            .outcome,
        Some("not-sent")
    );
    assert!(events
        .try_iter()
        .all(|event| !matches!(event, CodexEvent::Disconnected { .. })));
}

#[test]
fn missing_handler_declines_or_cancels_native_approvals_and_reports_them_as_notifications() {
    let fixture = Fixture::new();
    let client = CodexClient::new(CodexOptions {
        executable: node_executable(),
        cwd: fixture.root.clone(),
        home: fixture.root.join("automatic-home"),
    });
    client.connect().unwrap();
    client.receive_event(TIMEOUT).unwrap();
    for method in [
        "item/commandExecution/requestApproval",
        "item/fileChange/requestApproval",
    ] {
        assert_eq!(
            client
                .rpc("probe/approval", json!({"method":method}), TIMEOUT)
                .unwrap()["result"],
            json!({"decision":"decline"})
        );
        assert!(
            matches!(client.receive_event(TIMEOUT).unwrap(), CodexEvent::Notification {method:actual,..} if actual==method)
        );
    }
    assert_eq!(
        client
            .rpc(
                "probe/approval",
                json!({"method":"mcpServer/elicitation/request"}),
                TIMEOUT
            )
            .unwrap()["result"],
        json!({"action":"cancel","content":null,"_meta":null})
    );
    assert_eq!(
        client
            .rpc(
                "probe/approval",
                json!({"method":"item/permissions/requestApproval"}),
                TIMEOUT
            )
            .unwrap()["result"],
        json!({"permissions":{},"scope":"turn"})
    );
    assert_eq!(
        client
            .rpc(
                "probe/approval",
                json!({"method":"execCommandApproval"}),
                TIMEOUT
            )
            .unwrap()["result"],
        json!({"decision":{"denied":{"rejection":"Approval is not supported by this workbench"}}})
    );
    let unsupported = client
        .rpc(
            "probe/approval",
            json!({"method":"account/chatgptAuthTokens/refresh"}),
            TIMEOUT,
        )
        .unwrap();
    assert_eq!(unsupported["error"]["code"], -32601);
    assert!(unsupported.get("result").is_none());
    client.close().unwrap();
}

fn node_probe(script: &str, pid: u64) -> bool {
    let mut command = Command::new(node_executable());
    command
        .args(["-e", script, &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.status().unwrap().success()
}

struct Helper(u64);
impl Drop for Helper {
    fn drop(&mut self) {
        node_probe("try{process.kill(+process.argv[1])}catch{}", self.0);
    }
}

#[test]
fn close_confirms_direct_child_exit_and_releases_inherited_pipes_without_killing_descendants() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    let pids = fixture.rpc("probe/hold-pipes", json!({}));
    let helper = Helper(pids["helperPid"].as_u64().unwrap());
    let parent = pids["parentPid"].as_u64().unwrap();
    let start = Instant::now();
    fixture.client.close().unwrap();
    assert!(start.elapsed() < Duration::from_millis(1500));
    assert!(!node_probe(
        "try{process.kill(+process.argv[1],0)}catch{process.exit(1)}",
        parent
    ));
    assert!(node_probe(
        "try{process.kill(+process.argv[1],0)}catch{process.exit(1)}",
        helper.0
    ));
}

#[test]
fn drop_closes_child_and_preserves_pending_result_uncertainty() {
    let fixture = Fixture::new();
    let client = CodexClient::new(CodexOptions {
        executable: node_executable(),
        cwd: fixture.root.clone(),
        home: fixture.root.join("drop-home"),
    });
    client.connect().unwrap();
    let pending = client.start_request("probe/hang", json!({})).unwrap();
    drop(client);
    assert_eq!(pending.wait(TIMEOUT).unwrap_err().outcome, Some("unknown"));
}

#[test]
fn paths_reject_external_same_root_and_linked_homes_before_creating_runtime_data() {
    let fixture = Fixture::new();
    let outside = fixture.root.with_file_name(format!(
        "outside-{}",
        fixture.root.file_name().unwrap().to_string_lossy()
    ));
    assert!(runtime_environment(&fixture.root, &outside)
        .unwrap_err()
        .message
        .contains("inside its project"));
    assert!(!outside.exists());
    assert!(runtime_environment(&fixture.root, &fixture.root).is_err());
    assert!(
        runtime_environment(&fixture.root, &PathBuf::from("C:\\forbidden-mixcat-home")).is_err()
    );
    let target = fixture.root.join("target");
    fs::create_dir(&target).unwrap();
    let link = fixture.root.join("junction");
    #[cfg(windows)]
    {
        // cmd's official mklink command creates a junction without requiring symlink privilege.
        let status = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &link).unwrap();
    assert!(runtime_environment(&fixture.root, &link.join("home"))
        .unwrap_err()
        .message
        .contains("junction"));
    assert!(!target.join("home").exists());
    assert!(runtime_environment(&fixture.root, &fixture.root).is_err());
    let nested = fixture.root.join("existing-home");
    fs::create_dir(&nested).unwrap();
    #[cfg(windows)]
    {
        assert!(Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(nested.join("tmp"))
            .arg(&target)
            .stdout(Stdio::null())
            .status()
            .unwrap()
            .success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, nested.join("tmp")).unwrap();
    assert!(runtime_environment(&fixture.root, &nested)
        .unwrap_err()
        .message
        .contains("junction"));
    let environment =
        runtime_environment(&fixture.root, &fixture.root.join("ordinary-home")).unwrap();
    assert!(!environment.contains_key("OPENAI_API_KEY"));
    assert!(!environment.contains_key("CODEX_API_KEY"));
    for key in ["NO_PROXY", "no_proxy"] {
        for host in ["127.0.0.1", "localhost", "::1"] {
            assert!(environment[key].split(',').any(|value| value == host));
        }
    }
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        if let Ok(value) = env::var(key) {
            assert_eq!(environment[key], value);
        }
    }
}

#[test]
fn a_final_response_without_newline_is_read_before_direct_child_exit_drains_pending_calls() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    assert_eq!(
        fixture.rpc("probe/reply-then-exit", json!({})),
        json!({"completed":true})
    );
}

#[test]
fn closing_during_initialization_cancels_the_connection_and_waits_for_its_child() {
    let fixture = Fixture::new();
    let program = FIXTURE.replace("write({id:message.id,result:{userAgent:'fixture/1',codexHome:process.env.CODEX_HOME}}); return;", "write({method:'fixture/initializing',params:{pid:process.pid}}); return;");
    fs::write(fixture.root.join("app-server"), program).unwrap();
    let client = Arc::new(CodexClient::new(CodexOptions {
        executable: node_executable(),
        cwd: fixture.root.clone(),
        home: fixture.root.join("connecting-home"),
    }));
    let connecting = Arc::clone(&client);
    let worker = thread::spawn(move || connecting.connect());
    let event = client.receive_event(TIMEOUT).unwrap();
    let CodexEvent::Notification { params, .. } = event else {
        panic!("Initialization did not begin")
    };
    client.close().unwrap();
    assert_eq!(worker.join().unwrap().unwrap_err().outcome, Some("unknown"));
    assert!(!node_probe(
        "try{process.kill(+process.argv[1],0)}catch{process.exit(1)}",
        params["pid"].as_u64().unwrap()
    ));
}

#[test]
fn losing_the_server_request_consumer_disconnects_instead_of_leaving_approvals_unhandled() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    drop(fixture.client.take_events().unwrap());
    assert_eq!(
        fixture
            .client
            .rpc(
                "probe/approval",
                json!({"method":"item/tool/call"}),
                Duration::from_millis(250)
            )
            .unwrap_err()
            .outcome,
        Some("unknown")
    );
    assert_eq!(
        fixture
            .client
            .rpc("turn/start", json!({}), TIMEOUT)
            .unwrap_err()
            .outcome,
        Some("not-sent")
    );
}

#[test]
fn close_unblocks_a_request_when_the_child_stops_reading_its_input_pipe() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    let pid = fixture.rpc("probe/pause-input", json!({}))["pid"]
        .as_u64()
        .unwrap();
    let writing = Arc::clone(&fixture.client);
    let payload = json!({"content":"x".repeat(4*1024*1024)});
    let writer = thread::spawn(move || writing.rpc("probe/large", payload, TIMEOUT));
    thread::sleep(Duration::from_millis(100));
    let closing = Arc::clone(&fixture.client);
    let (done, completed) = mpsc::channel();
    let closer = thread::spawn(move || {
        let _ = done.send(closing.close());
    });
    let result = completed.recv_timeout(Duration::from_millis(1000));
    if result.is_err() {
        node_probe("try{process.kill(+process.argv[1])}catch{}", pid);
    }
    closer.join().unwrap();
    let reply = writer.join().unwrap().unwrap_err();
    assert_eq!(reply.outcome, Some("unknown"));
    result
        .expect("Close was blocked by a full input pipe")
        .unwrap();
}

#[test]
fn old_host_answers_cannot_match_reused_ids_after_reconnect_or_resolution() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    fixture.client.receive_event(TIMEOUT).unwrap();
    let old = fixture
        .client
        .start_request(
            "probe/approval",
            json!({"method":"item/commandExecution/requestApproval"}),
        )
        .unwrap();
    let old_token = request_token(fixture.client.receive_event(TIMEOUT).unwrap());
    fixture.client.close().unwrap();
    assert_eq!(old.wait(TIMEOUT).unwrap_err().outcome, Some("unknown"));
    fixture.client.connect().unwrap();
    fixture.client.receive_event(TIMEOUT).unwrap();
    let current = fixture
        .client
        .start_request(
            "probe/approval",
            json!({"method":"item/commandExecution/requestApproval"}),
        )
        .unwrap();
    let current_token = request_token(fixture.client.receive_event(TIMEOUT).unwrap());
    assert!(fixture
        .client
        .respond(&old_token, json!({"decision":"accept"}))
        .is_err());
    assert!(fixture
        .client
        .reject(&old_token, json!({"code":-32601,"message":"old"}))
        .is_err());
    fixture
        .client
        .respond(&current_token, json!({"decision":"decline"}))
        .unwrap();
    assert_eq!(
        current.wait(TIMEOUT).unwrap()["result"],
        json!({"decision":"decline"})
    );
    let second = fixture
        .client
        .start_request(
            "probe/approval",
            json!({"method":"item/commandExecution/requestApproval"}),
        )
        .unwrap();
    let second_token = request_token(fixture.client.receive_event(TIMEOUT).unwrap());
    assert!(fixture
        .client
        .respond(&current_token, json!({"decision":"accept"}))
        .is_err());
    fixture
        .client
        .respond(&second_token, json!({"decision":"decline"}))
        .unwrap();
    assert_eq!(
        second.wait(TIMEOUT).unwrap()["result"],
        json!({"decision":"decline"})
    );
}

#[test]
fn rpc_timeout_covers_a_request_queued_while_the_child_is_not_reading() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    fixture.rpc("probe/pause-input", json!({}));
    let client = Arc::clone(&fixture.client);
    let payload = json!({"content":"x".repeat(1024*1024)});
    let (done, reply) = mpsc::channel();
    let worker = thread::spawn(move || {
        let _ = done.send(client.rpc("probe/large", payload, Duration::from_millis(200)));
    });
    let result = reply.recv_timeout(Duration::from_millis(800));
    fixture.client.close().unwrap();
    worker.join().unwrap();
    assert_eq!(
        result
            .expect("RPC deadline did not cover the blocked input pipe")
            .unwrap_err()
            .outcome,
        Some("unknown")
    );
}

#[test]
fn close_cancels_a_blocked_writer_when_a_descendant_inherits_all_three_stdio_pipes() {
    let fixture = Fixture::new();
    fixture.client.connect().unwrap();
    let pids = fixture.rpc("probe/hold-pipes", json!({"stdin":true}));
    let helper = Helper(pids["helperPid"].as_u64().unwrap());
    fixture.rpc("probe/pause-input", json!({}));
    assert_eq!(
        fixture
            .client
            .rpc(
                "probe/large",
                json!({"content":"x".repeat(1024*1024)}),
                Duration::from_millis(100)
            )
            .unwrap_err()
            .outcome,
        Some("unknown")
    );
    let start = Instant::now();
    fixture.client.close().unwrap();
    assert!(start.elapsed() < Duration::from_millis(1500));
    assert!(!node_probe(
        "try{process.kill(+process.argv[1],0)}catch{process.exit(1)}",
        pids["parentPid"].as_u64().unwrap()
    ));
    assert!(node_probe(
        "try{process.kill(+process.argv[1],0)}catch{process.exit(1)}",
        helper.0
    ));
}
