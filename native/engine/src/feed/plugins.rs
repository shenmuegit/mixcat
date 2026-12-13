use crate::{
    native_session::NativeSession,
    paths::{check_path, check_root},
};
use serde_json::{json, Value};
use std::{
    io::Read,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value[name]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn cli(session: &NativeSession, root: &Path, args: &[&str]) -> Result<Value, String> {
    let mcp = args[0] == "mcp";
    let dir = if mcp {
        root.join(".mixcat/native-tools")
    } else {
        root.join(".codex/official-discovery")
    };
    check_root(root)?;
    check_path(&dir)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    check_root(&dir)?;
    let failure = if mcp {
        "宿主 MCP「gitnexus」未配置、未启用或无法读取。"
    } else {
        "无法通过官方 CLI 读取宿主插件注册。"
    };
    let mut command = Command::new(session.executable());
    command
        .current_dir(root)
        .args(["-c", &format!("log_dir={}", json!(dir))])
        .args(args)
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = std::env::var_os("MIXCAT_HOST_CODEX_HOME") {
        command.env("CODEX_HOME", home);
    }
    for key in ["TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME"] {
        command.env(key, &dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn().map_err(|_| failure)?;
    let output = child.stdout.take().unwrap();
    let limit = if mcp { 1024 * 1024 } else { 4 * 1024 * 1024 };
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        output
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| failure)?;
        if bytes.len() as u64 > limit {
            return Err(failure);
        }
        serde_json::from_slice(&bytes).map_err(|_| failure)
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                return reader.join().map_err(|_| failure)?.map_err(str::to_owned)
            }
            Ok(Some(_)) => return Err(failure.into()),
            Ok(None) if start.elapsed() < Duration::from_secs(15) => {
                thread::sleep(Duration::from_millis(25))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(failure.into());
            }
        }
    }
}

fn plugins(value: &Value) -> Result<Vec<Value>, String> {
    if !list(value, "marketplaceLoadErrors").is_empty() {
        return Err("原生官方插件市场读取失败。".into());
    }
    let mut items = vec![];
    for market in value["marketplaces"]
        .as_array()
        .ok_or("原生官方插件目录响应无效。")?
    {
        let name = market["name"]
            .as_str()
            .ok_or("原生官方插件市场坐标无效。")?;
        if !market["path"].is_null() && !market["path"].is_string() {
            return Err("原生官方插件市场坐标无效。".into());
        }
        for plugin in market["plugins"]
            .as_array()
            .ok_or("原生官方插件市场坐标无效。")?
        {
            let id = plugin["id"].as_str().ok_or("原生插件标识无效。")?;
            let plugin_name = plugin["name"].as_str().ok_or("原生插件名称无效。")?;
            items.push(json!({"id":id,"name":plugin_name,"marketplace":name,"path":market["path"],"displayName":plugin["interface"]["displayName"].as_str().unwrap_or(plugin_name),
                "installed":plugin["installed"]==true && plugin["enabled"]==true}));
        }
    }
    Ok(items)
}

fn catalog(session: &NativeSession, method: &str, paths: &Value) -> Result<Vec<Value>, String> {
    plugins(
        &session
            .rpc(method, json!({"cwds":paths}))
            .map_err(|e| e.message)?,
    )
}

fn registered(session: &NativeSession, root: &Path) -> Result<Vec<Value>, String> {
    let markets = cli(session, root, &["plugin", "marketplace", "list"])?;
    let mut paths = vec![json!(root)];
    for market in markets["marketplaces"]
        .as_array()
        .ok_or("官方 CLI 市场注册响应无效。")?
    {
        if let (Some(name), Some(path)) = (market["name"].as_str(), market["root"].as_str()) {
            let _ = cli(session, root, &["plugin", "list", "--marketplace", name])?;
            paths.push(json!(path));
        }
    }
    catalog(session, "plugin/list", &json!(paths))
}

pub(super) fn capabilities(session: &NativeSession, root: &Path) -> Result<Value, String> {
    let mut result = crate::session_queries::catalog(session, root)?;
    let mut choices = catalog(session, "plugin/list", &json!([root]))?;
    match registered(session, root) {
        Ok(items) => choices = items,
        Err(error) => result["errors"].as_array_mut().unwrap().push(json!(error)),
    }
    result["plugins"] = json!(choices
        .iter()
        .map(|p| json!({"id":p["id"],"name":p["displayName"],"installed":p["installed"]}))
        .collect::<Vec<_>>());
    Ok(result)
}

