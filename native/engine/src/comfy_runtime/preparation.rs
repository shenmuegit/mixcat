use super::{directory, ensure_root, inside, LifecycleLease};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::Duration,
};

#[derive(Clone, Debug)]
pub struct PreparedRuntime {
    pub root: PathBuf,
    pub directory: PathBuf,
    pub python: PathBuf,
    pub backend: PathBuf,
    pub data: PathBuf,
    pub version: String,
    pub manifest: Value,
}
impl PreparedRuntime {
    #[cfg(test)]
    pub fn to_value(&self) -> Value {
        json!({"root":self.root,"directory":self.directory,"python":self.python,"backend":self.backend,"data":self.data,"version":self.version,"manifest":self.manifest})
    }
}
pub trait PreparationIo: Send + Sync {
    fn download(&self, url: &str, destination: &Path) -> Result<(), String>;
    fn install(&self, prepared: &PreparedRuntime, downloads: &Path) -> Result<(), String>;
}
pub fn requirements_lock(manifest: &Value) -> Result<String, String> {
    let packages = manifest["packages"]
        .as_array()
        .ok_or("Comfy 版本清单格式不正确。")?;
    Ok(packages
        .iter()
        .map(|package| {
            format!(
                "{}=={} --hash=sha256:{}",
                package["name"].as_str().unwrap_or_default(),
                package["version"].as_str().unwrap_or_default(),
                package["sha256"].as_str().unwrap_or_default()
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n")
}
pub fn validate_manifest(manifest: &Value) -> Result<(), String> {
    let matches = |pattern: &str, value: &Value| {
        value
            .as_str()
            .is_some_and(|value| regex::Regex::new(pattern).unwrap().is_match(value))
    };
    if !matches(r"^[a-z0-9][a-z0-9.-]{0,100}$", &manifest["id"]) {
        return Err("Comfy 运行版本格式不正确。".into());
    }
    if !matches(r"^[0-9]+\.[0-9]+\.[0-9]+$", &manifest["python"]["version"])
        || !matches(r"^[0-9]+\.[0-9]+\.[0-9]+$", &manifest["frontendVersion"])
        || !matches(r"^[a-f0-9]{40}$", &manifest["backend"]["commit"])
    {
        return Err("Comfy 版本清单格式不正确。".into());
    }
    let valid_url = |value: &Value| -> Result<bool, String> {
        let url = url::Url::parse(value.as_str().unwrap_or_default()).map_err(|_| "Invalid URL")?;
        Ok(url.scheme() == "https" && url.username().is_empty() && url.password().is_none())
    };
    if !valid_url(&manifest["backend"]["repository"])? {
        return Err("Comfy 上游仓库格式不正确。".into());
    }
    let packages = manifest["packages"]
        .as_array()
        .ok_or("Comfy 版本清单格式不正确。")?;
    for artifact in std::iter::once(&manifest["python"]).chain(packages) {
        if !valid_url(&artifact["url"])? || !matches(r"^[a-f0-9]{64}$", &artifact["sha256"]) {
            return Err("Comfy 下载校验清单格式不正确。".into());
        }
    }
    for package in packages {
        if !matches(r"^[a-zA-Z0-9_.+-]+\.whl$", &package["filename"])
            || !matches(r"^[a-zA-Z0-9_.-]+$", &package["name"])
            || !matches(r"^[a-zA-Z0-9_.+!-]+$", &package["version"])
        {
            return Err("Comfy 依赖锁格式不正确。".into());
        }
    }
    if crate::comfy_store::hash(&requirements_lock(manifest)?) != manifest["lockSha256"] {
        return Err("Comfy 依赖锁 SHA-256 校验失败。".into());
    }
    Ok(())
}
pub fn runtime_environment(
    root: &Path,
    home: Option<&str>,
) -> Result<BTreeMap<String, String>, String> {
    let root = ensure_root(root)?;
    let home = home.unwrap_or(".mixcat/comfy");
    let mut environment = BTreeMap::new();
    for key in [
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "PATH",
        "PATHEXT",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "OS",
        "SystemDrive",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "CommonProgramFiles",
        "CommonProgramFiles(x86)",
        "CommonProgramW6432",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
        "GIT_SSL_CAPATH",
        "NODE_EXTRA_CA_CERTS",
        "NODE_USE_SYSTEM_CA",
        "NODE_USE_ENV_PROXY",
    ] {
        if let Ok(value) = std::env::var(key) {
            environment.insert(key.into(), value);
        }
    }
    let mut bypass = Vec::<String>::new();
    for value in [
        environment.get("NO_PROXY").cloned(),
        environment.get("no_proxy").cloned(),
        Some("127.0.0.1".into()),
        Some("localhost".into()),
        Some("::1".into()),
    ]
    .into_iter()
    .flatten()
    {
        if !value.is_empty() && !bypass.contains(&value) {
            bypass.push(value)
        }
    }
    let bypass = bypass.join(",");
    environment.insert("NO_PROXY".into(), bypass.clone());
    environment.insert("no_proxy".into(), bypass);
    for (key, value) in [
        ("PYTHONHOME", ""),
        ("PYTHONPATH", ""),
        ("PYTHONNOUSERSITE", "1"),
        ("PYTHONDONTWRITEBYTECODE", "1"),
        ("PYTHONUTF8", "1"),
        ("PIP_CONFIG_FILE", "NUL"),
        ("PIP_DISABLE_PIP_VERSION_CHECK", "1"),
    ] {
        environment.insert(key.into(), value.into());
    }
    for (key, relative) in [
        ("HOME", "home"),
        ("USERPROFILE", "home"),
        ("APPDATA", "home/AppData/Roaming"),
        ("LOCALAPPDATA", "home/AppData/Local"),
        ("TEMP", "tmp"),
        ("TMP", "tmp"),
        ("TMPDIR", "tmp"),
        ("PIP_CACHE_DIR", "cache/pip"),
        ("HF_HOME", "cache/huggingface"),
        ("TORCH_HOME", "cache/torch"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_CONFIG_HOME", "home/config"),
        ("XDG_DATA_HOME", "home/data"),
        ("UV_CACHE_DIR", "cache/uv"),
        ("MPLCONFIGDIR", "cache/matplotlib"),
        ("NUMBA_CACHE_DIR", "cache/numba"),
        ("TORCHINDUCTOR_CACHE_DIR", "cache/inductor"),
        ("TRITON_CACHE_DIR", "cache/triton"),
    ] {
        environment.insert(
            key.into(),
            directory(&root, &Path::new(home).join(relative))?
                .to_string_lossy()
                .into_owned(),
        );
    }
    Ok(environment)
}
pub(super) fn file_hash(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hash = Sha256::new();
    let mut bytes = [0; 65536];
    loop {
        let count = file.read(&mut bytes).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        hash.update(&bytes[..count])
    }
    Ok(format!("{:x}", hash.finalize()))
}
struct Preparing {
    hash: String,
    result: Mutex<Option<Result<PreparedRuntime, String>>>,
    finished: Condvar,
}
fn preparing() -> &'static Mutex<HashMap<PathBuf, Arc<Preparing>>> {
    static PREPARING: OnceLock<Mutex<HashMap<PathBuf, Arc<Preparing>>>> = OnceLock::new();
    PREPARING.get_or_init(|| Mutex::new(HashMap::new()))
}
pub struct DefaultPreparationIo;
impl PreparationIo for DefaultPreparationIo {
    fn download(&self, url: &str, destination: &Path) -> Result<(), String> {
        crate::paths::check_root(destination)?;
        crate::paths::check_path(destination)?;
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(600)))
            .http_status_as_error(false)
            .build()
            .into();
        let mut response = agent.get(url).call().map_err(|error| error.to_string())?;
        if !response.status().is_success() {
            return Err(format!("Comfy 下载失败 ({})。", response.status().as_u16()));
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination)
            .map_err(|error| error.to_string())?;
        std::io::copy(&mut response.body_mut().as_reader(), &mut file)
            .map_err(|error| error.to_string())?;
        Ok(())
    }
    fn install(&self, prepared: &PreparedRuntime, downloads: &Path) -> Result<(), String> {
        super::installer::install_runtime(prepared, downloads)
    }
}
pub fn prepare_runtime(
    root: &Path,
    manifest: &Value,
    io: Option<&dyn PreparationIo>,
    lifecycle_owned: bool,
) -> Result<PreparedRuntime, String> {
    let root = ensure_root(root)?;
    validate_manifest(manifest)?;
    let path = directory(
        &root,
        &Path::new(".mixcat/comfy/runtime").join(manifest["id"].as_str().unwrap()),
    )?;
    let manifest_hash = crate::comfy_store::hash(&javascript_json(manifest, false));
    let (active, owner) = {
        let mut entries = preparing().lock().map_err(|_| "Comfy 准备状态锁不可用。")?;
        if let Some(active) = entries.get(&path) {
            if active.hash != manifest_hash {
                return Err("Comfy 运行版本清单冲突。".into());
            }
            (active.clone(), false)
        } else {
            let active = Arc::new(Preparing {
                hash: manifest_hash.clone(),
                result: Mutex::new(None),
                finished: Condvar::new(),
            });
            entries.insert(path.clone(), active.clone());
            (active, true)
        }
    };
    if !owner {
        let mut result = active
            .result
            .lock()
            .map_err(|_| "Comfy 准备状态锁不可用。")?;
        while result.is_none() {
            result = active
                .finished
                .wait(result)
                .map_err(|_| "Comfy 准备状态锁不可用。")?
        }
        return result.as_ref().unwrap().clone();
    }
    let result = (|| {
        let _lease = if lifecycle_owned {
            None
        } else {
            Some(LifecycleLease::acquire(&root)?)
        };
        prepare(
            &root,
            manifest,
            io.unwrap_or(&DefaultPreparationIo),
            &path,
            &manifest_hash,
        )
    })();
    {
        let mut result_slot = active
            .result
            .lock()
            .map_err(|_| "Comfy 准备状态锁不可用。")?;
        *result_slot = Some(result.clone());
        active.finished.notify_all();
    }
    preparing()
        .lock()
        .map_err(|_| "Comfy 准备状态锁不可用。")?
        .remove(&path);
    result
}
fn prepare(
    root: &Path,
    manifest: &Value,
    io: &dyn PreparationIo,
    path: &Path,
    manifest_hash: &str,
) -> Result<PreparedRuntime, String> {
    let prepared = PreparedRuntime {
        root: root.into(),
        directory: path.into(),
        python: inside(
            root,
            &directory(root, &path.join("venv/Scripts"))?.join("python.exe"),
        )?,
        backend: directory(root, &path.join("backend"))?,
        data: directory(root, Path::new(".mixcat/comfy/data"))?,
        version: manifest["id"].as_str().unwrap().into(),
        manifest: manifest.clone(),
    };
    let ready = inside(root, &path.join("ready.json"))?;
    let verify = || -> Result<(), String> {
        for file in [
            &prepared.python,
            &prepared.backend.join("main.py"),
            &prepared.backend.join("LICENSE"),
        ] {
            if !inside(root, file)?.exists() {
                return Err("Comfy 运行文件损坏。".into());
            }
        }
        Ok(())
    };
    let read_ready = || -> Result<bool, String> {
        if !ready.exists() {
            return Ok(false);
        }
        let value: Value =
            serde_json::from_slice(&fs::read(&ready).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        if value["manifestHash"] != manifest_hash {
            return Err("Comfy 已准备版本清单冲突。".into());
        }
        verify()?;
        Ok(true)
    };
    if read_ready()? {
        return Ok(prepared);
    }
    let lease_path = inside(root, &path.join("prepare.sqlite"))?;
    crate::files::database_paths(&lease_path, false)?;
    let lease = rusqlite::Connection::open(&lease_path).map_err(|error| error.to_string())?;
    lease
        .busy_timeout(Duration::ZERO)
        .map_err(|error| error.to_string())?;
    for attempt in 0.. {
        match lease.execute_batch("BEGIN IMMEDIATE") {
            Ok(()) => break,
            Err(rusqlite::Error::SqliteFailure(error, _))
                if matches!(
                    error.code,
                    rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                ) =>
            {
                if read_ready()? {
                    return Ok(prepared);
                }
                if attempt >= 120 {
                    return Err("Comfy 环境正在由另一个进程准备；请稍后重试。".into());
                }
                std::thread::sleep(Duration::from_millis(500))
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    if read_ready()? {
        return Ok(prepared);
    }
    let downloads = directory(
        root,
        &Path::new(".mixcat/comfy/downloads").join(&prepared.version),
    )?;
    let mut python = manifest["python"].clone();
    python["filename"] = json!("python.zip");
    let artifacts = std::iter::once(&python).chain(manifest["packages"].as_array().unwrap());
    for artifact in artifacts {
        let filename = artifact["filename"].as_str().unwrap();
        let destination = inside(root, &downloads.join(filename))?;
        if destination.exists() && file_hash(&destination)? == artifact["sha256"] {
            continue;
        }
        if destination.exists() {
            fs::remove_file(&destination).map_err(|error| error.to_string())?
        }
        let partial = inside(
            root,
            &downloads.join(format!("{filename}.{}.partial", crate::registration::id()?)),
        )?;
        let result = (|| {
            io.download(artifact["url"].as_str().unwrap(), &partial)?;
            if file_hash(&partial)? != artifact["sha256"] {
                return Err("Comfy 下载文件 SHA-256 校验失败。".into());
            }
            fs::rename(&partial, &destination).map_err(|error| error.to_string())
        })();
        let _ = fs::remove_file(&partial);
        result?;
    }
    io.install(&prepared, &downloads)?;
    verify()?;
    let temporary = inside(
        root,
        &path.join(format!("ready-{}.json", crate::registration::id()?)),
    )?;
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        let body = javascript_json(
            &json!({"manifestHash":manifest_hash,"manifest":manifest,"preparedAt":crate::workflow::now()}),
            false,
        );
        file.write_all(body.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, &ready).map_err(|error| error.to_string())
    })();
    let _ = fs::remove_file(&temporary);
    result?;
    read_ready()?;
    Ok(prepared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        sync::atomic::{AtomicUsize, Ordering},
    };
    struct FixtureIo {
        downloads: AtomicUsize,
        installs: AtomicUsize,
    }
    impl PreparationIo for FixtureIo {
        fn download(&self, _url: &str, destination: &Path) -> Result<(), String> {
            self.downloads.fetch_add(1, Ordering::SeqCst);
            fs::write(destination, "official archive").map_err(|error| error.to_string())
        }
        fn install(&self, prepared: &PreparedRuntime, _downloads: &Path) -> Result<(), String> {
            self.installs.fetch_add(1, Ordering::SeqCst);
            fs::write(&prepared.python, "fixture interpreter").unwrap();
            fs::write(prepared.backend.join("main.py"), "fixture backend").unwrap();
            fs::write(prepared.backend.join("LICENSE"), "fixture license").unwrap();
            Ok(())
        }
    }
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "prepare-runtime-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        path
    }
    fn mapped(value: &Value, old: &str, new: &str) -> Value {
        match value {
            Value::String(value) => json!(value.replace(old, new)),
            Value::Array(values) => {
                Value::Array(values.iter().map(|value| mapped(value, old, new)).collect())
            }
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| (key.clone(), mapped(value, old, new)))
                    .collect(),
            ),
            _ => value.clone(),
        }
    }
    #[test]
    fn preparation_matches_typescript_manifest_environment_ready_hash_reuse_and_conflicts() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runtime-oracle.ts",
            "prepare",
            &fixture(),
        );
        for sample in expected["validations"].as_array().unwrap() {
            let result = validate_manifest(&sample["manifest"]);
            if let Some(error) = sample["error"].as_str() {
                assert_eq!(result.unwrap_err(), error)
            } else {
                result.unwrap()
            }
        }
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let io = FixtureIo {
            downloads: AtomicUsize::new(0),
            installs: AtomicUsize::new(0),
        };
        let prepared = prepare_runtime(root, &expected["manifest"], Some(&io), false).unwrap();
        prepare_runtime(root, &expected["manifest"], Some(&io), false).unwrap();
        assert_eq!(
            prepared.to_value(),
            mapped(
                &expected["prepared"],
                expected["tsRoot"].as_str().unwrap(),
                expected["rustRoot"].as_str().unwrap()
            )
        );
        let mut ready: Value =
            serde_json::from_slice(&fs::read(prepared.directory.join("ready.json")).unwrap())
                .unwrap();
        ready.as_object_mut().unwrap().shift_remove("preparedAt");
        assert_eq!(ready, expected["ready"]);
        let environment = runtime_environment(root, None).unwrap();
        for (key, value) in mapped(
            &expected["environment"],
            expected["tsRoot"].as_str().unwrap(),
            expected["rustRoot"].as_str().unwrap(),
        )
        .as_object()
        .unwrap()
        {
            assert_eq!(
                environment.get(key).map(String::as_str),
                value.as_str(),
                "{key}"
            );
        }
        assert!(!environment.contains_key("OPENAI_API_KEY"));
        assert_eq!(
            io.downloads.load(Ordering::SeqCst),
            expected["downloads"].as_u64().unwrap() as usize
        );
        assert_eq!(
            io.installs.load(Ordering::SeqCst),
            expected["installs"].as_u64().unwrap() as usize
        );
        let mut changed = expected["manifest"].clone();
        changed["python"]["version"] = json!("3.14.9");
        assert_eq!(
            prepare_runtime(root, &changed, Some(&io), false).unwrap_err(),
            expected["conflict"].as_str().unwrap()
        );
    }
    #[test]
    fn default_downloader_streams_a_controlled_response_into_the_requested_project_file() {
        use std::{net::TcpListener, sync::atomic::AtomicBool};
        let root = fixture();
        let destination = root.join("archive.partial");
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let finished = Arc::new(AtomicBool::new(false));
        let done = finished.clone();
        let server = std::thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut socket, _)) => {
                        socket.set_nonblocking(false).unwrap();
                        socket
                            .set_read_timeout(Some(Duration::from_secs(5)))
                            .unwrap();
                        socket
                            .set_write_timeout(Some(Duration::from_secs(5)))
                            .unwrap();
                        let mut request = [0; 4096];
                        socket.read(&mut request).unwrap();
                        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\nofficial archive").unwrap();
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("{error}"),
                }
            }
        });
        let result = DefaultPreparationIo.download(&origin, &destination);
        finished.store(true, Ordering::SeqCst);
        server.join().unwrap();
        result.unwrap();
        assert_eq!(fs::read_to_string(destination).unwrap(), "official archive");
    }
}
