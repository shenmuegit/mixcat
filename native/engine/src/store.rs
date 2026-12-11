use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde_json::Value;
use std::{
    fmt, fs,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Debug)]
pub enum StoreError {
    Busy,
    Stale,
    Invalid(String),
    Database(rusqlite::Error),
}
impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Busy => f.write_str("项目已由其他 Mixcat 工作台打开，请先关闭该工作台后重试。"),
            Self::Stale => f.write_str(
                "项目已被其他工作台修改，存储版本已变化。请关闭其他工作台后重启客户端。",
            ),
            Self::Invalid(error) => f.write_str(error),
            Self::Database(error) => write!(f, "{error}"),
        }
    }
}
impl std::error::Error for StoreError {}
impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

fn require_writable(root: &Path) -> Result<(), StoreError> {
    crate::paths::check_root(root).map_err(StoreError::Invalid)?;
    for directory in root.ancestors() {
        match fs::symlink_metadata(directory.join(".mixcat/state/project-deletion.lock")) {
            Ok(_) => {
                return Err(StoreError::Invalid(
                    "此目录或其上级目录已有确认的永久删除操作。".into(),
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(StoreError::Invalid(error.to_string())),
        }
    }
    Ok(())
}

pub struct ProjectStore {
    root: PathBuf,
    database: Connection,
    _ownership: Connection,
    observed_body: String,
    observed_schema: i64,
    current: Value,
}
impl ProjectStore {
    /// Claims the same SQLite ownership transaction as the legacy ProjectStore.
    pub fn open(root: &Path) -> Result<Self, StoreError> {
        require_writable(root)?;
        let file = root.join(".mixcat/state/workflow.sqlite");
        crate::files::database_paths(&file, true).map_err(StoreError::Invalid)?;
        let guard = root.join(".mixcat/state/writer.sqlite");
        crate::files::database_paths(&guard, false).map_err(StoreError::Invalid)?;
        let ownership = Connection::open_with_flags(
            &guard,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        ownership.busy_timeout(Duration::ZERO)?;
        crate::files::database_paths(&guard, true).map_err(StoreError::Invalid)?;
        if let Err(error) = ownership.execute_batch("BEGIN EXCLUSIVE") {
            if matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            ) {
                return Err(StoreError::Busy);
            }
            return Err(error.into());
        }
        require_writable(root)?;
        let database = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        database.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;",
        )?;
        crate::files::database_paths(&file, true).map_err(StoreError::Invalid)?;
        let (schema, body): (i64, String) = database.query_row(
            "SELECT schema_version,body FROM project_state WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let current = crate::state::decode(root, schema, &body).map_err(StoreError::Invalid)?;
        let mut store = Self {
            root: root.to_path_buf(),
            database,
            _ownership: ownership,
            observed_body: body,
            observed_schema: schema,
            current,
        };
        if schema < 4 {
            store.commit(store.current.clone())?;
        }
        Ok(store)
    }
    pub fn current(&self) -> &Value {
        &self.current
    }
    pub fn candidate(&self) -> Value {
        self.current().clone()
    }
    /// Publishes a candidate to the owner only after its conditional transaction commits.
    pub fn commit(&mut self, candidate: Value) -> Result<(), StoreError> {
        require_writable(&self.root)?;
        let current = crate::state::decode(&self.root, 4, &candidate.to_string())
            .map_err(StoreError::Invalid)?;
        let body = current.to_string();
        if body == self.observed_body && self.observed_schema == 4 {
            return Ok(());
        }
        crate::files::database_paths(&self.root.join(".mixcat/state/workflow.sqlite"), true)
            .map_err(StoreError::Invalid)?;
        let transaction = self
            .database
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changes = transaction.execute(
            "UPDATE project_state SET schema_version=4,body=? WHERE id=1 AND body=?",
            [&body, &self.observed_body],
        )?;
        if changes != 1 {
            return Err(StoreError::Stale);
        }
        require_writable(&self.root)?;
        transaction.commit()?;
        self.observed_body = body;
        self.observed_schema = 4;
        self.current = current;
        Ok(())
    }
}
