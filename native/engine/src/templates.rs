use crate::native_session::NativeSession;
use mixcat_engine::codex::CodexError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

struct Capability {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    source: &'static str,
    sparse: &'static [&'static str],
}

const CAPABILITIES: &[Capability] = &[
    Capability {
        id: "ecc",
        name: "ECC",
        kind: "plugin",
        source: "https://github.com/affaan-m/ECC",
        sparse: &[
            ".claude-plugin",
            ".codex-plugin",
            "skills",
            "hooks",
            "scripts",
            "agents",
            "rules",
            "contexts",
            "assets",
        ],
    },
    Capability {
        id: "superpowers",
        name: "Superpowers",
        kind: "plugin",
        source: "https://github.com/obra/superpowers-marketplace",
        sparse: &[],
    },
    Capability {
        id: "planning-with-files",
        name: "planning-with-files",
        kind: "plugin",
        source: "https://github.com/OthmanAdi/planning-with-files",
        sparse: &[
            ".claude-plugin",
            ".codex-plugin",
            ".agents",
            ".codex",
            "skills",
            "hooks",
            "scripts",
            "assets",
        ],
    },
    Capability {
        id: "ponytail",
        name: "Ponytail",
        kind: "plugin",
        source: "https://github.com/DietrichGebert/ponytail",
        sparse: &[
            ".claude-plugin",
            ".codex-plugin",
            "skills",
            "hooks",
            "scripts",
            "assets",
        ],
    },
    Capability {
        id: "gitnexus",
        name: "GitNexus",
        kind: "plugin",
        source: "https://github.com/abhigyanpatwari/GitNexus",
        sparse: &[".claude-plugin", "gitnexus-claude-plugin"],
    },
    Capability {
        id: "impeccable",
        name: "Impeccable",
        kind: "skill",
        source: "https://github.com/pbakaus/impeccable",
        sparse: &[],
    },
];

trait Environment {
    fn authorize(&mut self) -> Result<(), String>;
    fn catalog(&mut self, root: &Path) -> Result<Value, String>;
    fn rpc(&mut self, method: &str, params: Value) -> Result<Value, CodexError>;
    fn host_home(&self) -> Option<PathBuf>;
    fn install_skill(&mut self, root: &Path, overwrite: bool) -> Result<(), CodexError>;
}

pub fn run(
    session: &NativeSession,
    root: &Path,
    state: &mut Value,
    command: &Value,
    publish: impl FnMut(&Value) -> Result<(), String>,
) -> Result<Value, String> {
    run_with(
        &mut NativeEnvironment(session),
        root,
        state,
        command,
        publish,
    )
}

struct NativeEnvironment<'a>(&'a NativeSession);

impl Environment for NativeEnvironment<'_> {
    fn authorize(&mut self) -> Result<(), String> {
        self.0.ensure_account()
    }
    fn catalog(&mut self, root: &Path) -> Result<Value, String> {
        self.authorize()?;
        crate::session_queries::catalog_reload(self.0, root)
    }
    fn rpc(&mut self, method: &str, params: Value) -> Result<Value, CodexError> {
        self.authorize().map_err(|message| CodexError {
            message,
            outcome: Some("not-sent"),
            code: None,
            data: None,
        })?;
        self.0.rpc_timeout(method, params, Duration::from_secs(180))
    }
    fn host_home(&self) -> Option<PathBuf> {
        env::var_os("MIXCAT_HOST_CODEX_HOME")
            .or_else(|| env::var_os("CODEX_HOME"))
            .map(PathBuf::from)
            .or_else(|| {
                env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                    .map(|home| PathBuf::from(home).join(".codex"))
            })
    }
    fn install_skill(&mut self, root: &Path, overwrite: bool) -> Result<(), CodexError> {
        install_template_skill(root, overwrite)
    }
}

fn install_error(message: impl Into<String>, unknown: bool) -> CodexError {
    CodexError {
        message: message.into(),
        outcome: Some(if unknown { "unknown" } else { "not-sent" }),
        code: None,
        data: None,
    }
}

fn validate_skill_target(root: &Path) -> Result<(), String> {
    crate::paths::check_root(root)?;
    if !root.is_dir() {
        return Err("项目目录不可用。".into());
    }
    for directory in root.ancestors() {
        if directory
            .join(".git")
            .try_exists()
            .map_err(|error| error.to_string())?
        {
            if directory != root {
                return Err("Impeccable 官方安装器会定位到上层 Git 仓库，超出当前项目；请以仓库根目录创建项目，或跳过此项。".into());
            }
            break;
        }
    }
    for directory in [
        root.join(".agents").join("skills"),
        root.join(".codex").join("skills"),
    ] {
        crate::paths::check_path(&directory)?;
        let mut pending = standalone(&directory, &[json!("impeccable")])?;
        pending.push(directory.join("impeccable"));
        while let Some(path) = pending.pop() {
            crate::paths::check_path(&path)
                .map_err(|_| "已有 Impeccable 目录含目录联接或链接，请先核对安装目标。")?;
            if path.is_dir() {
                pending.extend(entries(&path)?);
            }
        }
    }
    Ok(())
}

fn executable(name: &str) -> Option<PathBuf> {
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(name))
        .find(|path| path.is_file())
        .and_then(|path| path.canonicalize().ok())
}

fn npm_runtime() -> Result<(PathBuf, PathBuf), CodexError> {
    let missing = || {
        install_error(
            "Impeccable 需要官方 npm/npx 运行环境，请安装 Node.js/npm 后重试此项。",
            false,
        )
    };
    let node = env::var_os("MIXCAT_NODE")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
        .and_then(|path| path.canonicalize().ok())
        .or_else(|| executable(if cfg!(windows) { "node.exe" } else { "node" }))
        .ok_or_else(missing)?;
    for directory in env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|directory| directory.is_absolute())
    {
        let shim = directory.join(if cfg!(windows) { "npx.cmd" } else { "npx" });
        let Ok(resolved) = shim.canonicalize() else {
            continue;
        };
        let mut candidates = Vec::new();
        if resolved
            .file_name()
            .is_some_and(|name| name == "npx-cli.js")
        {
            candidates.push(resolved.clone());
        }
        if let Some(parent) = resolved.parent() {
            candidates.push(
                parent
                    .join("node_modules")
                    .join("npm")
                    .join("bin")
                    .join("npx-cli.js"),
            );
        }
        if let Some(cli) = candidates.into_iter().find(|path| path.is_file()) {
            return Ok((node, cli));
        }
    }
    Err(missing())
}

fn install_template_skill(root: &Path, overwrite: bool) -> Result<(), CodexError> {
    validate_skill_target(root).map_err(|message| install_error(message, false))?;
    let (node, cli) = npm_runtime()?;
    install_template_skill_at(root, overwrite, &node, &cli, Duration::from_secs(180))
}

