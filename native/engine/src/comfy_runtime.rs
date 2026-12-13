use rusqlite::Connection;
pub mod installer;
pub mod preparation;
pub mod process;
mod selection;
pub mod updates;
pub use preparation::{
    prepare_runtime, runtime_environment, validate_manifest, PreparationIo, PreparedRuntime,
};
pub use process::{recover_dead_runtime_lock, ComfyRuntime, RuntimeOptions};
#[cfg(test)]
use process::{RuntimeLauncher, SystemRuntimeLauncher};
pub struct SelectedRuntime {
    pub runtime: std::sync::Arc<ComfyRuntime>,
    pub selection: serde_json::Value,
    pub combination: serde_json::Value,
    pub instance: serde_json::Value,
}
pub fn start_selected_runtime(
    store: std::sync::Arc<std::sync::Mutex<crate::comfy_store::ComfyStore>>,
    assets: &Path,
    options: RuntimeOptions,
    selection_override: Option<&serde_json::Value>,
) -> Result<SelectedRuntime, String> {
    selection::start(store, assets, options, selection_override)
}
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

pub struct LifecycleLease {
    _db: Connection,
}
impl LifecycleLease {
    pub fn acquire(root: &Path) -> Result<Self, String> {
        let root = ensure_root(root)?;
        let directory = directory(&root, Path::new(".mixcat/comfy"))?;
        let path = inside(&root, &directory.join("lifecycle.sqlite"))?;
        crate::files::database_paths(&path, false)?;
        let db = Connection::open(path).map_err(|error| error.to_string())?;
        db.busy_timeout(Duration::ZERO)
            .map_err(|error| error.to_string())?;
        db.execute_batch("BEGIN IMMEDIATE")
            .map_err(|_| "Comfy 项目正由另一个宿主准备、运行或维护。")?;
        Ok(Self { _db: db })
    }
}
use crate::comfy_paths::{inside_absolute as inside, project_root as ensure_root};
fn directory(root: &Path, relative: &Path) -> Result<PathBuf, String> {
    let path = inside(root, &root.join(relative))?;
    fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    inside(root, &path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, path::PathBuf};
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "comfy-runtime-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        path
    }
    #[test]
    fn runtime_lifecycle_lease_excludes_typescript_and_other_rust_owners_until_dropped() {
        let root = fixture();
        let lease = LifecycleLease::acquire(&root).unwrap();
        assert!(LifecycleLease::acquire(&root).is_err());
        let result = crate::test_oracle::run(
            "native/engine/tests/comfy-runtime-oracle.ts",
            "lease",
            &root,
        );
        assert_eq!(
            result,
            json!({"error":"Comfy 项目正由另一个宿主准备、运行或维护。"})
        );
        drop(lease);
        assert_eq!(
            crate::test_oracle::run(
                "native/engine/tests/comfy-runtime-oracle.ts",
                "lease",
                &root
            ),
            json!({"ok":true})
        );
        drop(LifecycleLease::acquire(&root).unwrap());
    }
}
