use super::{PreparationIo, PreparedRuntime};
#[cfg(test)]
use serde_json::json;
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, process::Child, sync::Arc};
mod owned;
pub type BeforeSpawn = Arc<dyn Fn(&str) -> Result<Value, String> + Send + Sync>;
pub type OnExit = Arc<dyn Fn(&str) + Send + Sync>;
pub trait RuntimeLauncher: Send + Sync {
    fn spawn(
        &self,
        executable: &Path,
        args: &[String],
        cwd: &Path,
        environment: &BTreeMap<String, String>,
    ) -> Result<Child, String>;
    fn stop_tree(&self, pid: u32, root: &Path) -> Result<(), String>;
}
pub struct SystemRuntimeLauncher;
impl RuntimeLauncher for SystemRuntimeLauncher {
    fn spawn(
        &self,
        executable: &Path,
        args: &[String],
        cwd: &Path,
        environment: &BTreeMap<String, String>,
    ) -> Result<Child, String> {
        owned::spawn(executable, args, cwd, environment)
    }
    fn stop_tree(&self, pid: u32, root: &Path) -> Result<(), String> {
        owned::stop_tree(pid, root)
    }
}
#[derive(Clone)]
pub struct RuntimeOptions {
    pub lifecycle_owned: bool,
    pub data: Option<String>,
    pub home: Option<String>,
    pub preparation_io: Option<Arc<dyn PreparationIo>>,
    pub launcher: Option<Arc<dyn RuntimeLauncher>>,
    pub port: Option<u16>,
    pub startup_timeout_ms: u64,
    pub admission_secret: Option<String>,
    pub before_spawn: Option<BeforeSpawn>,
    pub on_exit: Option<OnExit>,
}
impl Default for RuntimeOptions {
    fn default() -> Self {
        Self {
            lifecycle_owned: false,
            data: None,
            home: None,
            preparation_io: None,
            launcher: None,
            port: None,
            startup_timeout_ms: 120_000,
            admission_secret: None,
            before_spawn: None,
            on_exit: None,
        }
    }
}
pub struct ComfyRuntime {
    inner: Arc<owned::OwnedRuntime>,
}
impl ComfyRuntime {
    #[cfg(test)]
    pub fn new(options: RuntimeOptions) -> Self {
        Self::new_with_lease(options, None)
    }
    pub(super) fn new_with_lease(
        options: RuntimeOptions,
        lease: Option<super::LifecycleLease>,
    ) -> Self {
        Self {
            inner: owned::OwnedRuntime::new(options, lease),
        }
    }
    pub fn start(&self, root: &Path, manifest: &Value) -> Result<Value, String> {
        self.inner.start(root, manifest)
    }
    pub fn health(&self) -> Value {
        self.inner.health()
    }
    pub fn stop(&self) -> Result<(), String> {
        self.inner.stop()
    }
    pub fn submit(&self, payload: &Value) -> Result<Value, String> {
        self.inner.submit(payload)
    }
    pub fn inspect(&self, prompt_id: &str) -> Result<Value, String> {
        self.inner.inspect(prompt_id)
    }
    pub fn stop_prompt(&self, prompt_id: &str) -> Result<Value, String> {
        self.inner.stop_prompt(prompt_id)
    }
    pub fn inspect_nodes(&self, node_types: &[String], expires_at: i64) -> Result<Value, String> {
        self.inner.inspect_nodes(node_types, expires_at)
    }
    pub fn connections_changed(&self) -> Result<(), String> {
        self.inner.connections_changed()
    }
}
pub fn recover_dead_runtime_lock(root: &Path) -> Result<(), String> {
    owned::recover_dead_runtime_lock(root)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
        time::{Duration, SystemTime, UNIX_EPOCH},
    };
    pub(crate) struct FixtureIo;
    impl PreparationIo for FixtureIo {
        fn download(&self, _url: &str, path: &Path) -> Result<(), String> {
            fs::write(path, "official archive").map_err(|error| error.to_string())
        }
        fn install(&self, prepared: &PreparedRuntime, _downloads: &Path) -> Result<(), String> {
            for (path, body) in [
                (&prepared.python, "fixture interpreter"),
                (&prepared.backend.join("main.py"), "fixture backend"),
                (&prepared.backend.join("LICENSE"), "fixture license"),
            ] {
                fs::write(path, body).map_err(|error| error.to_string())?;
            }
            Ok(())
        }
    }
    pub(crate) struct Launcher;
    impl RuntimeLauncher for Launcher {
        fn spawn(
            &self,
            _executable: &Path,
            args: &[String],
            cwd: &Path,
            environment: &BTreeMap<String, String>,
        ) -> Result<Child, String> {
            assert!(args.contains(&"--cpu".into()));
            assert!(args.contains(&"--disable-auto-launch".into()));
            let port = &args[args.iter().position(|arg| arg == "--port").unwrap() + 1];
            let node = std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into());
            SystemRuntimeLauncher.spawn(
                Path::new(&node),
                &[
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("tests/comfy-runtime-server.cjs")
                        .to_string_lossy()
                        .into_owned(),
                    port.clone(),
                ],
                cwd,
                environment,
            )
        }
        fn stop_tree(&self, pid: u32, root: &Path) -> Result<(), String> {
            SystemRuntimeLauncher.stop_tree(pid, root)
        }
    }
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "runtime-process-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        super::super::ensure_root(&path).unwrap()
    }
    pub(crate) fn manifest() -> Value {
        json!({"id":"runtime-v1","python":{"version":"3.14.10","url":"https://example.invalid/python.zip","sha256":crate::comfy_store::hash("official archive")},"backend":{"repository":"https://github.com/Comfy-Org/ComfyUI.git","tag":"v0.43.0","version":"0.43.0","commit":"426f5eea52a7ece1dd599fff4cb6cd1f352ddd24"},"frontendVersion":"1.57.4","lockSha256":crate::comfy_store::hash("\n"),"packages":[]})
    }
    fn get(origin: &str, path: &str) -> Value {
        ureq::get(format!("{origin}{path}"))
            .call()
            .unwrap()
            .body_mut()
            .read_json()
            .unwrap()
    }
    struct Cleanup(Arc<ComfyRuntime>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            if let Some(origin) = self.0.health()["origin"].as_str() {
                let _ = ureq::get(format!("{origin}/test/exit")).call();
                for _ in 0..40 {
                    if self.0.health()["healthy"] != true {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            }
            let _ = self.0.stop();
        }
    }
    #[test]
    fn owned_runtime_start_health_signed_submission_inspection_stop_and_restart_use_a_real_child() {
        let root = fixture();
        let before = Arc::new(AtomicUsize::new(0));
        let count = before.clone();
        let (on_exit, exited) = std::sync::mpsc::channel();
        let runtime = Arc::new(ComfyRuntime::new(RuntimeOptions {
            preparation_io: Some(Arc::new(FixtureIo)),
            launcher: Some(Arc::new(Launcher)),
            startup_timeout_ms: 5000,
            admission_secret: Some("test-secret".into()),
            before_spawn: Some(Arc::new(move |_id| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(json!({"origin":"http://127.0.0.1:9","token":"fixture-broker"}))
            })),
            on_exit: Some(Arc::new(move |id| {
                let _ = on_exit.send(id.to_string());
            })),
            ..Default::default()
        }));
        let _cleanup = Cleanup(runtime.clone());
        let first = runtime.start(&root, &manifest()).unwrap();
        let concurrent = {
            let runtime = runtime.clone();
            let root = root.clone();
            std::thread::spawn(move || runtime.start(&root, &manifest()))
        };
        assert_eq!(concurrent.join().unwrap().unwrap(), first);
        assert_eq!(runtime.health()["healthy"], true);
        let origin = first["origin"].as_str().unwrap();
        let environment = get(origin, "/fixture-env");
        assert_eq!(environment["instanceId"], first["instanceId"]);
        assert_eq!(environment["token"], "fixture-broker");
        assert!(environment["home"]
            .as_str()
            .unwrap()
            .starts_with(root.to_str().unwrap()));
        get(origin, "/test/busy");
        assert!(runtime.stop().unwrap_err().contains("未完成任务"));
        assert_eq!(runtime.health()["healthy"], true);
        get(origin, "/test/idle");
        let prompt = "00000000-0000-4000-8000-000000000001";
        let payload = json!({"client_id":"native","prompt_id":prompt,"prompt":{},"extra_data":{"comfy_usage_source":"comfyui-frontend","extra_pnginfo":{"workflow":{}}}});
        assert_eq!(
            runtime.submit(&payload).unwrap()["body"]["prompt_id"],
            prompt
        );
        assert_eq!(runtime.inspect(prompt).unwrap()["status"], "queued");
        assert_eq!(
            runtime.stop_prompt(prompt).unwrap(),
            json!({"promptId":prompt,"instanceId":first["instanceId"],"removed":true,"interrupted":false})
        );
        assert_eq!(runtime.inspect(prompt).unwrap(), json!({}));
        runtime.submit(&payload).unwrap();
        get(origin, &format!("/test/succeed?id={prompt}"));
        let completed = runtime.inspect(prompt).unwrap();
        assert_eq!(completed["status"], "succeeded");
        assert_eq!(
            completed["outputs"]["7"]["images"][0]["filename"],
            "fixture.png"
        );
        let expires = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            + 5000;
        assert_eq!(
            runtime
                .inspect_nodes(&["SaveImage".into(), "Missing".into()], expires)
                .unwrap(),
            json!({"nodes":[{"classType":"SaveImage","inputs":{"required":{"images":["IMAGE"]}},"outputs":[]}],"missing":["Missing"]})
        );
        runtime.connections_changed().unwrap();
        runtime.stop().unwrap();
        assert_eq!(runtime.health(), json!({"healthy":false}));
        assert!(!root.join(".mixcat/comfy/instance.lock").exists());
        assert!(exited.try_recv().is_err());
        let second = runtime.start(&root, &manifest()).unwrap();
        assert_ne!(first["instanceId"], second["instanceId"]);
        assert_eq!(before.load(Ordering::SeqCst), 2);
        get(second["origin"].as_str().unwrap(), "/test/exit");
        assert_eq!(
            exited.recv_timeout(Duration::from_secs(5)).unwrap(),
            second["instanceId"].as_str().unwrap()
        );
        assert_eq!(runtime.health()["healthy"], false);
        runtime.stop().unwrap();
    }
}