fn install_template_skill_at(
    root: &Path,
    overwrite: bool,
    node: &Path,
    cli: &Path,
    timeout: Duration,
) -> Result<(), CodexError> {
    use std::{
        process::{Command, Stdio},
        thread,
        time::Instant,
    };
    validate_skill_target(root).map_err(|message| install_error(message, false))?;
    let home = inside_project(root, &json!(root.join(".mixcat").join("codex")))
        .map_err(|message| install_error(message, false))?;
    let cache = inside_project(
        root,
        &json!(root
            .join(".mixcat")
            .join("capability-setup")
            .join("npm-cache")),
    )
    .map_err(|message| install_error(message, false))?;
    let mut environment = mixcat_engine::codex::runtime_environment(root, &home)?;
    fs::create_dir_all(&cache).map_err(|error| install_error(error.to_string(), false))?;
    environment.insert(
        "npm_config_cache".into(),
        cache.to_string_lossy().into_owned(),
    );
    environment.insert("ELECTRON_RUN_AS_NODE".into(), "1".into());
    let mut command = Command::new(node);
    command.arg(cli).args([
        "--yes",
        "--package=impeccable",
        "impeccable",
        "install",
        "--providers=codex",
        "--project",
        "--no-hooks",
        "--yes",
    ]);
    if overwrite {
        command.arg("--force");
    }
    command
        .current_dir(root)
        .env_clear()
        .envs(environment)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let failed = "Impeccable 官方安装未完成，请检查网络和 npm 运行环境后重新检查此项。";
    let mut child = command.spawn().map_err(|_| install_error(failed, false))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return if status.success() {
                    Ok(())
                } else {
                    Err(install_error(failed, false))
                }
            }
            Ok(None) if started.elapsed() < timeout => thread::sleep(Duration::from_millis(25)),
            _ => {
                #[cfg(windows)]
                if let Some(system) = env::var_os("SystemRoot") {
                    use std::os::windows::process::CommandExt;
                    let _ =
                        Command::new(PathBuf::from(system).join("System32").join("taskkill.exe"))
                            .args(["/PID", &child.id().to_string(), "/T", "/F"])
                            .creation_flags(0x08000000)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                }
                let _ = child.kill();
                let _ = child.wait();
                return Err(install_error(failed, true));
            }
        }
    }
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn template_name(template: &str) -> Option<&'static str> {
    match template {
        "research-analysis" => Some("调研分析"),
        "content-creation" => Some("内容创作"),
        "bug-fix" => Some("缺陷修复"),
        "web-product" => Some("Web 产品团队"),
        _ => None,
    }
}

fn idle(state: &Value) -> Result<(), String> {
    if list(state, "tasks").iter().any(|task| {
        !matches!(
            task["status"].as_str(),
            Some("completed" | "failed" | "cancelled")
        )
    }) {
        return Err("项目仍有运行或待处理工作，请处理后再准备模板能力。".into());
    }
    Ok(())
}

pub(crate) fn revisions(state: &Value) -> Value {
    json!(list(state, "nodes")
        .iter()
        .map(|node| json!([node["id"], node["revision"]]))
        .collect::<Vec<_>>())
}

fn recommended(node: &str) -> Option<(Vec<&'static str>, Vec<&'static str>)> {
    let role = match node {
        "product" => "ecc:product-lens",
        "requirements" => "ecc:product-capability",
        "design" => "impeccable",
        "frontend" => "ecc:frontend-patterns",
        "backend" => "ecc:backend-patterns",
        "test" => "ecc:e2e-testing",
        "architect" => "ecc:architecture-decision-records",
        "research-lead" | "fact-checker" | "content-checker" => "ecc:research-ops",
        "researcher" => "ecc:deep-research",
        "reporter" | "writer" => "ecc:article-writing",
        "editor" => "ecc:content-engine",
        "diagnose" => "superpowers:systematic-debugging",
        "fix" => "ecc:coding-standards",
        "verify" => "ecc:verification-loop",
        _ => return None,
    };
    let mut skills = vec![role, "planning-with-files"];
    let mut plugins = vec!["ecc", "superpowers"];
    if ["frontend", "backend", "test", "diagnose", "fix", "verify"].contains(&node) {
        skills.push("ponytail:ponytail");
        skills.push(match node {
            "test" | "verify" => "gitnexus-impact-analysis",
            "diagnose" => "gitnexus-debugging",
            _ => "gitnexus-exploring",
        });
        plugins.push("ponytail");
    }
    Some((skills, plugins))
}

fn provider(name: &str) -> &str {
    if name.starts_with("gitnexus-") {
        "gitnexus"
    } else {
        name.split(':').next().unwrap_or(name)
    }
}

fn matches_skill(name: &str, wanted: &str) -> bool {
    name == wanted
        || name.to_lowercase() == wanted.rsplit(':').next().unwrap_or(wanted).to_lowercase()
        || (["planning-with-files", "gitnexus"].contains(&provider(wanted))
            && name == format!("{}:{wanted}", provider(wanted)))
}

fn is_inside(root: &Path, path: &Path, allow_root: bool) -> bool {
    let mut root = root.to_string_lossy().replace('/', "\\");
    let mut path = path.to_string_lossy().replace('/', "\\");
    if cfg!(windows) {
        root = root.to_lowercase();
        path = path.to_lowercase();
    }
    let root = root.trim_end_matches('\\');
    (allow_root && path == root) || path.starts_with(&format!("{root}\\"))
}

fn find_skill<'a>(catalog: &'a Value, wanted: &str, root: &Path) -> Option<&'a Value> {
    let matches: Vec<_> = list(catalog, "skills")
        .iter()
        .filter(|skill| {
            skill["name"]
                .as_str()
                .is_some_and(|name| matches_skill(name, wanted))
        })
        .collect();
    matches
        .iter()
        .find(|skill| {
            skill["path"]
                .as_str()
                .is_some_and(|path| is_inside(root, Path::new(path), true))
        })
        .copied()
        .or_else(|| matches.first().copied())
}

fn requirements(template: &str) -> Result<Vec<Value>, String> {
    let templates: Value = serde_json::from_str(include_str!("../project-templates.json"))
        .map_err(|error| error.to_string())?;
    let mut skills = Vec::new();
    let mut units = HashSet::new();
    for node in list(&templates[template], "nodes") {
        if let Some((recommended_skills, plugins)) = recommended(node["id"].as_str().unwrap_or(""))
        {
            units.extend(plugins);
            for skill in recommended_skills {
                units.insert(provider(skill));
                if !skills.contains(&skill) {
                    skills.push(skill);
                }
            }
        }
    }
    Ok(CAPABILITIES.iter().filter(|capability|units.contains(capability.id)).map(|capability|json!({"id":capability.id,"name":capability.name,"kind":capability.kind,"skills":skills.iter().filter(|skill|provider(skill)==capability.id).collect::<Vec<_>>()})).collect())
}

fn matching_plugins<'a>(catalog: &'a Value, id: &str) -> Vec<&'a Value> {
    list(catalog, "plugins")
        .iter()
        .filter(|plugin| {
            plugin["id"]
                .as_str()
                .is_some_and(|native| native.split('@').next().unwrap_or("").to_lowercase() == id)
        })
        .collect()
}

fn ready(item: &Value, catalog: &Value, root: &Path) -> bool {
    (item["kind"] == "skill"
        || matching_plugins(catalog, item["id"].as_str().unwrap_or(""))
            .iter()
            .filter(|plugin| plugin["installed"] != false && plugin["enabled"] != false)
            .count()
            == 1)
        && list(item, "skills").iter().all(|skill| {
            skill
                .as_str()
                .is_some_and(|skill| find_skill(catalog, skill, root).is_some())
        })
}

