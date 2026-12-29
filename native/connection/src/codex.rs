use std::{
    env, fs,
    path::{Path, PathBuf},
};

/// The desktop that records login startup and the engine that runs a task
/// must resolve the same executable from the launching user's environment.
pub fn codex_executable() -> Option<PathBuf> {
    resolve_executable("MIXCAT_CODEX", "codex", None, false)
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

/// Resolve the Antigravity CLI (`agy`) executable used for `agy acp`.
pub fn antigravity_executable(configured: Option<&Path>) -> Option<PathBuf> {
    resolve_executable("MIXCAT_AGY", "agy", configured, true)
}

fn resolve_executable(
    env_var: &str,
    default_name: &str,
    configured: Option<&Path>,
    allow_windows_scripts: bool,
) -> Option<PathBuf> {
    if let Some(path) = configured {
        if path.is_absolute() && path.is_file() {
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
