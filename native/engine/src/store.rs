pub use crate::state::{PROJECT_SCHEMA_VERSION, PROJECT_STATE_FILE};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::{
    fmt, fs,
    io::{Read, Write},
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

struct ArtifactTemporary(PathBuf);
impl Drop for ArtifactTemporary {
    fn drop(&mut self) {
        if crate::paths::check_path(&self.0).is_ok() {
            let _ = fs::remove_file(&self.0);
        }
    }
}

fn same_artifact(path: &Path, body: &[u8]) -> Result<bool, StoreError> {
    let Some(mut file) = crate::files::checked_file(path, false).map_err(StoreError::Invalid)?
    else {
        return Ok(false);
    };
    let mut previous = Vec::new();
    file.read_to_end(&mut previous)
        .map_err(|error| StoreError::Invalid(error.to_string()))?;
    if previous != body {
        return Err(StoreError::Invalid("已交付的成果不能被覆盖。".into()));
    }
    Ok(true)
}

/// Match JSON.stringify for persisted JSON values, including JavaScript's number
/// format and integer property enumeration. Other string keys keep insertion order.
pub fn javascript_json(value: &Value, pretty: bool) -> String {
    fn index(key: &str) -> Option<u32> {
        key.parse::<u32>()
            .ok()
            .filter(|index| *index != u32::MAX && index.to_string() == key)
    }
    fn render(value: &Value, depth: usize, pretty: bool, body: &mut String) {
        let indent = |body: &mut String, depth| {
            if pretty {
                body.push('\n');
                body.push_str(&"  ".repeat(depth));
            }
        };
        match value {
            Value::Number(number) => {
                let mut buffer = ryu_js::Buffer::new();
                body.push_str(
                    buffer.format_finite(number.as_f64().expect("JSON numbers are finite")),
                );
            }
            Value::Array(items) => {
                body.push('[');
                for (position, item) in items.iter().enumerate() {
                    if position > 0 {
                        body.push(',');
                    }
                    indent(body, depth + 1);
                    render(item, depth + 1, pretty, body);
                }
                if !items.is_empty() {
                    indent(body, depth);
                }
                body.push(']');
            }
            Value::Object(fields) => {
                let mut fields = fields.iter().collect::<Vec<_>>();
                fields.sort_by_key(|(key, _)| {
                    index(key).map(|index| (false, index)).unwrap_or((true, 0))
                });
                body.push('{');
                for (position, (key, value)) in fields.iter().enumerate() {
                    if position > 0 {
                        body.push(',');
                    }
                    indent(body, depth + 1);
                    body.push_str(
                        &serde_json::to_string(key).expect("JSON string keys are serializable"),
                    );
                    body.push(':');
                    if pretty {
                        body.push(' ');
                    }
                    render(value, depth + 1, pretty, body);
                }
                if !fields.is_empty() {
                    indent(body, depth);
                }
                body.push('}');
            }
            _ => body.push_str(&serde_json::to_string(value).expect("JSON scalar is serializable")),
        }
    }
    let mut body = String::new();
    render(value, 0, pretty, &mut body);
    body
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
        Self::claim(root, None).map(|(store, _)| store)
    }

    /// A project is initialized only if the writer found no existing state.
    /// The caller supplies the definition lazily so reopening cannot alter files.
    pub fn register(
        root: &Path,
        create: impl FnOnce() -> Result<Value, String>,
    ) -> Result<(Self, bool), StoreError> {
        Self::claim(root, Some(Box::new(create)))
    }

    fn claim(
        root: &Path,
        create: Option<Box<dyn FnOnce() -> Result<Value, String> + '_>>,
    ) -> Result<(Self, bool), StoreError> {
        require_writable(root)?;
        let file = root.join(PROJECT_STATE_FILE);
        if create.is_some() {
            let parent = root.join(".mixcat/state");
            crate::paths::check_path(&parent).map_err(StoreError::Invalid)?;
            fs::create_dir_all(&parent).map_err(|e| StoreError::Invalid(e.to_string()))?;
        }
        crate::files::database_paths(&file, create.is_none()).map_err(StoreError::Invalid)?;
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
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
        if create.is_some() {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        let mut database = Connection::open_with_flags(&file, flags)?;
        crate::files::database_paths(&file, true).map_err(StoreError::Invalid)?;
        database.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;",
        )?;
        crate::files::database_paths(&file, true).map_err(StoreError::Invalid)?;
        if create.is_some() {
            database.execute_batch("CREATE TABLE IF NOT EXISTS project_state (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL, body TEXT NOT NULL)")?;
        }
        let existing: Option<(i64, String)> = database
            .query_row(
                "SELECT schema_version,body FROM project_state WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let created = existing.is_none();
        let (schema, body) = if let Some(record) = existing {
            record
        } else {
            let initialize = create.ok_or_else(|| {
                StoreError::Invalid(
                    "项目状态缺失，无法恢复。请核对数据目录，或从列表移除后明确创建新项目。".into(),
                )
            })?;
            let body = initialize().map_err(StoreError::Invalid)?.to_string();
            crate::state::decode(root, PROJECT_SCHEMA_VERSION, &body)
                .map_err(StoreError::Invalid)?;
            let transaction = database.transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute(
                "INSERT INTO project_state(id,schema_version,body) VALUES(1,?,?)",
                rusqlite::params![PROJECT_SCHEMA_VERSION, &body],
            )?;
            require_writable(root)?;
            crate::files::database_paths(&file, true).map_err(StoreError::Invalid)?;
            transaction.commit()?;
            (PROJECT_SCHEMA_VERSION, body)
        };
        let current = if created {
            crate::state::decode_project(root, schema, &body, false)
        } else {
            crate::state::decode(root, schema, &body)
        }
        .map_err(StoreError::Invalid)?;
        let store = Self {
            root: root.to_path_buf(),
            database,
            _ownership: ownership,
            observed_body: body,
            observed_schema: schema,
            current,
        };
        Ok((store, created))
    }
    pub fn current(&self) -> &Value {
        &self.current
    }
    pub fn candidate(&self) -> Value {
        self.current().clone()
    }
    /// Save the immutable completion artifact using the legacy project-local filename.
    pub fn artifact(&self, task_id: &str, value: &Value) -> Result<(), StoreError> {
        if task_id.is_empty()
            || !task_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err(StoreError::Invalid("无效成果标识。".into()));
        }
        require_writable(&self.root)?;
        let directory = self.root.join(".mixcat/artifacts");
        crate::paths::check_path(&directory).map_err(StoreError::Invalid)?;
        fs::create_dir_all(&directory).map_err(|error| StoreError::Invalid(error.to_string()))?;
        crate::paths::check_path(&directory).map_err(StoreError::Invalid)?;
        let destination = directory.join(format!("{task_id}.json"));
        let body = javascript_json(value, true).into_bytes();
        if same_artifact(&destination, &body)? {
            return Ok(());
        }
        let temporary = loop {
            let mut random = [0u8; 16];
            getrandom::fill(&mut random).map_err(|error| StoreError::Invalid(error.to_string()))?;
            let name = random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let path = directory.join(format!("{task_id}.{name}.tmp"));
            crate::paths::check_path(&path).map_err(StoreError::Invalid)?;
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&path) {
                Ok(mut file) => {
                    let temporary = ArtifactTemporary(path);
                    file.write_all(&body)
                        .and_then(|_| file.sync_all())
                        .map_err(|error| StoreError::Invalid(error.to_string()))?;
                    break temporary;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(StoreError::Invalid(error.to_string())),
            }
        };
        require_writable(&self.root)?;
        crate::paths::check_path(&directory).map_err(StoreError::Invalid)?;
        crate::files::checked_file(&temporary.0, true).map_err(StoreError::Invalid)?;
        // Publishing a link to our fully flushed temporary file is atomic and never
        // replaces an existing destination. Remove our temporary name immediately;
        // accepted artifacts are checked as ordinary files with a single link.
        match fs::hard_link(&temporary.0, &destination) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return same_artifact(&destination, &body).and_then(|exists| {
                    if exists {
                        Ok(())
                    } else {
                        Err(StoreError::Invalid("成果文件并发写入冲突，请重试。".into()))
                    }
                });
            }
            Err(error) => return Err(StoreError::Invalid(error.to_string())),
        }
        fs::remove_file(&temporary.0).map_err(|error| StoreError::Invalid(error.to_string()))?;
        crate::files::checked_file(&destination, true).map_err(StoreError::Invalid)?;
        #[cfg(unix)]
        fs::File::open(&directory)
            .and_then(|file| file.sync_all())
            .map_err(|error| StoreError::Invalid(error.to_string()))?;
        Ok(())
    }
    /// Publishes a candidate to the owner only after its conditional transaction commits.
    pub fn commit(&mut self, candidate: Value) -> Result<(), StoreError> {
        require_writable(&self.root)?;
        let current = crate::state::decode_project(
            &self.root,
            PROJECT_SCHEMA_VERSION,
            &candidate.to_string(),
            false,
        )
        .map_err(StoreError::Invalid)?;
        let body = current.to_string();
        if body == self.observed_body && self.observed_schema == PROJECT_SCHEMA_VERSION {
            return Ok(());
        }
        crate::files::database_paths(&self.root.join(PROJECT_STATE_FILE), true)
            .map_err(StoreError::Invalid)?;
        let transaction = self
            .database
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changes = transaction.execute(
            "UPDATE project_state SET schema_version=?,body=? WHERE id=1 AND schema_version=? AND body=?",
            rusqlite::params![
                PROJECT_SCHEMA_VERSION,
                &body,
                self.observed_schema,
                &self.observed_body
            ],
        )?;
        if changes != 1 {
            return Err(StoreError::Stale);
        }
        require_writable(&self.root)?;
        transaction.commit()?;
        self.observed_body = body;
        self.observed_schema = PROJECT_SCHEMA_VERSION;
        self.current = current;
        Ok(())
    }
}