fn installed(items: &[Value], id: &Value) -> bool {
    items
        .iter()
        .any(|p| p["id"] == *id && p["installed"] == true)
}
fn ensure(session: &NativeSession, root: &Path, selected: &[Value]) -> Result<(), String> {
    if selected.is_empty() {
        return Ok(());
    }
    let paths = json!([root]);
    let current = catalog(session, "plugin/installed", &paths)?;
    let missing = selected
        .iter()
        .filter(|s| !installed(&current, &s["id"]))
        .collect::<Vec<_>>();
    if missing.is_empty() {
        return Ok(());
    }
    if missing.iter().any(|s| {
        s["id"]
            .as_str()
            .is_some_and(|id| id.contains("@mixcat-import-"))
    }) {
        return Err("该插件缺少官方原生市场坐标，请从个人采集目录重新选择。".into());
    }
    let mut choices = catalog(session, "plugin/list", &paths)?;
    if missing
        .iter()
        .any(|s| !choices.iter().any(|p| p["id"] == s["id"]))
    {
        choices = registered(session, root)?;
    }
    for selection in missing {
        let plugin = choices
            .iter()
            .find(|p| p["id"] == selection["id"])
            .ok_or("插件缺少官方市场坐标。")?;
        let mut coordinate = json!({"pluginName":plugin["name"]});
        if plugin["path"].is_string() {
            coordinate["marketplacePath"] = plugin["path"].clone();
        } else {
            coordinate["remoteMarketplaceName"] = plugin["marketplace"].clone();
        }
        let result = session
            .rpc("plugin/read", coordinate.clone())
            .map_err(|e| e.message)?;
        let observed = &result["plugin"];
        if observed["marketplaceName"] != plugin["marketplace"]
            || observed["summary"]["id"] != plugin["id"]
            || observed["summary"]["name"] != plugin["name"]
        {
            return Err("官方插件身份复核失败。".into());
        }
        let response = session
            .rpc_timeout("plugin/install", coordinate, Duration::from_secs(180))
            .map_err(|e| e.message)?;
        if !list(&response, "appsNeedingAuth").is_empty() {
            return Err("插件仍需原生账号授权。".into());
        }
        if !installed(
            &catalog(session, "plugin/installed", &paths)?,
            &selection["id"],
        ) {
            return Err("原生安装未确认插件已启用。".into());
        }
    }
    Ok(())
}

pub(super) fn selected(
    session: &NativeSession,
    root: &Path,
    caps: &Value,
    servers: &mut Value,
) -> Result<(), String> {
    ensure(session, root, list(caps, "plugins"))?;
    let selected = list(caps, "skills");
    if selected.is_empty() {
        return Ok(());
    }
    let available = crate::session_queries::catalog(session, root)?;
    for selection in selected {
        if !list(&available, "skills")
            .iter()
            .any(|s| s["name"] == selection["name"] && s["path"] == selection["path"])
        {
            return Err(format!(
                "Skill 当前不可用：{}",
                selection["name"].as_str().unwrap_or_default()
            ));
        }
    }
    if selected.iter().any(|s| {
        s["name"].as_str().is_some_and(|name| {
            name.to_ascii_lowercase()
                .split(':')
                .any(|v| v == "gitnexus" || v.starts_with("gitnexus-"))
        })
    }) {
        let config = cli(session, root, &["mcp", "get", "gitnexus"])?;
        let transport = &config["transport"];
        let error = "宿主 MCP 未启用或 stdio 配置无效。";
        if config["enabled"] != true
            || transport["type"] != "stdio"
            || !transport["command"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
        {
            return Err(error.into());
        }
        let mut server =
            json!({"command":transport["command"],"args":[],"cwd":root,"enabled":true});
        for (field, source) in [
            ("args", transport),
            ("env_vars", transport),
            ("enabled_tools", &config),
            ("disabled_tools", &config),
        ] {
            if !source[field].is_null() {
                if !source[field]
                    .as_array()
                    .is_some_and(|v| v.iter().all(Value::is_string))
                {
                    return Err(error.into());
                }
                server[field] = source[field].clone();
            }
        }
        if !transport["env"].is_null() {
            if !transport["env"]
                .as_object()
                .is_some_and(|v| v.values().all(Value::is_string))
            {
                return Err(error.into());
            }
            server["env"] = transport["env"].clone();
        }
        for field in ["startup_timeout_sec", "tool_timeout_sec"] {
            if !config[field].is_null() {
                if !config[field].as_f64().is_some_and(|n| n >= 0.0) {
                    return Err(error.into());
                }
                server[field] = config[field].clone();
            }
        }
        servers["gitnexus"] = server;
    }
    Ok(())
}