fn fingerprint(path: &Path) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut pending = vec![path.to_path_buf()];
    while let Some(path) = pending.pop() {
        let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        hash.update(path.to_string_lossy().as_bytes());
        #[cfg(windows)]
        let linked = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let linked = metadata.is_symlink();
        if linked {
            hash.update(
                fs::read_link(&path)
                    .map_err(|error| error.to_string())?
                    .to_string_lossy()
                    .as_bytes(),
            );
        } else if metadata.is_dir() {
            pending.extend(entries(&path)?);
        } else {
            hash.update(fs::read(&path).map_err(|error| error.to_string())?);
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn entries(path: &Path) -> Result<Vec<PathBuf>, String> {
    let mut paths = fs::read_dir(path)
        .map_err(|error| error.to_string())?
        .map(|entry| {
            entry
                .map(|entry| entry.path())
                .map_err(|error| error.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    paths.sort_by(|a, b| {
        a.file_name()
            .unwrap()
            .to_string_lossy()
            .encode_utf16()
            .cmp(b.file_name().unwrap().to_string_lossy().encode_utf16())
    });
    Ok(paths)
}

fn standalone(root: &Path, skills: &[Value]) -> Result<Vec<PathBuf>, String> {
    if !root.try_exists().map_err(|error| error.to_string())? {
        return Ok(Vec::new());
    }
    let wanted: HashSet<_> = skills
        .iter()
        .filter_map(Value::as_str)
        .map(|skill| skill.rsplit(':').next().unwrap_or(skill))
        .collect();
    Ok(entries(root)?
        .into_iter()
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    wanted.contains(name)
                        || (wanted.contains("impeccable") && name.ends_with("-impeccable"))
                })
        })
        .collect())
}

fn inspect(
    root: &Path,
    state: &Value,
    catalog: &Value,
    host: Option<&Path>,
    retry: bool,
) -> Result<Value, String> {
    let template = state["project"]["template"]
        .as_str()
        .ok_or("模板类型不正确。")?;
    let mut items = Vec::new();
    for requirement in requirements(template)? {
        let id = requirement["id"].as_str().unwrap();
        let mut existing = Vec::new();
        for plugin in matching_plugins(catalog, id) {
            let mut entry = json!({"scope":if plugin["installed"]==false{"codex"}else{"project"},"name":plugin["name"]});
            if plugin["version"].is_string() {
                entry["version"] = plugin["version"].clone();
            }
            entry["fingerprint"] = json!(format!(
                "{}:{}:{}:{}:{}",
                plugin["id"].as_str().unwrap(),
                plugin["version"].as_str().unwrap_or(""),
                plugin["installed"] != false,
                plugin["enabled"] != false,
                plugin["fingerprint"].as_str().unwrap_or("")
            ));
            existing.push(entry);
        }
        for wanted in list(&requirement, "skills")
            .iter()
            .filter_map(Value::as_str)
        {
            if let Some(skill) = find_skill(catalog, wanted, root) {
                let path = Path::new(skill["path"].as_str().ok_or("原生 skill 路径无效。")?);
                let fingerprint = if path.try_exists().map_err(|error| error.to_string())? {
                    fingerprint(path.parent().ok_or("原生 skill 路径无效。")?)?
                } else {
                    "native".into()
                };
                existing.push(json!({"scope":if is_inside(root,path,true){"project"}else{"codex"},"name":skill["name"],"fingerprint":format!("{}:{fingerprint}",path.display())}));
            }
        }
        let mut directories = vec![
            (root.join(".agents").join("skills"), "project"),
            (root.join(".codex").join("skills"), "project"),
        ];
        if let Some(host) = host {
            directories.push((host.join("skills"), "codex"));
            if let Some(parent) = host.parent() {
                directories.push((parent.join(".agents").join("skills"), "codex"));
            }
        }
        for (directory, scope) in directories {
            for path in standalone(&directory, list(&requirement, "skills"))? {
                existing.push(json!({"scope":scope,"name":path.file_name().unwrap().to_string_lossy(),"fingerprint":format!("{}:{}",path.display(),fingerprint(&path)?)}));
            }
        }
        let prior = list(&state["templateSetup"], "items")
            .iter()
            .find(|item| item["id"] == id);
        let keep_skip = retry && prior.is_some_and(|prior| prior["state"] == "skipped");
        let installed = prior.is_some_and(|prior| {
            prior["state"] == "installed"
                && ready(&requirement, catalog, root)
                && prior["existing"] == json!(existing)
        });
        let status = if keep_skip {
            "skipped"
        } else if installed {
            "installed"
        } else if prior.is_some_and(|prior| prior["state"] == "needs_auth") {
            "needs_auth"
        } else if prior
            .is_some_and(|prior| prior["state"] == "unknown" || prior["state"] == "installing")
        {
            "unknown"
        } else if existing.is_empty() {
            "missing"
        } else {
            "existing"
        };
        let mut item = json!({"id":requirement["id"],"name":requirement["name"],"kind":requirement["kind"],"skills":requirement["skills"],"existing":existing,"state":status});
        if keep_skip || status == "needs_auth" {
            if let Some(message) = prior.and_then(|prior| prior.get("message")) {
                item["message"] = message.clone();
            }
        }
        items.push(item);
    }
    let observation = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(
                &json!({"template":template,"root":root,"nodes":revisions(state),"items":items})
            )
            .map_err(|error| error.to_string())?
        )
    );
    let errors: Vec<_> = list(catalog, "errors")
        .iter()
        .filter_map(Value::as_str)
        .filter(|error| {
            [
                "skills/list",
                "plugin/installed",
                "宿主插件目录",
                "项目插件缓存",
            ]
            .iter()
            .any(|prefix| error.starts_with(prefix))
        })
        .collect();
    let needs_choices = items.iter().any(|item| {
        matches!(
            item["state"].as_str(),
            Some("existing" | "unknown" | "needs_auth")
        )
    });
    let can_reuse = errors.is_empty()
        && !items.is_empty()
        && items.iter().all(|item| {
            matches!(item["state"].as_str(), Some("existing" | "installed"))
                && if item["kind"] == "plugin" {
                    !matching_plugins(catalog, item["id"].as_str().unwrap()).is_empty()
                } else {
                    ready(item, catalog, root)
                }
        });
    let mut report = json!({"projectId":state["project"]["id"],"template":template,"target":root,"observation":observation,"needsChoices":needs_choices,"canReuseExisting":can_reuse,"items":items,"status":"pending"});
    if !errors.is_empty() {
        report["blocked"] = json!(true);
        report["message"] = json!(format!("无法确认已有能力，尚未安装：{}", errors.join("；")));
    }
    Ok(report)
}

fn current(state: &Value, definition: &Value) -> Result<(), String> {
    idle(state)?;
    if revisions(state) != *definition {
        return Err("节点配置已变化，请重新检查模板能力。".into());
    }
    Ok(())
}

fn read(
    environment: &mut impl Environment,
    root: &Path,
    state: &Value,
    definition: &Value,
) -> Result<Value, String> {
    let catalog = environment.catalog(root)?;
    current(state, definition)?;
    Ok(catalog)
}

fn inside_project(root: &Path, value: &Value) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.as_str().ok_or("官方市场未返回有效安装位置。")?);
    crate::paths::check_root(root)?;
    crate::paths::check_root(&path)?;
    if !is_inside(root, &path, false)
        || path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    Ok(path)
}

fn decision_ready(report: &mut Value, decision: Option<&Value>) -> Result<bool, String> {
    if let Some(decision) = decision {
        let choices = decision["choices"]
            .as_object()
            .ok_or("模板能力选择不正确，请重新检查。")?;
        if !decision["observation"].is_string()
            || choices.iter().any(|(id, choice)| {
                !list(report, "items").iter().any(|item| item["id"] == *id)
                    || !matches!(choice.as_str(), Some("overwrite" | "skip"))
            })
        {
            return Err("模板能力选择不正确，请重新检查。".into());
        }
        if decision["observation"] != report["observation"] {
            report["needsChoices"] = json!(true);
            report["message"] = json!("已有能力或节点配置发生变化，请重新选择覆盖或跳过。");
            return Ok(false);
        }
    }
    Ok(report["blocked"] != true
        && list(report, "items").iter().all(|item| {
            !matches!(
                item["state"].as_str(),
                Some("existing" | "unknown" | "needs_auth")
            ) || decision.is_some_and(|decision| {
                decision["choices"]
                    .get(item["id"].as_str().unwrap())
                    .is_some()
            })
        }))
}

fn settled(item: &Value) -> bool {
    matches!(item["state"].as_str(), Some("installed" | "skipped"))
}

enum InstallFailure {
    Error(CodexError),
    Changed(Value),
}

impl From<String> for InstallFailure {
    fn from(message: String) -> Self {
        Self::Error(CodexError {
            message,
            outcome: Some("not-sent"),
            code: None,
            data: None,
        })
    }
}
impl From<&str> for InstallFailure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}
impl From<CodexError> for InstallFailure {
    fn from(error: CodexError) -> Self {
        Self::Error(error)
    }
}

fn before_install(
    environment: &mut impl Environment,
    root: &Path,
    state: &Value,
    definition: &Value,
    item: &Value,
    retry: bool,
) -> Result<(), InstallFailure> {
    let catalog = read(environment, root, state, definition)?;
    let mut latest = inspect(
        root,
        state,
        &catalog,
        environment.host_home().as_deref(),
        retry,
    )?;
    let observed = list(&latest, "items")
        .iter()
        .find(|candidate| candidate["id"] == item["id"])
        .ok_or("模板能力目录不完整。")?;
    if latest["blocked"] == true || observed["existing"] != item["existing"] {
        latest["needsChoices"] = json!(true);
        if latest.get("message").is_none() {
            latest["message"] = json!("安装前已有能力发生变化，请重新选择覆盖或跳过。");
        }
        return Err(InstallFailure::Changed(latest));
    }
    Ok(())
}

