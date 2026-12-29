use std::{
    env, fs,
    path::{Path, PathBuf},
};

/// The desktop that records login startup and the engine that runs a task
/// must resolve the same executable from the launching user's environment.
pub fn codex_executable() -> Option<PathBuf> {
    codex_executable_with(None)
}

/// Resolve the Codex CLI executable with an optional explicit path override.
pub fn codex_executable_with(configured: Option<&Path>) -> Option<PathBuf> {
    resolve_executable("MIXCAT_CODEX", "codex", configured, false)
}

/// Resolve an agent CLI executable from an explicit configured override,
/// an environment variable, or the system PATH.
pub fn agent_executable(
    env_var: &str,
    default_name: &str,
    configured: Option<&Path>,
) -> Option<PathBuf> {
    resolve_executable(env_var, default_name, configured, true)
}

fn is_windows_script(path: &Path) -> bool {
    cfg!(windows)
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

fn resolve_executable(
    env_var: &str,
    default_name: &str,
    configured: Option<&Path>,
    allow_windows_scripts: bool,
) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.is_absolute()
            && path.is_file()
            && (allow_windows_scripts || !is_windows_script(path))
        {
            return fs::canonicalize(path).ok();
        }
        return None;
    }
    let value = env::var_os(env_var).unwrap_or_else(|| default_name.into());
    let name = Path::new(&value);
    if name.is_absolute() {
        return name
            .is_file()
            .then(|| fs::canonicalize(name).ok())
            .flatten();
    }
    if name.components().count() != 1 {
        return None;
    }
    let extensions: Vec<&str> = if cfg!(windows) && name.extension().is_none() {
        if allow_windows_scripts {
            vec!["", ".exe", ".com", ".cmd", ".bat"]
        } else {
            vec!["", ".exe", ".com"]
        }
    } else {
        vec![""]
    };
    for directory in env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|directory| directory.is_absolute())
    {
        for extension in &extensions {
            let mut basename = value.to_owned();
            basename.push(extension);
            let candidate = directory.join(basename);
            if candidate.is_file() {
                return fs::canonicalize(candidate).ok();
            }
        }
    }
    None
}
