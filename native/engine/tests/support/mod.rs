use serde_json::Value;
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

pub struct Engine {
    pub child: Child,
    pub ready: Value,
}
impl Engine {
    pub fn start(root: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mixcat-engine"))
            .env("MIXCAT_HOST_CODEX_HOME", root.join("host-codex"))
            .env(
                "MIXCAT_CODEX",
                std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
            )
            .args(["--workbench", root.to_str().unwrap()])
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut guard = Self {
            child,
            ready: Value::Null,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut text = String::new();
            let result = BufReader::new(stdout).read_line(&mut text).map(|_| text);
            let _ = tx.send(result);
        });
        let text = rx
            .recv_timeout(Duration::from_secs(8))
            .expect("engine readiness deadline")
            .unwrap();
        let ready: Value = serde_json::from_str(&text)
            .expect("engine publishes an authenticated reconnect endpoint");
        assert_eq!(ready["type"], "ready");
        guard.ready = ready;
        guard
    }
    pub fn request(&self, mut input: Value) -> Value {
        input["token"] = self.ready["token"].clone();
        request(&self.ready["address"], input)
    }
}
impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
pub fn request(address: &Value, input: Value) -> Value {
    let mut socket = TcpStream::connect(address.as_str().unwrap()).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(16)))
        .unwrap();
    writeln!(socket, "{}", input).unwrap();
    let mut output = String::new();
    BufReader::new(socket).read_line(&mut output).unwrap();
    serde_json::from_str(&output).unwrap()
}
pub fn fixture(variant: &str) -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let parent = root.join(".runtime/engine-tests");
    fs::create_dir_all(&parent).unwrap();
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).unwrap();
    let folder = parent.join(format!("snapshot-{:032x}", u128::from_ne_bytes(bytes)));
    fs::create_dir(&folder).unwrap();
    let outcome = Command::new("node")
        .args(["--import", "tsx", "native/engine/tests/generate-project.ts"])
        .arg(&folder)
        .arg(variant)
        .current_dir(&root)
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .status()
        .unwrap();
    assert!(
        outcome.success(),
        "could not write the compatibility fixture"
    );
    folder
}

#[allow(dead_code)]
pub fn load_record(suite: &str, mode: &str, root: &Path) -> Value {
    let output = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .args(["native/engine/tests/load-record.mjs", suite, mode])
        .arg(root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