fn install_capability(
    environment: &mut impl Environment,
    root: &Path,
    state: &Value,
    definition: &Value,
    item: &Value,
    overwrite: bool,
    retry: bool,
) -> Result<bool, InstallFailure> {
    let id = item["id"].as_str().ok_or("模板能力无效。")?;
    let capability = CAPABILITIES
        .iter()
        .find(|capability| capability.id == id)
        .ok_or("模板能力不支持。")?;
    current(state, definition)?;
    if capability.kind == "skill" {
        before_install(environment, root, state, definition, item, retry)?;
        environment.install_skill(root, overwrite)?;
        current(state, definition)?;
        return Ok(false);
    }
    let mut params = json!({"source":capability.source});
    if !capability.sparse.is_empty() {
        params["sparsePaths"] = json!(capability.sparse);
    }
    let added = environment.rpc("marketplace/add", params)?;
    current(state, definition)?;
    let market_name = added["marketplaceName"]
        .as_str()
        .ok_or("官方市场注册未返回安装位置。")?;
    let installed_root = inside_project(root, &added["installedRoot"])?;
    let response = environment.rpc("plugin/list", json!({"cwds":[root],"forceRefetch":false}))?;
    current(state, definition)?;
    let market = list(&response, "marketplaces")
        .iter()
        .find(|market| {
            market["name"] == market_name
                && list(market, "plugins")
                    .iter()
                    .any(|plugin| plugin["name"] == id)
        })
        .ok_or_else(|| format!("官方市场未提供 {} 的安装入口。", capability.name))?;
    let market_path = inside_project(root, &market["path"])?;
    if !is_inside(&installed_root, &market_path, true) {
        return Err("官方市场位置发生变化，请重新检查。".into());
    }
    let native_id = list(market, "plugins")
        .iter()
        .find(|plugin| plugin["name"] == id)
        .and_then(|plugin| plugin["id"].as_str())
        .filter(|id| !id.is_empty())
        .ok_or("官方市场未提供原生插件标识。")?
        .to_owned();
    let before = environment.rpc("plugin/installed", json!({"cwds":[root]}))?;
    current(state, definition)?;
    if !before["marketplaces"].is_array() || !list(&before, "marketplaceLoadErrors").is_empty() {
        return Err("无法确认已有原生插件，请重新检查。".into());
    }
    let mut superseded = Vec::new();
    for previous in list(&before, "marketplaces") {
        for plugin in list(previous, "plugins") {
            let Some(previous_id) = plugin["id"].as_str() else {
                continue;
            };
            if plugin["installed"] != true
                || previous_id.split('@').next().unwrap_or("").to_lowercase() != id
                || previous_id == native_id
            {
                continue;
            }
            if !overwrite {
                return Err("发现同名原生插件，请重新选择覆盖或跳过。".into());
            }
            if !previous["path"].is_string() {
                return Err(
                    "已有同名插件由其他 Codex 环境管理，请先通过官方插件管理处理，或跳过此项。"
                        .into(),
                );
            }
            inside_project(root, &previous["path"])?;
            superseded.push(previous_id.to_owned());
        }
    }
    before_install(environment, root, state, definition, item, retry)?;
    let attempt = crate::registration::id()?;
    let result = environment.rpc(
        "plugin/install",
        json!({"marketplacePath":market_path,"pluginName":id,"installAttemptId":attempt}),
    )?;
    current(state, definition)?;
    let Some(apps) = result["appsNeedingAuth"].as_array() else {
        return Err(InstallFailure::Error(CodexError {
            message: "原生安装结果不完整，请重新检查实际能力。".into(),
            outcome: Some("unknown"),
            code: None,
            data: None,
        }));
    };
    if !superseded.is_empty() {
        let installed = environment.rpc("plugin/installed", json!({"cwds":[root]}))?;
        current(state, definition)?;
        if !list(&installed, "marketplaces").iter().any(|market| {
            list(market, "plugins").iter().any(|plugin| {
                plugin["id"] == native_id
                    && plugin["installed"] == true
                    && plugin["enabled"] == true
            })
        }) {
            return Err("新插件尚未确认可用，已保留旧安装。".into());
        }
        for plugin_id in superseded {
            environment.rpc("plugin/uninstall", json!({"pluginId":plugin_id}))?;
            current(state, definition)?;
        }
    }
    Ok(!apps.is_empty())
}

fn progress(
    state: &mut Value,
    report: &Value,
    publish: &mut impl FnMut(&Value) -> Result<(), String>,
) -> Result<(), String> {
    let mut draft = state.clone();
    draft["templateSetup"] = json!({"status":"pending","items":report["items"]});
    publish(&draft)?;
    *state = draft;
    Ok(())
}

fn prepare(
    environment: &mut impl Environment,
    root: &Path,
    state: &mut Value,
    command: &Value,
    publish: &mut impl FnMut(&Value) -> Result<(), String>,
) -> Result<Value, String> {
    idle(state)?;
    let definition = revisions(state);
    let retry = command["retryUnfinished"] == true;
    let catalog = read(environment, root, state, &definition)?;
    let mut report = inspect(
        root,
        state,
        &catalog,
        environment.host_home().as_deref(),
        retry,
    )?;
    if command["phase"] == "inspect" || !decision_ready(&mut report, command.get("decision"))? {
        return Ok(json!({"templateSetup":report}));
    }
    for index in 0..list(&report, "items").len() {
        current(state, &definition)?;
        if settled(&report["items"][index]) {
            continue;
        }
        let id = report["items"][index]["id"].as_str().unwrap().to_owned();
        if command["decision"]["choices"][&id] == "skip" {
            let pending_auth = report["items"][index]["state"] == "needs_auth";
            if !pending_auth {
                report["items"][index]["state"] = json!("skipped");
            }
            report["items"][index]["message"] = json!(if pending_auth {
                "已跳过重新安装，仍需通过官方流程完成账号授权。"
            } else {
                "已按你的选择跳过，不覆盖已有能力。"
            });
            progress(state, &report, publish)?;
            continue;
        }
        match before_install(
            environment,
            root,
            state,
            &definition,
            &report["items"][index],
            retry,
        ) {
            Ok(()) => {}
            Err(InstallFailure::Changed(latest)) => return Ok(json!({"templateSetup":latest})),
            Err(InstallFailure::Error(error)) => return Err(error.message),
        }
        let pending_auth = report["items"][index]["state"] == "needs_auth";
        if !pending_auth {
            report["items"][index]["state"] = json!("installing");
        }
        report["items"][index]["message"] = json!(format!(
            "正在通过官方流程安装 {}…",
            report["items"][index]["name"].as_str().unwrap()
        ));
        progress(state, &report, publish)?;
        let install = install_capability(
            environment,
            root,
            state,
            &definition,
            &report["items"][index],
            command["decision"]["choices"][&id] == "overwrite",
            retry,
        )
        .and_then(|needs_auth| {
            let observed_catalog = read(environment, root, state, &definition)?;
            let actual = inspect(
                root,
                state,
                &observed_catalog,
                environment.host_home().as_deref(),
                false,
            )?;
            let actual = list(&actual, "items")
                .iter()
                .find(|item| item["id"] == id)
                .ok_or("模板能力目录不完整。")?;
            Ok((needs_auth, observed_catalog, actual["existing"].clone()))
        });
        match install {
            Ok((needs_auth, catalog, existing)) => {
                report["items"][index]["existing"] = existing;
                let (status, message) = if needs_auth {
                    ("needs_auth", "已安装，需要按官方流程完成相关账号授权。")
                } else if ready(&report["items"][index], &catalog, root) {
                    ("installed", "已安装，并已从实际能力目录确认。")
                } else {
                    (
                        "failed",
                        "安装流程已返回，所需能力尚未全部发现，请重新检查此项。",
                    )
                };
                report["items"][index]["state"] = json!(status);
                report["items"][index]["message"] = json!(message);
            }
            Err(InstallFailure::Changed(latest)) => return Ok(json!({"templateSetup":latest})),
            Err(InstallFailure::Error(error)) => {
                report["items"][index]["state"] = json!(if pending_auth {
                    "needs_auth"
                } else if error.outcome == Some("unknown") {
                    "unknown"
                } else {
                    "failed"
                });
                report["items"][index]["message"] = json!(format!(
                    "{}{}",
                    if pending_auth {
                        "重新安装未确认，仍需通过官方流程完成授权。"
                    } else {
                        ""
                    },
                    error.message
                ));
            }
        }
        progress(state, &report, publish)?;
    }
    current(state, &definition)?;
    let overwritten: Vec<_> = list(&report, "items")
        .iter()
        .filter(|item| {
            item["state"] == "installed"
                && command["decision"]["choices"][item["id"].as_str().unwrap()] == "overwrite"
        })
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect();
    let catalog = configure(environment, root, state, &overwritten)?;
    let mut observed = state.clone();
    observed.as_object_mut().unwrap().remove("templateSetup");
    let mut actual = inspect(
        root,
        &observed,
        &catalog,
        environment.host_home().as_deref(),
        false,
    )?;
    let mut available = true;
    let blocked = actual["blocked"] == true;
    for item in actual["items"].as_array_mut().unwrap() {
        let previous = list(&report, "items")
            .iter()
            .find(|previous| previous["id"] == item["id"])
            .unwrap();
        item["state"] = previous["state"].clone();
        if let Some(message) = previous.get("message") {
            item["message"] = message.clone();
        }
        let item_ready = ready(item, &catalog, root);
        available &= item_ready;
        if item["state"] == "skipped" {
            item["message"] = json!(if item_ready {
                "已跳过安装，当前可用。"
            } else {
                "已跳过安装，当前项目未启用此项。"
            });
        } else if item["state"] == "installed" && !item_ready && !blocked {
            item["state"] = json!("failed");
            item["message"] = json!("当前项目尚未发现所需能力，请重新检查此项。");
        }
    }
    actual["status"] = json!(if !blocked && list(&actual, "items").iter().all(settled) {
        if available {
            "ready"
        } else {
            "complete"
        }
    } else {
        "partial"
    });
    actual["needsChoices"] = json!(false);
    state["templateSetup"] = json!({"status":actual["status"],"items":actual["items"]});
    if blocked {
        state["templateSetup"]["blocked"] = json!(true);
    }
    Ok(json!({"catalog":catalog,"templateSetup":actual}))
}

