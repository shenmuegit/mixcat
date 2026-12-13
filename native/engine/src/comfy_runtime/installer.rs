use super::{directory, ensure_root, inside, runtime_environment, PreparedRuntime};
use mixcat_engine::store::javascript_json;
use serde_json::json;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, Mutex},
};
pub trait RuntimeCommandRunner {
    fn run(&self, executable: &Path, args: &[String], root: &Path) -> Result<String, String>;
}
pub fn run_runtime_command(
    executable: &Path,
    args: &[String],
    root: &Path,
) -> Result<String, String> {
    let root = ensure_root(root)?;
    let environment = runtime_environment(&root, None)?;
    let log_path = inside(
        &root,
        &directory(&root, Path::new(".mixcat/comfy/logs"))?.join("prepare.log"),
    )?;
    let log = Arc::new(Mutex::new(
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|error| error.to_string())?,
    ));
    let tail = Arc::new(Mutex::new(Vec::<u8>::new()));
    let mut command = Command::new(executable);
    command
        .args(args)
        .current_dir(&root)
        .env_clear()
        .envs(environment)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let output = child.stdout.take().unwrap();
    let error = child.stderr.take().unwrap();
    let reader = |mut stream: Box<dyn Read + Send>, capture: bool| {
        let log = log.clone();
        let tail = tail.clone();
        std::thread::spawn(move || -> Result<Vec<u8>, String> {
            let mut output = Vec::new();
            let mut bytes = [0; 8192];
            loop {
                let count = stream.read(&mut bytes).map_err(|error| error.to_string())?;
                if count == 0 {
                    break;
                }
                log.lock()
                    .map_err(|_| "Comfy 日志锁不可用。")?
                    .write_all(&bytes[..count])
                    .map_err(|error| error.to_string())?;
                {
                    let mut tail = tail.lock().map_err(|_| "Comfy 输出锁不可用。")?;
                    tail.extend_from_slice(&bytes[..count]);
                    let excess = tail.len().saturating_sub(4096);
                    tail.drain(..excess);
                }
                if capture {
                    output.extend_from_slice(&bytes[..count]);
                    let excess = output.len().saturating_sub(1_000_000);
                    output.drain(..excess);
                }
            }
            Ok(output)
        })
    };
    let output = reader(Box::new(output), true);
    let error = reader(Box::new(error), false);
    let status = child.wait().map_err(|error| error.to_string())?;
    let output = output.join().map_err(|_| "Comfy 输出读取失败。")??;
    error.join().map_err(|_| "Comfy 输出读取失败。")??;
    if !status.success() {
        let code = status
            .code()
            .map(|code| code.to_string())
            .unwrap_or_else(|| "null".into());
        let fallback = format!("Comfy 准备命令失败 ({code})；详见项目内 prepare.log。");
        return Err(failure_diagnostic(
            &String::from_utf8_lossy(&tail.lock().map_err(|_| "Comfy 输出锁不可用。")?),
            &fallback,
            ".mixcat/comfy/logs/prepare.log",
        ));
    }
    Ok(String::from_utf8_lossy(&output).into_owned())
}
pub(super) fn failure_diagnostic(output: &str, fallback: &str, log: &str) -> String {
    #[cfg(windows)]
    {
        let pattern = regex::Regex::new(
            r#"FileNotFoundError: \[Errno 2\][^\r\n]*?[\"']([A-Za-z]:[\\/][^\"'\r\n]+)[\"']"#,
        )
        .unwrap();
        if pattern
            .captures(output)
            .and_then(|value| value.get(1))
            .is_some_and(|path| path.as_str().replace("\\\\", "\\").encode_utf16().count() >= 260)
        {
            return format!("Windows 路径过长可能导致依赖文件无法打开。请在所属项目内选择更短的目录，并在最终位置重新准备运行环境；详见项目日志 {log}。");
        }
    }
    #[cfg(not(windows))]
    let _ = (output, log);
    fallback.into()
}
struct SystemRunner;
impl RuntimeCommandRunner for SystemRunner {
    fn run(&self, executable: &Path, args: &[String], root: &Path) -> Result<String, String> {
        run_runtime_command(executable, args, root)
    }
}
pub fn install_runtime(prepared: &PreparedRuntime, downloads: &Path) -> Result<(), String> {
    install_runtime_with_runner(prepared, downloads, &SystemRunner)
}
pub fn install_runtime_with_runner(
    prepared: &PreparedRuntime,
    downloads: &Path,
    runner: &dyn RuntimeCommandRunner,
) -> Result<(), String> {
    if !cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        return Err("当前 Comfy 运行组合仅支持 Windows x64。".into());
    }
    let root = &prepared.root;
    let manifest = &prepared.manifest;
    let commit = manifest["backend"]["commit"]
        .as_str()
        .ok_or("Comfy 版本清单格式不正确。")?;
    let runtime = directory(
        root,
        &Path::new(".mixcat/comfy/runtime")
            .join(&prepared.version)
            .join("interpreter"),
    )?;
    let run = |executable: &Path, args: Vec<String>| runner.run(executable, &args, root);
    let text = |path: &Path| path.to_string_lossy().into_owned();
    run(
        Path::new("tar.exe"),
        vec![
            "-xf".into(),
            text(&downloads.join("python.zip")),
            "-C".into(),
            text(&runtime),
        ],
    )?;
    run(
        &runtime.join("python.exe"),
        vec![
            "-m".into(),
            "venv".into(),
            text(&prepared.directory.join("venv")),
        ],
    )?;
    let git = Path::new("git");
    let prefix = vec!["-C".into(), text(&prepared.backend)];
    let git_args = |tail: &[&str]| {
        let mut args = prefix.clone();
        args.extend(tail.iter().map(|value| value.to_string()));
        args
    };
    let reusable = if inside(root, &prepared.backend.join(".git"))?.exists() {
        run(
            git,
            git_args(&["cat-file", "-e", &format!("{commit}^{{commit}}")]),
        )
        .and_then(|_| {
            run(
                git,
                git_args(&[
                    "fsck",
                    "--connectivity-only",
                    "--no-reflogs",
                    "--no-dangling",
                    commit,
                ]),
            )
        })
        .and_then(|_| run(git, git_args(&["checkout", "--detach", commit])))
        .is_ok()
    } else {
        false
    };
    if !reusable {
        let source = std::env::var_os("MIXCAT_COMFY_BACKEND_SOURCE").map(std::path::PathBuf::from);
        if let Some(source) = &source {
            inside(root, source)?;
        }
        if inside(root, &prepared.directory.join("ready.json"))?.exists() {
            return Err("不能重建已发布的 Comfy 运行版本。".into());
        }
        if fs::read_dir(inside(root, &prepared.backend)?)
            .map_err(|error| error.to_string())?
            .next()
            .is_some()
        {
            fs::rename(
                &prepared.backend,
                inside(
                    root,
                    &prepared
                        .directory
                        .join(format!("backend-incomplete-{}", crate::registration::id()?)),
                )?,
            )
            .map_err(|error| error.to_string())?;
            directory(
                root,
                &Path::new(".mixcat/comfy/runtime")
                    .join(&prepared.version)
                    .join("backend"),
            )?;
        }
        run(
            git,
            vec![
                "clone".into(),
                "--no-hardlinks".into(),
                "--no-checkout".into(),
                source.as_deref().map(text).unwrap_or_else(|| {
                    manifest["backend"]["repository"]
                        .as_str()
                        .unwrap_or_default()
                        .into()
                }),
                text(&prepared.backend),
            ],
        )?;
        run(git, git_args(&["checkout", "--detach", commit]))?;
    }
    run(
        git,
        git_args(&[
            "remote",
            "set-url",
            "origin",
            manifest["backend"]["repository"]
                .as_str()
                .unwrap_or_default(),
        ]),
    )?;
    if run(git, git_args(&["rev-parse", "HEAD"]))?.trim() != commit
        || !run(git, git_args(&["status", "--porcelain"]))?
            .trim()
            .is_empty()
        || inside(root, &prepared.backend.join(".git/objects/info/alternates"))?.exists()
    {
        return Err("Comfy 上游检出版本或工作区校验失败。".into());
    }
    let lock = inside(root, &prepared.directory.join("requirements.lock"))?;
    fs::write(&lock, super::preparation::requirements_lock(manifest)?)
        .map_err(|error| error.to_string())?;
    run(
        &prepared.python,
        vec![
            "-m".into(),
            "pip".into(),
            "install".into(),
            "--no-index".into(),
            "--only-binary=:all:".into(),
            "--require-hashes".into(),
            "--find-links".into(),
            text(downloads),
            "-r".into(),
            text(&lock),
        ],
    )?;
    run(
        &prepared.python,
        vec!["-m".into(), "pip".into(), "check".into()],
    )?;
    let verify=format!("import importlib.metadata as m,json,platform,struct,sys,sysconfig,torch\nassert platform.python_version()=={}\nassert struct.calcsize('P')==8 and torch.version.cuda is None and not sysconfig.get_config_var('Py_GIL_DISABLED')\nassert m.version('comfyui-frontend-package')=={}\nfor name,version in json.loads(sys.argv[1]).items():\n assert m.version(name)==version,(name,m.version(name))\n",javascript_json(&manifest["python"]["version"],false),javascript_json(&manifest["frontendVersion"],false));
    let mut versions = json!({});
    for package in manifest["packages"]
        .as_array()
        .ok_or("Comfy 依赖锁格式不正确。")?
    {
        versions[package["name"].as_str().ok_or("Comfy 依赖锁格式不正确。")?] =
            package["version"].clone();
    }
    run(
        &prepared.python,
        vec!["-c".into(), verify, javascript_json(&versions, false)],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::{fs, path::PathBuf, sync::Mutex};
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "runtime-install-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        super::super::ensure_root(&path).unwrap()
    }
    #[test]
    fn runtime_command_uses_project_environment_and_returns_real_child_output() {
        let root = fixture();
        let node = std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into());
        let output=run_runtime_command(Path::new(&node),&["-e".into(),"console.log(process.cwd());console.log(process.env.TEMP);console.log(process.env.PYTHONNOUSERSITE)".into()],&root).unwrap();
        assert_eq!(
            output.replace("\r\n", "\n"),
            format!(
                "{}\n{}\n1\n",
                root.display(),
                root.join(".mixcat").join("comfy").join("tmp").display()
            )
        );
        assert!(root.join(".mixcat/comfy/logs/prepare.log").is_file());
    }
    #[cfg(windows)]
    #[test]
    fn installer_matches_original_official_archive_venv_git_lock_and_cpu_verification_commands() {
        let ts_root = fixture();
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runtime-oracle.ts",
            "installer",
            &ts_root,
        );
        let root = fixture();
        let path = root.join(".mixcat/comfy/runtime/runtime-v1");
        fs::create_dir_all(path.join("venv/Scripts")).unwrap();
        fs::create_dir_all(path.join("backend")).unwrap();
        let path = super::super::ensure_root(&path).unwrap();
        let downloads = root.join(".mixcat/comfy/downloads/runtime-v1");
        fs::create_dir_all(&downloads).unwrap();
        let downloads = super::super::ensure_root(&downloads).unwrap();
        let prepared = PreparedRuntime {
            root: root.clone(),
            directory: path.clone(),
            python: path.join("venv").join("Scripts").join("python.exe"),
            backend: path.join("backend"),
            data: root.join(".mixcat/comfy/data"),
            version: "runtime-v1".into(),
            manifest: expected["manifest"].clone(),
        };
        struct Runner {
            calls: Mutex<Vec<Value>>,
            prepared: PreparedRuntime,
        }
        impl RuntimeCommandRunner for Runner {
            fn run(
                &self,
                executable: &Path,
                args: &[String],
                _root: &Path,
            ) -> Result<String, String> {
                self.calls
                    .lock()
                    .unwrap()
                    .push(json!({"executable":executable,"args":args}));
                if args.first().map(String::as_str) == Some("-m")
                    && args.get(1).map(String::as_str) == Some("venv")
                {
                    fs::write(&self.prepared.python, "fixture interpreter").unwrap()
                }
                if args.first().map(String::as_str) == Some("clone") {
                    fs::write(self.prepared.backend.join("main.py"), "fixture backend").unwrap();
                    fs::write(self.prepared.backend.join("LICENSE"), "fixture license").unwrap()
                }
                Ok(if args.iter().any(|arg| arg == "rev-parse") {
                    self.prepared.manifest["backend"]["commit"]
                        .as_str()
                        .unwrap()
                        .into()
                } else {
                    String::new()
                })
            }
        }
        let runner = Runner {
            calls: Mutex::new(Vec::new()),
            prepared: prepared.clone(),
        };
        install_runtime_with_runner(&prepared, &downloads, &runner).unwrap();
        let mapped = expected["calls"].to_string().replace(
            &serde_json::to_string(&ts_root.to_string_lossy()).unwrap()[1..serde_json::to_string(
                &ts_root.to_string_lossy(),
            )
            .unwrap()
            .len()
                - 1],
            &serde_json::to_string(&root.to_string_lossy()).unwrap()[1..serde_json::to_string(
                &root.to_string_lossy(),
            )
            .unwrap()
            .len()
                - 1],
        );
        assert_eq!(
            json!(*runner.calls.lock().unwrap()),
            serde_json::from_str::<Value>(&mapped).unwrap()
        );
        assert_eq!(
            fs::read_to_string(path.join("requirements.lock")).unwrap(),
            expected["lock"].as_str().unwrap()
        );
    }
}
