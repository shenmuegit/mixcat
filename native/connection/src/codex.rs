use std::{
    env, fs,
    path::{Path, PathBuf},
};

/// The desktop that records login startup and the engine that runs a task
/// must resolve the same executable from the launching user's environment.
pub fn codex_executable() -> Option<PathBuf> {
    let value = env::var_os("MIXCAT_CODEX").unwrap_or_else(|| "codex".into());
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
    let extensions = if cfg!(windows) && name.extension().is_none() {
        vec!["", ".exe", ".com"]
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