fn configure(
    environment: &mut impl Environment,
    root: &Path,
    state: &mut Value,
    overwritten: &[String],
) -> Result<Value, String> {
    idle(state)?;
    let original = revisions(state);
    let mut catalog = environment.catalog(root)?;
    idle(state)?;
    if original != revisions(state) {
        return Err("节点配置已变化，请重新配置推荐能力。".into());
    }
    let mut missing = Vec::new();
    let mut draft = state.clone();
    for node in list(state, "nodes") {
        let Some((wanted_skills, wanted_plugins)) = recommended(node["id"].as_str().unwrap_or(""))
        else {
            continue;
        };
        let mut skills = list(node, "skills").to_vec();
        let mut plugins = list(node, "plugins").to_vec();
        for wanted in wanted_skills {
            let Some(entry) = find_skill(&catalog, wanted, root) else {
                missing.push(format!(
                    "{}: skill {wanted}",
                    node["id"].as_str().unwrap_or("")
                ));
                continue;
            };
            if overwritten.iter().any(|id| id == provider(wanted)) {
                skills.retain(|skill| {
                    !skill["name"]
                        .as_str()
                        .is_some_and(|name| matches_skill(name, wanted))
                });
            } else if skills.iter().any(|skill| {
                skill["name"]
                    .as_str()
                    .is_some_and(|name| matches_skill(name, wanted))
            }) {
                continue;
            }
            if !skills.iter().any(|skill| skill["path"] == entry["path"]) {
                skills.push(json!({"name":entry["name"],"path":entry["path"]}));
            }
        }
        for wanted in wanted_plugins {
            let Some(entry) = list(&catalog, "plugins").iter().find(|plugin| {
                plugin["installed"] != false
                    && plugin["enabled"] != false
                    && (plugin["id"].as_str().is_some_and(|id| {
                        id.split('@').next().unwrap_or("").to_lowercase() == wanted
                    }) || plugin["name"]
                        .as_str()
                        .is_some_and(|name| name.to_lowercase() == wanted))
            }) else {
                missing.push(format!(
                    "{}: plugin {wanted}",
                    node["id"].as_str().unwrap_or("")
                ));
                continue;
            };
            if overwritten.iter().any(|id| id == wanted) {
                plugins.retain(|plugin| {
                    !plugin["id"].as_str().is_some_and(|id| {
                        id.split('@').next().unwrap_or("").to_lowercase() == wanted
                    })
                });
            } else if plugins.iter().any(|plugin| {
                plugin["id"]
                    .as_str()
                    .is_some_and(|id| id.split('@').next().unwrap_or("").to_lowercase() == wanted)
            }) {
                continue;
            }
            if !plugins.iter().any(|plugin| plugin["id"] == entry["id"]) {
                plugins.push(json!({"id":entry["id"],"name":entry["name"]}));
            }
        }
        if list(node, "skills") != skills || list(node, "plugins") != plugins {
            let mut next = node.clone();
            next["skills"] = json!(skills);
            next["plugins"] = json!(plugins);
            crate::graph::edit(&mut draft, &json!({"type":"save_node","node":next}))?;
        }
    }
    let template = template_name(state["project"]["template"].as_str().unwrap_or(""))
        .ok_or("当前项目不是可配置的内置工作流模板。")?;
    let suffix = if missing.is_empty() {
        String::new()
    } else {
        format!("仍有 {} 项未发现。", missing.len())
    };
    if !draft["activities"].is_array() {
        draft["activities"] = json!([]);
    }
    let id = list(&draft, "activities")
        .last()
        .and_then(|activity| activity["id"].as_u64())
        .unwrap_or(0)
        + 1;
    draft["activities"].as_array_mut().unwrap().push(json!({"id":id,"nodeId":null,"taskId":null,"kind":"definition","text":format!("{template}模板推荐能力已按实际目录配置。{suffix}"),"createdAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)}));
    if !catalog["errors"].is_array() {
        catalog["errors"] = json!([]);
    }
    catalog["errors"].as_array_mut().unwrap().extend(
        missing
            .iter()
            .map(|item| json!(format!("未发现推荐能力：{item}"))),
    );
    *state = draft;
    Ok(catalog)
}

fn run_with(
    environment: &mut impl Environment,
    root: &Path,
    state: &mut Value,
    command: &Value,
    mut publish: impl FnMut(&Value) -> Result<(), String>,
) -> Result<Value, String> {
    crate::paths::check_root(root)?;
    if template_name(state["project"]["template"].as_str().unwrap_or("")).is_none() {
        return Err("当前项目不是可配置的内置工作流模板。".into());
    }
    if command["projectId"]
        .as_str()
        .is_some_and(|id| state["project"]["id"] != id)
    {
        return Err("项目归属不正确。".into());
    }
    environment.authorize()?;
    match command["type"].as_str() {
        Some("configure_template") => Ok(json!({"catalog":configure(environment,root,state,&[])?})),
        Some("template_setup") => {
            if !state["templateSetup"].is_object() {
                return Err("只有新建模板项目可以准备模板能力。".into());
            }
            if !matches!(command["phase"].as_str(), Some("inspect" | "install")) {
                return Err("模板能力操作不正确。".into());
            }
            prepare(environment, root, state, command, &mut publish)
        }
        _ => Err("模板能力操作不正确。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::BTreeMap,
        fs,
        sync::atomic::{AtomicUsize, Ordering},
    };

    static NEXT_ROOT: AtomicUsize = AtomicUsize::new(1);

    struct Fixture {
        root: PathBuf,
        installed: BTreeMap<String, String>,
        calls: Vec<(String, Value)>,
        authorized: bool,
        fail: Option<String>,
        skill_runtime: Option<(PathBuf, PathBuf)>,
        auth: Option<String>,
        malformed: bool,
        discovery_errors: Vec<Value>,
        market_race: Option<(String, String)>,
    }

    impl Fixture {
        fn new() -> Self {
            let root = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join(".runtime")
                .join("verification")
                .join("templates")
                .join(format!(
                    "{}-{}",
                    std::process::id(),
                    NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
                ));
            crate::paths::check_root(&root).unwrap();
            fs::create_dir_all(&root).unwrap();
            Self {
                root,
                installed: BTreeMap::new(),
                calls: Vec::new(),
                authorized: true,
                fail: None,
                skill_runtime: None,
                auth: None,
                malformed: false,
                discovery_errors: Vec::new(),
                market_race: None,
            }
        }

        fn state(&self, template: &str) -> Value {
            let templates: Value =
                serde_json::from_str(include_str!("../project-templates.json")).unwrap();
            let mut nodes = templates[template]["nodes"].clone();
            for node in nodes.as_array_mut().unwrap() {
                node["revision"] = json!(1);
                node["threads"] =
                    json!({"codex":format!("native-{}",node["id"].as_str().unwrap())});
                node["status"] = json!("idle");
            }
            json!({"project":{"id":"project-template","root":self.root,"template":template,"mode":"codex"},"nodes":nodes,"tasks":[],"activities":[],"archivedNodes":[],"edges":[],"templateSetup":{"status":"pending","items":[]}})
        }

        fn catalog_value(&self) -> Value {
            let providers: &[(&str, &[&str])] = &[
                (
                    "ecc",
                    &[
                        "research-ops",
                        "deep-research",
                        "article-writing",
                        "content-engine",
                        "coding-standards",
                        "verification-loop",
                        "product-lens",
                        "product-capability",
                        "frontend-patterns",
                        "backend-patterns",
                        "e2e-testing",
                        "architecture-decision-records",
                    ],
                ),
                ("superpowers", &["systematic-debugging"]),
                ("planning-with-files", &["planning-with-files"]),
                ("ponytail", &["ponytail"]),
                (
                    "gitnexus",
                    &[
                        "gitnexus-exploring",
                        "gitnexus-debugging",
                        "gitnexus-impact-analysis",
                    ],
                ),
            ];
            let mut skills:Vec<Value> = self.installed.keys().flat_map(|id| {
                let provider = id.split('@').next().unwrap();
                providers.iter().find(|(name,_)| *name == provider).into_iter().flat_map(move |(_,skills)| skills.iter().map(move |skill| json!({"name":format!("{provider}:{skill}"),"path":self.root.join("native-skills").join(id).join(skill).join("SKILL.md")})))
            }).collect();
            let standalone = self
                .root
                .join(".agents")
                .join("skills")
                .join("impeccable")
                .join("SKILL.md");
            if standalone.is_file() {
                skills.push(json!({"name":"impeccable","path":standalone}));
            }
            let plugins:Vec<Value> = self.installed.iter().map(|(id,version)| json!({"id":id,"name":id.split('@').next().unwrap(),"version":version})).collect();
            json!({"models":[],"skills":skills,"plugins":plugins,"errors":self.discovery_errors,"hooks":[],"mcpServers":[]})
        }
    }

    impl Environment for Fixture {
        fn authorize(&mut self) -> Result<(), String> {
            if self.authorized {
                Ok(())
            } else {
                Err("fixture login required".into())
            }
        }
        fn catalog(&mut self, _root: &Path) -> Result<Value, String> {
            Ok(self.catalog_value())
        }
        fn rpc(&mut self, method: &str, params: Value) -> Result<Value, CodexError> {
            self.calls.push((method.into(), params.clone()));
            match method {
                "marketplace/add" => {
                    if let Some((id, version)) = self.market_race.take() {
                        self.installed.insert(id, version);
                    }
                    let source = params["source"].as_str().unwrap();
                    let id = if source.contains("superpowers") {
                        "superpowers"
                    } else if source.contains("ECC") {
                        "ecc"
                    } else {
                        source.rsplit('/').next().unwrap()
                    };
                    let id = id.to_lowercase();
                    Ok(
                        json!({"marketplaceName":id,"installedRoot":self.root.join(".mixcat/codex/marketplaces").join(&id),"alreadyAdded":false}),
                    )
                }
                "plugin/list" => Ok(
                    json!({"marketplaces":(["ecc","superpowers","planning-with-files","ponytail","gitnexus"].iter().map(|id|json!({"name":id,"path":self.root.join(".mixcat/codex/marketplaces").join(id).join(".claude-plugin/marketplace.json"),"plugins":[{"id":format!("{id}@official"),"name":id}]})).collect::<Vec<_>>())}),
                ),
                "plugin/installed" => Ok(
                    json!({"marketplaces":[{"path":self.root.join("legacy-market/marketplace.json"),"plugins":self.installed.iter().map(|(id,version)|json!({"id":id,"name":id.split('@').next().unwrap(),"installed":true,"enabled":true,"version":version})).collect::<Vec<_>>()}],"marketplaceLoadErrors":[]}),
                ),
                "plugin/install" => {
                    let id = params["pluginName"].as_str().unwrap();
                    if self.fail.as_deref() == Some(id) {
                        return Err(CodexError {
                            message: "fixture network failure".into(),
                            outcome: Some("not-sent"),
                            code: None,
                            data: None,
                        });
                    }
                    self.installed
                        .insert(format!("{id}@official"), "2.0.0".into());
                    if self.malformed {
                        return Ok(json!({"authPolicy":"ON_INSTALL"}));
                    }
                    Ok(
                        json!({"appsNeedingAuth":if self.auth.as_deref()==Some(id){vec![json!({"id":"fixture-app"})]}else{vec![]},"authPolicy":"ON_INSTALL"}),
                    )
                }
                "plugin/uninstall" => {
                    self.installed.remove(params["pluginId"].as_str().unwrap());
                    Ok(json!({}))
                }
                _ => panic!("unexpected native mutation {method}"),
            }
        }
        fn host_home(&self) -> Option<PathBuf> {
            Some(self.root.join("empty-host"))
        }
        fn install_skill(&mut self, root: &Path, overwrite: bool) -> Result<(), CodexError> {
            let (node, cli) = self.skill_runtime.as_ref().expect("unexpected installer");
            install_template_skill_at(root, overwrite, node, cli, Duration::from_secs(5))
        }
    }

    // Removing role selection or revision updates must break this public command result.
    #[test]
    fn configure_selects_real_catalog_entries_and_preserves_native_sessions() {
        let mut fixture = Fixture::new();
        for id in [
            "ecc@official",
            "superpowers@official",
            "planning-with-files@official",
        ] {
            fixture.installed.insert(id.into(), "1.0.0".into());
        }
        let mut state = fixture.state("research-analysis");
        let root = fixture.root.clone();
        let reply = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"configure_template","projectId":"project-template"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(reply["catalog"]["errors"], json!([]));
        assert_eq!(state["nodes"][0]["skills"][0]["name"], "ecc:research-ops");
        assert_eq!(
            state["nodes"][0]["skills"][1]["name"],
            "planning-with-files:planning-with-files"
        );
        assert_eq!(
            state["nodes"][0]["plugins"],
            json!([{"id":"ecc@official","name":"ecc"},{"id":"superpowers@official","name":"superpowers"}])
        );
        assert_eq!(state["nodes"][0]["revision"], 2);
        assert_eq!(
            state["nodes"][0]["threads"]["codex"],
            "native-research-lead"
        );
        assert_eq!(state["tasks"], json!([]));
    }

    // Installing unrelated template dependencies or omitting a required unit breaks inspection.
    #[test]
    fn inspect_limits_installation_units_to_the_selected_template() {
        let mut fixture = Fixture::new();
        let root = fixture.root.clone();
        let mut state = fixture.state("research-analysis");
        let before = state.clone();
        let reply = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"inspect"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(
            reply["templateSetup"]["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["ecc", "superpowers", "planning-with-files"]
        );
        assert!(list(&reply["templateSetup"], "items")
            .iter()
            .all(|item| item["state"] == "missing"));
        assert_eq!(
            reply["templateSetup"]["items"][0]["skills"],
            json!([
                "ecc:research-ops",
                "ecc:deep-research",
                "ecc:article-writing"
            ])
        );
        assert_eq!(reply["templateSetup"]["needsChoices"], false);
        assert_eq!(reply["templateSetup"]["canReuseExisting"], false);
        assert_eq!(
            reply["templateSetup"]["observation"]
                .as_str()
                .unwrap()
                .len(),
            64
        );
        assert_eq!(state, before);
        assert!(fixture.calls.is_empty());
    }

    // A fake success that skips native installation or capability readback must fail.
    #[test]
    fn install_uses_official_markets_and_configures_only_read_back_capabilities() {
        let mut fixture = Fixture::new();
        let root = fixture.root.clone();
        let mut state = fixture.state("research-analysis");
        let mut progress = Vec::new();
        let reply = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |value| {
                progress.push(value.clone());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(reply["templateSetup"]["status"], "ready");
        assert!(list(&reply["templateSetup"], "items")
            .iter()
            .all(|item| item["state"] == "installed"));
        assert_eq!(
            fixture
                .calls
                .iter()
                .filter(|(method, _)| method == "marketplace/add")
                .map(|(_, params)| params["source"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec![
                "https://github.com/affaan-m/ECC",
                "https://github.com/obra/superpowers-marketplace",
                "https://github.com/OthmanAdi/planning-with-files"
            ]
        );
        assert_eq!(
            fixture
                .calls
                .iter()
                .filter(|(method, _)| method == "plugin/install")
                .map(|(_, params)| params["pluginName"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["ecc", "superpowers", "planning-with-files"]
        );
        for (_, params) in fixture
            .calls
            .iter()
            .filter(|(method, _)| method == "plugin/install")
        {
            let attempt = params["installAttemptId"].as_str().unwrap();
            assert_eq!(attempt.len(), 36);
            assert_eq!(
                attempt.split('-').map(str::len).collect::<Vec<_>>(),
                vec![8, 4, 4, 4, 12]
            );
            assert_eq!(&attempt[14..15], "4");
        }
        assert_eq!(state["nodes"][0]["skills"][0]["name"], "ecc:research-ops");
        assert_eq!(state["templateSetup"]["status"], "ready");
        assert!(progress
            .iter()
            .any(|state| state["templateSetup"]["items"][0]["state"] == "installing"));
        assert_eq!(state["tasks"], json!([]));
    }

    // The existing TypeScript rules are the independent success/failure oracle.
    #[test]
    fn inspection_and_stale_decisions_match_typescript_business_rules() {
        use std::{
            io::Write,
            process::{Command, Stdio},
        };
        let mut fixture = Fixture::new();
        fixture
            .installed
            .insert("ecc@official".into(), "1.0.0".into());
        let root = fixture.root.clone();
        let skill_root = root.join(".agents").join("skills").join("impeccable");
        crate::paths::check_path(&skill_root).unwrap();
        fs::create_dir_all(&skill_root).unwrap();
        fs::write(
            skill_root.join("SKILL.md"),
            "controlled standalone catalog entry",
        )
        .unwrap();
        let catalog = fixture.catalog_value();
        for template in [
            "research-analysis",
            "content-creation",
            "bug-fix",
            "web-product",
        ] {
            let state = fixture.state(template);
            for decision in [
                Value::Null,
                json!({"observation":"outdated","choices":{"ecc":"overwrite"}}),
                json!({"observation":"bad","choices":{"foreign":"skip"}}),
            ] {
                let input = json!({"root":root,"host":fixture.host_home(),"state":state,"catalog":catalog,"decision":decision});
                let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
                let mut process = Command::new("node")
                    .current_dir(&repo)
                    .env("TSX_DISABLE_CACHE", "1")
                    .env("NODE_DISABLE_COMPILE_CACHE", "1")
                    .env("TEMP", root.join("tmp"))
                    .env("TMP", root.join("tmp"))
                    .env("TMPDIR", root.join("tmp"))
                    .args(["--import", "tsx", "native/engine/tests/template-oracle.ts"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap();
                process
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(serde_json::to_string(&input).unwrap().as_bytes())
                    .unwrap();
                let output = process.wait_with_output().unwrap();
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
                let mut actual = inspect(
                    &root,
                    &state,
                    &catalog,
                    fixture.host_home().as_deref(),
                    false,
                )
                .unwrap();
                let actual_ready =
                    decision_ready(&mut actual, (!decision.is_null()).then_some(&decision));
                assert_eq!(actual, expected["report"]);
                match actual_ready {
                    Ok(allowed) => assert_eq!(json!(allowed), expected["allowed"]),
                    Err(error) => assert_eq!(json!(error), expected["error"]),
                }
                let mut configured = state.clone();
                configure(&mut fixture, &root, &mut configured, &[]).unwrap();
                let mut selected = expected["selected"]["nodes"].clone();
                for (index, node) in selected.as_array_mut().unwrap().iter_mut().enumerate() {
                    if list(&state["nodes"][index], "skills") != list(node, "skills")
                        || list(&state["nodes"][index], "plugins") != list(node, "plugins")
                    {
                        node["revision"] = json!(node["revision"].as_u64().unwrap() + 1);
                    }
                }
                for (index, node) in selected.as_array().unwrap().iter().enumerate() {
                    for field in [
                        "id",
                        "name",
                        "instructions",
                        "tools",
                        "resultSchema",
                        "position",
                        "revision",
                        "model",
                        "planId",
                        "threads",
                        "status",
                        "skills",
                        "plugins",
                    ] {
                        assert_eq!(
                            configured["nodes"][index][field], node[field],
                            "{template} {} field {field}",
                            node["id"]
                        );
                    }
                }
            }
        }
    }

    // Replacing the official CLI flags or allowing its writes outside the project is a regression.
    #[test]
    fn standalone_skill_runs_authored_cli_with_project_environment_and_no_hooks() {
        let mut fixture = Fixture::new();
        let root = fixture.root.clone();
        crate::paths::check_path(&root.join(".git")).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        let cli = root.join("controlled-npx.cjs");
        fs::write(&cli,r#"const fs=require('node:fs');fs.mkdirSync('.agents/skills/impeccable',{recursive:true});fs.writeFileSync('.agents/skills/impeccable/SKILL.md','Controlled fixture');fs.writeFileSync('installer-result.json',JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),home:process.env.CODEX_HOME,cache:process.env.npm_config_cache,tmp:process.env.TEMP,credential:process.env.OPENAI_API_KEY}));"#).unwrap();
        fixture.skill_runtime = Some((PathBuf::from("node"), cli));
        for id in [
            "ecc",
            "superpowers",
            "planning-with-files",
            "ponytail",
            "gitnexus",
        ] {
            fixture
                .installed
                .insert(format!("{id}@official"), "1.0.0".into());
        }
        let mut state = fixture.state("web-product");
        let report = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"inspect"}),
            |_| Ok(()),
        )
        .unwrap()["templateSetup"]
            .clone();
        let reply=run_with(&mut fixture,&root,&mut state,&json!({"type":"template_setup","phase":"install","decision":{"observation":report["observation"],"choices":{"ecc":"skip","superpowers":"skip","planning-with-files":"skip","ponytail":"skip","gitnexus":"skip"}}}), |_|Ok(())).unwrap();
        assert_eq!(reply["templateSetup"]["status"], "ready");
        let installed: Value =
            serde_json::from_slice(&fs::read(root.join("installer-result.json")).unwrap()).unwrap();
        assert_eq!(
            installed["args"],
            json!([
                "--yes",
                "--package=impeccable",
                "impeccable",
                "install",
                "--providers=codex",
                "--project",
                "--no-hooks",
                "--yes"
            ])
        );
        assert_eq!(installed["cwd"], json!(root));
        assert_eq!(installed["home"], json!(root.join(".mixcat").join("codex")));
        assert_eq!(
            installed["cache"],
            json!(root
                .join(".mixcat")
                .join("capability-setup")
                .join("npm-cache"))
        );
        assert_eq!(
            installed["tmp"],
            json!(root.join(".mixcat").join("codex").join("tmp"))
        );
        assert!(installed.get("credential").is_none());
    }

    #[test]
    fn partial_failure_retries_only_unfinished_units_and_keeps_saved_skips() {
        let mut fixture = Fixture::new();
        fixture.fail = Some("superpowers".into());
        let root = fixture.root.clone();
        let mut state = fixture.state("research-analysis");
        let observation = inspect(
            &root,
            &state,
            &fixture.catalog_value(),
            fixture.host_home().as_deref(),
            false,
        )
        .unwrap()["observation"]
            .clone();
        let first = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install","decision":{"observation":observation,"choices":{"ecc":"skip"}}}),
            |_| Ok(()),
        );
        let first = first.unwrap();
        assert_eq!(first["templateSetup"]["status"], "partial");
        assert_eq!(first["templateSetup"]["items"][0]["state"], "skipped");
        assert_eq!(first["templateSetup"]["items"][1]["state"], "failed");
        fixture.fail = None;
        let next = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install","retryUnfinished":true}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(next["templateSetup"]["status"], "complete");
        assert_eq!(
            fixture
                .calls
                .iter()
                .filter(|(method, params)| method == "plugin/install"
                    && params["pluginName"] == "planning-with-files")
                .count(),
            1
        );
        assert!(!fixture
            .calls
            .iter()
            .any(|(method, params)| method == "plugin/install" && params["pluginName"] == "ecc"));
    }

    #[test]
    fn stale_same_version_files_and_marketplace_races_revoke_overwrite_permission() {
        let mut fixture = Fixture::new();
        let root = fixture.root.clone();
        let folder = root.join(".agents").join("skills").join("research-ops");
        crate::paths::check_path(&folder).unwrap();
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("SKILL.md"), "user skill").unwrap();
        let mut state = fixture.state("research-analysis");
        let report = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"inspect"}),
            |_| Ok(()),
        )
        .unwrap()["templateSetup"]
            .clone();
        fs::write(folder.join("SKILL.md"), "changed at same version").unwrap();
        let stale=run_with(&mut fixture,&root,&mut state,&json!({"type":"template_setup","phase":"install","decision":{"observation":report["observation"],"choices":{"ecc":"overwrite"}}}), |_|Ok(())).unwrap();
        assert_eq!(stale["templateSetup"]["needsChoices"], true);
        assert!(fixture.calls.is_empty());
        fs::remove_file(folder.join("SKILL.md")).unwrap();
        fs::remove_dir(&folder).unwrap();
        fixture.market_race = Some(("ecc@official".into(), "1.0.0".into()));
        let changed = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(changed["templateSetup"]["needsChoices"], true);
        assert!(!fixture
            .calls
            .iter()
            .any(|(method, _)| method == "plugin/install"));
    }

    #[test]
    fn explicit_overwrite_replaces_old_namespace_only_after_native_confirmation() {
        let mut fixture = Fixture::new();
        for id in [
            "ecc@legacy",
            "superpowers@official",
            "planning-with-files@official",
        ] {
            fixture.installed.insert(id.into(), "1.0.0".into());
        }
        let root = fixture.root.clone();
        let mut state = fixture.state("research-analysis");
        state["nodes"][0]["skills"] = json!([{"name":"ecc:research-ops","path":root.join("old-ecc").join("SKILL.md")},{"name":"planning-with-files","path":root.join("user-planning").join("SKILL.md")}]);
        let report = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"inspect"}),
            |_| Ok(()),
        )
        .unwrap()["templateSetup"]
            .clone();
        let result=run_with(&mut fixture,&root,&mut state,&json!({"type":"template_setup","phase":"install","decision":{"observation":report["observation"],"choices":{"ecc":"overwrite","superpowers":"skip","planning-with-files":"skip"}}}), |_|Ok(())).unwrap();
        assert_eq!(result["templateSetup"]["status"], "ready");
        assert!(!fixture.installed.contains_key("ecc@legacy"));
        let install = fixture
            .calls
            .iter()
            .position(|(method, _)| method == "plugin/install")
            .unwrap();
        let uninstall = fixture
            .calls
            .iter()
            .position(|(method, _)| method == "plugin/uninstall")
            .unwrap();
        assert!(install < uninstall);
        assert_eq!(
            state["nodes"][0]["skills"][0],
            json!({"name":"planning-with-files","path":root.join("user-planning").join("SKILL.md")})
        );
        assert_eq!(state["nodes"][0]["skills"][1]["name"], "ecc:research-ops");
    }

    #[test]
    fn authorization_unknown_results_and_discovery_errors_stay_actionable() {
        let mut fixture = Fixture::new();
        let root = fixture.root.clone();
        let mut state = fixture.state("research-analysis");
        fixture.authorized = false;
        assert!(run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Ok(())
        )
        .unwrap_err()
        .contains("login required"));
        assert!(fixture.calls.is_empty());
        fixture.authorized = true;
        fixture.discovery_errors = vec![json!("skills/list: fixture unavailable")];
        let blocked = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(blocked["templateSetup"]["blocked"], true);
        assert!(fixture.calls.is_empty());
        fixture.discovery_errors.clear();
        fixture.malformed = true;
        let unknown = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(unknown["templateSetup"]["items"][0]["state"], "unknown");
        fixture.malformed = false;
        let again = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(again["templateSetup"]["needsChoices"], true);
        let mut other = Fixture::new();
        let root = other.root.clone();
        let mut state = other.state("research-analysis");
        other.auth = Some("ecc".into());
        let pending = run_with(
            &mut other,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(pending["templateSetup"]["items"][0]["state"], "needs_auth");
        let report = run_with(
            &mut other,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"inspect"}),
            |_| Ok(()),
        )
        .unwrap()["templateSetup"]
            .clone();
        let skipped=run_with(&mut other,&root,&mut state,&json!({"type":"template_setup","phase":"install","decision":{"observation":report["observation"],"choices":{"ecc":"skip"}}}), |_|Ok(())).unwrap();
        assert_eq!(skipped["templateSetup"]["status"], "partial");
        assert_eq!(skipped["templateSetup"]["items"][0]["state"], "needs_auth");
    }

    #[test]
    fn active_tasks_and_failed_progress_persistence_prevent_native_mutations() {
        let mut fixture = Fixture::new();
        let root = fixture.root.clone();
        let mut state = fixture.state("research-analysis");
        for status in [
            "running",
            "paused",
            "queued",
            "waiting_source",
            "waiting_review",
            "needs_reconciliation",
        ] {
            state["tasks"] = json!([{"id":"task","nodeId":"research-lead","status":status}]);
            assert!(run_with(
                &mut fixture,
                &root,
                &mut state,
                &json!({"type":"template_setup","phase":"install"}),
                |_| Ok(())
            )
            .is_err());
        }
        state["tasks"] = json!([]);
        let before = state.clone();
        let error = run_with(
            &mut fixture,
            &root,
            &mut state,
            &json!({"type":"template_setup","phase":"install"}),
            |_| Err("fixture storage failure".into()),
        )
        .unwrap_err();
        assert_eq!(error, "fixture storage failure");
        assert_eq!(state, before);
        assert!(fixture.calls.is_empty());
    }

    #[test]
    fn standalone_installer_rejects_ancestor_git_roots_before_starting_a_process() {
        let fixture = Fixture::new();
        let root = fixture.root.clone();
        let nested = root.join("child");
        crate::paths::check_path(&nested).unwrap();
        fs::create_dir(&nested).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        let result = install_template_skill_at(
            &nested,
            true,
            Path::new("not-a-node"),
            Path::new("not-an-installer"),
            Duration::from_millis(50),
        );
        assert!(result.unwrap_err().message.contains("上层 Git 仓库"));
        assert!(!nested.join(".mixcat").exists());
    }
}
