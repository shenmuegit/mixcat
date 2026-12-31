use mixcat_engine::store::javascript_json;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

type StoreResult<T> = Result<T, String>;
pub mod diagnostics;
pub mod validation;
fn sql<T>(result: rusqlite::Result<T>) -> StoreResult<T> {
    result.map_err(|error| error.to_string())
}
pub(crate) fn hash(body: &str) -> String {
    format!("{:x}", Sha256::digest(body.as_bytes()))
}
fn object(value: &Value) -> StoreResult<()> {
    value
        .as_object()
        .map(|_| ())
        .ok_or_else(|| "Comfy 数据结构不正确。".into())
}
fn text(value: &Value) -> StoreResult<&str> {
    value
        .as_str()
        .filter(|value| {
            !crate::session_model::js_trim(value).is_empty()
                && value.encode_utf16().count() <= 1000
                && !value.contains('\0')
        })
        .ok_or_else(|| "Comfy 标识或指纹格式不正确。".into())
}
fn identifier(value: &str) -> StoreResult<()> {
    text(&json!(value)).map(|_| ())
}
fn version_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
struct Operation {
    receipt: Value,
    kind: Option<String>,
    input_hash: Option<String>,
}

pub struct ComfyStore {
    pub root: PathBuf,
    pub project_id: String,
    db: Option<Connection>,
}

impl ComfyStore {
    pub fn open(root: impl AsRef<Path>, project_id: &str) -> StoreResult<Self> {
        identifier(project_id)?;
        let root = crate::comfy_paths::project_root(root.as_ref())?;
        let directory = root.join(".mixcat/comfy");
        crate::paths::check_path(&directory)?;
        fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        let path = directory.join("state.sqlite");
        crate::files::database_paths(&path, false)?;
        let db = sql(Connection::open(path))?;
        sql(db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;",
        ))?;
        let store = Self {
            root,
            project_id: project_id.into(),
            db: Some(db),
        };
        store.transaction(|| {
            let db = store.connection()?;
            sql(db.execute_batch("CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY CHECK(id=1), project_id TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS operations (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL, kind TEXT, input_hash TEXT);
                CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS provider_jobs (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL, sequence INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(run_id,node_id,sequence));
                CREATE TABLE IF NOT EXISTS run_artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, body TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS runtime_records (id TEXT PRIMARY KEY, body TEXT NOT NULL);"))?;
            for (table, column, definition) in [("operations", "intent", "TEXT"), ("metadata", "runtime_port", "INTEGER"), ("metadata", "graph_initialized", "INTEGER NOT NULL DEFAULT 0")] {
                let mut statement = sql(db.prepare(&format!("PRAGMA table_info({table})")))?;
                let columns = sql(statement.query_map([], |row| row.get::<_, String>(1)))?;
                let columns = sql(columns.collect::<rusqlite::Result<Vec<_>>>())?;
                if !columns.iter().any(|name| name == column) {
                    sql(db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition}")))?;
                }
            }
            sql(db.execute("INSERT INTO metadata(id,project_id) VALUES (1,?) ON CONFLICT(id) DO NOTHING", [project_id]))?;
            let owner: String = sql(db.query_row("SELECT project_id FROM metadata WHERE id=1", [], |row| row.get(0)))?;
            if owner != project_id { return Err("Comfy 存储属于其他项目。".into()); }
            Ok(())
        })?;
        Ok(store)
    }
    fn connection(&self) -> StoreResult<&Connection> {
        self.db.as_ref().ok_or_else(|| "Comfy 存储已关闭。".into())
    }
    fn transaction<T>(&self, action: impl FnOnce() -> StoreResult<T>) -> StoreResult<T> {
        let db = self.connection()?;
        sql(db.execute_batch("BEGIN IMMEDIATE"))?;
        match action().and_then(|result| sql(db.execute_batch("COMMIT")).map(|_| result)) {
            Ok(result) => Ok(result),
            Err(error) => {
                let _ = db.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }
    fn inside(&self, path: &Path) -> StoreResult<PathBuf> {
        crate::comfy_paths::inside_absolute(&self.root, path)
    }
    fn directory(&self, relative: &str) -> StoreResult<PathBuf> {
        let path = self.inside(&self.root.join(relative))?;
        fs::create_dir_all(&path).map_err(|error| error.to_string())?;
        self.inside(&path)
    }
    fn observation(&self, value: &Value) -> StoreResult<Value> {
        object(value)?;
        for key in ["projectId", "instanceId", "workflowId", "tabId", "revision"] {
            text(&value[key])?;
        }
        if value["projectId"] != self.project_id {
            return Err("Comfy 数据属于其他项目。".into());
        }
        Ok(
            json!({"projectId":value["projectId"],"instanceId":value["instanceId"],"workflowId":value["workflowId"],"tabId":value["tabId"],"revision":value["revision"]}),
        )
    }
    fn graph(&self, value: &Value) -> StoreResult<Value> {
        object(value)?;
        object(&value["workflow"])?;
        for key in ["subgraphPath", "selectedNodeIds"] {
            for item in value[key].as_array().ok_or("Comfy 图上下文格式不正确。")? {
                text(item)?;
            }
        }
        Ok(
            json!({"observation":self.observation(&value["observation"])? ,"workflow":value["workflow"],"subgraphPath":value["subgraphPath"],"selectedNodeIds":value["selectedNodeIds"]}),
        )
    }
    fn operation(&self, request_id: &str) -> StoreResult<Operation> {
        identifier(request_id)?;
        let row: Option<(String, String, Option<String>, Option<String>)> = sql(self
            .connection()?
            .query_row(
                "SELECT fingerprint,body,kind,input_hash FROM operations WHERE request_id=?",
                [request_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional())?;
        let (fingerprint, body, kind, input_hash) = row.ok_or("Comfy 请求尚未预留。")?;
        let stored: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
        object(&stored)?;
        let status = stored["status"].as_str().unwrap_or_default();
        if stored["requestId"] != request_id
            || stored["fingerprint"] != fingerprint
            || !["pending", "committed", "recovered"].contains(&status)
            || status == "pending" && stored.get("result").is_some()
            || !(kind.is_none() && input_hash.is_none()
                || matches!(kind.as_deref(), Some("edit" | "run"))
                    && input_hash.as_deref().is_some_and(version_id))
        {
            return Err("Comfy 回执数据格式不正确。".into());
        }
        identifier(&fingerprint)?;
        let mut receipt = json!({"requestId":request_id,"fingerprint":fingerprint,"status":status});
        if status == "recovered" {
            if kind.as_deref() != Some("edit") || stored.get("result").is_some() {
                return Err("Comfy 恢复回执格式不正确。".into());
            }
            receipt["recoveredBy"] = json!(text(&stored["recoveredBy"])?);
        }
        if status == "committed" {
            if kind.as_deref() == Some("run") {
                let result = self.run(&stored["result"])?;
                if result["requestId"] != request_id {
                    return Err("Comfy 回执数据格式不正确。".into());
                }
                receipt["result"] = result;
                return Ok(Operation {
                    receipt,
                    kind,
                    input_hash,
                });
            }
            if kind.as_deref() != Some("edit") {
                return Err("Comfy 回执数据格式不正确。".into());
            }
            let result = &stored["result"];
            object(result)?;
            if !result["beforeVersionId"].as_str().is_some_and(version_id)
                || !result["afterVersionId"].as_str().is_some_and(version_id)
            {
                return Err("Comfy 编辑回执数据格式不正确。".into());
            }
            let mut result = json!({"requestId":result["requestId"],"beforeVersionId":result["beforeVersionId"],"afterVersionId":result["afterVersionId"],"observation":self.observation(&result["observation"])?});
            if let Some(recovery) = stored["result"].get("recoveryRequestId") {
                result["recoveryRequestId"] = json!(text(recovery)?);
            }
            if result["requestId"] != request_id || !input_hash.as_deref().is_some_and(version_id) {
                return Err("Comfy 回执数据格式不正确。".into());
            }
            receipt["result"] = result;
        }
        Ok(Operation {
            receipt,
            kind,
            input_hash,
        })
    }
    fn bind_operation(&self, request_id: &str, kind: &str, input_hash: &str) -> StoreResult<()> {
        self.operation(request_id)?;
        sql(self.connection()?.execute("UPDATE operations SET kind=?,input_hash=? WHERE request_id=? AND kind IS NULL AND input_hash IS NULL", params![kind,input_hash,request_id]))?;
        let operation = self.operation(request_id)?;
        if operation.kind.as_deref() != Some(kind)
            || operation.input_hash.as_deref() != Some(input_hash)
        {
            return Err("Comfy 请求标识冲突。".into());
        }
        Ok(())
    }
    pub fn begin_operation(&self, request_id: &str, fingerprint: &str) -> StoreResult<Value> {
        identifier(request_id)?;
        identifier(fingerprint)?;
        let receipt = json!({"requestId":request_id,"fingerprint":fingerprint,"status":"pending"});
        sql(self.connection()?.execute("INSERT INTO operations(request_id,fingerprint,body) VALUES (?,?,?) ON CONFLICT(request_id) DO NOTHING", params![request_id,fingerprint,javascript_json(&receipt,false)]))?;
        let operation = self.operation(request_id)?;
        if operation.receipt["fingerprint"] != fingerprint {
            return Err("Comfy 请求标识冲突。".into());
        }
        Ok(operation.receipt)
    }
    fn save_version(&self, workflow: &Value) -> StoreResult<String> {
        let body = javascript_json(workflow, false);
        let id = hash(&body);
        let destination = self
            .directory(".mixcat/comfy/workflows")?
            .join(format!("{id}.json"));
        let destination = self.inside(&destination)?;
        if destination.exists() {
            if hash(&fs::read_to_string(&destination).map_err(|error| error.to_string())?) != id {
                return Err("Comfy 工作流快照哈希不匹配。".into());
            }
            return Ok(id);
        }
        let temporary = self
            .directory(".mixcat/comfy/tmp")?
            .join(format!("{}.json", crate::registration::id()?));
        let temporary = self.inside(&temporary)?;
        let result = (|| {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(&temporary)
                .map_err(|error| error.to_string())?;
            file.write_all(body.as_bytes())
                .and_then(|_| file.sync_all())
                .map_err(|error| error.to_string())?;
            drop(file);
            if hash(&fs::read_to_string(&temporary).map_err(|error| error.to_string())?) != id {
                return Err("Comfy 工作流快照哈希不匹配。".into());
            }
            fs::rename(&temporary, &destination).map_err(|error| error.to_string())?;
            Ok(id)
        })();
        let _ = fs::remove_file(&temporary);
        result
    }
    #[cfg(test)]
    pub fn commit_edit(
        &self,
        request_id: &str,
        before: &Value,
        after: &Value,
    ) -> StoreResult<Value> {
        let before = self.graph(before)?;
        let after = self.graph(after)?;
        if ["projectId", "instanceId", "workflowId", "tabId"]
            .iter()
            .any(|key| before["observation"][key] != after["observation"][key])
        {
            return Err("Comfy 编辑前后的画布身份冲突。".into());
        }
        let input_hash = hash(&javascript_json(
            &json!({"before":before,"after":after}),
            false,
        ));
        self.bind_operation(request_id, "edit", &input_hash)?;
        self.transaction(|| {
            let operation = self.operation(request_id)?;
            if operation.receipt["status"] == "committed" { return Ok(operation.receipt["result"].clone()); }
            let before_id = self.save_version(&before["workflow"])?; let after_id = self.save_version(&after["workflow"])?;
            let receipt = json!({"requestId":request_id,"beforeVersionId":before_id,"afterVersionId":after_id,"observation":after["observation"]});
            for id in [&before_id,&after_id] { sql(self.connection()?.execute("INSERT INTO versions VALUES (?) ON CONFLICT(id) DO NOTHING", [id]))?; }
            let mut committed = operation.receipt; committed["status"] = json!("committed"); committed["result"] = receipt.clone();
            sql(self.connection()?.execute("UPDATE operations SET body=?,kind=?,input_hash=? WHERE request_id=?", params![javascript_json(&committed,false),"edit",input_hash,request_id]))?;
            Ok(receipt)
        })
    }
    pub fn read_version(&self, id: &str) -> StoreResult<Value> {
        if !version_id(id) {
            return Err("Comfy 工作流版本标识不正确。".into());
        }
        if !sql(self
            .connection()?
            .query_row("SELECT id FROM versions WHERE id=?", [id], |row| {
                row.get::<_, String>(0)
            })
            .optional())?
        .is_some()
        {
            return Err("Comfy 工作流版本不存在。".into());
        }
        let path = self.inside(
            &self
                .root
                .join(".mixcat/comfy/workflows")
                .join(format!("{id}.json")),
        )?;
        let body = fs::read_to_string(path).map_err(|error| error.to_string())?;
        if hash(&body) != id {
            return Err("Comfy 工作流快照哈希不匹配。".into());
        }
        let workflow: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
        object(&workflow)?;
        Ok(workflow)
    }
    pub fn list_versions(&self) -> StoreResult<Vec<String>> {
        let mut statement = sql(self
            .connection()?
            .prepare("SELECT id FROM versions ORDER BY rowid DESC LIMIT 100"))?;
        let rows = sql(statement.query_map([], |row| row.get(0)))?;
        sql(rows.collect())
    }
    pub fn close(&mut self) -> StoreResult<()> {
        if let Some(db) = self.db.take() {
            db.close().map_err(|(_, error)| error.to_string())?;
        }
        Ok(())
    }
    pub fn stage_edit(
        &self,
        request_id: &str,
        before: &Value,
        workflow: &Value,
        recovery_request_id: Option<&str>,
    ) -> StoreResult<Value> {
        let before = self.graph(before)?;
        object(workflow)?;
        let recovery_request_id = recovery_request_id.filter(|id| !id.is_empty());
        let mut input = json!({"before":before,"workflow":workflow});
        if let Some(id) = recovery_request_id {
            input["recoveryRequestId"] = json!(id);
        }
        self.bind_operation(request_id, "edit", &hash(&javascript_json(&input, false)))?;
        self.transaction(|| {
            let intent: Option<String> = sql(self.connection()?.query_row("SELECT intent FROM operations WHERE request_id=?",[request_id],|row| row.get(0)))?;
            if intent.is_some() || self.operation(request_id)?.receipt["status"] == "committed" { return Err("Comfy 编辑需要显式恢复，不能重复执行。".into()); }
            if let Some(id) = recovery_request_id {
                if id == request_id || self.operation(id)?.receipt["status"] != "pending" { return Err("Comfy 恢复目标不是待核对编辑。".into()); }
                let original = self.edit_intent(id)?;
                if original["observation"]["tabId"] != before["observation"]["tabId"] || original["observation"]["instanceId"] == before["observation"]["instanceId"] && original["observation"]["workflowId"] != before["observation"]["workflowId"] { return Err("Comfy 恢复目标画布身份不匹配。".into()); }
                if original["beforeVersionId"] != hash(&javascript_json(workflow,false)) { return Err("Comfy 恢复版本与待核对编辑不匹配。".into()); }
            }
            let id = self.save_version(&before["workflow"])?;
            let mut intent = json!({"requestId":request_id,"beforeVersionId":id,"observation":before["observation"],"state":"recovery_required"});
            if let Some(recovery) = recovery_request_id { intent["recoveryRequestId"] = json!(recovery); }
            sql(self.connection()?.execute("INSERT INTO versions VALUES (?) ON CONFLICT(id) DO NOTHING",[id]))?;
            sql(self.connection()?.execute("UPDATE operations SET intent=? WHERE request_id=?",params![javascript_json(&intent,false),request_id]))?;
            Ok(intent)
        })
    }
    fn edit_intent(&self, request_id: &str) -> StoreResult<Value> {
        identifier(request_id)?;
        let row: Option<Option<String>> = sql(self
            .connection()?
            .query_row(
                "SELECT intent FROM operations WHERE request_id=?",
                [request_id],
                |row| row.get(0),
            )
            .optional())?;
        let body = row
            .flatten()
            .filter(|body| !body.is_empty())
            .ok_or("Comfy 编辑尚未保存恢复点。")?;
        let intent: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
        object(&intent)?;
        if intent["requestId"] != request_id || intent["state"] != "recovery_required" {
            return Err("Comfy 恢复数据格式不正确。".into());
        }
        self.read_version(intent["beforeVersionId"].as_str().unwrap_or_default())?;
        let mut result = json!({"requestId":request_id,"beforeVersionId":intent["beforeVersionId"],"observation":self.observation(&intent["observation"])? ,"state":"recovery_required"});
        if let Some(recovery) = intent.get("recoveryRequestId") {
            result["recoveryRequestId"] = json!(text(recovery)?);
        }
        Ok(result)
    }
    pub fn finish_edit(&self, request_id: &str, after: &Value) -> StoreResult<Value> {
        let after = self.graph(after)?;
        self.transaction(|| {
            let operation = self.operation(request_id)?; let intent = self.edit_intent(request_id)?;
            if operation.receipt["status"] == "recovered" { return Err("Comfy 原编辑已显式恢复，不能重复执行。".into()); }
            if ["projectId", "instanceId", "workflowId", "tabId"].iter().any(|key| intent["observation"][key] != after["observation"][key]) { return Err("Comfy 编辑前后的画布身份冲突。".into()); }
            if operation.receipt["status"] == "committed" { return Ok(operation.receipt["result"].clone()); }
            let id = self.save_version(&after["workflow"])?;
            sql(self.connection()?.execute("INSERT INTO versions VALUES (?) ON CONFLICT(id) DO NOTHING",[&id]))?;
            let mut receipt = json!({"requestId":request_id,"beforeVersionId":intent["beforeVersionId"],"afterVersionId":id,"observation":after["observation"]});
            if let Some(recovery_id) = intent.get("recoveryRequestId").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                receipt["recoveryRequestId"] = json!(recovery_id);
                let original = self.operation(recovery_id)?; let recovery = self.edit_intent(recovery_id)?;
                if original.receipt["status"] != "pending" || recovery["beforeVersionId"] != id { return Err("Comfy 恢复读回未验证，编辑仍需核对。".into()); }
                let mut recovered = original.receipt; recovered["status"] = json!("recovered"); recovered["recoveredBy"] = json!(request_id);
                sql(self.connection()?.execute("UPDATE operations SET body=? WHERE request_id=?",params![javascript_json(&recovered,false),recovery_id]))?;
                let attempts = {
                    let mut statement = sql(self.connection()?.prepare("SELECT request_id FROM operations WHERE kind='edit' AND json_extract(body,'$.status')='pending' AND json_extract(intent,'$.recoveryRequestId')=? AND request_id<>?"))?;
                    let rows = sql(statement.query_map(params![recovery_id,request_id],|row| row.get::<_,String>(0)))?;
                    sql(rows.collect::<rusqlite::Result<Vec<_>>>())?
                };
                for attempt in attempts {
                    let mut recovered = self.operation(&attempt)?.receipt; recovered["status"] = json!("recovered"); recovered["recoveredBy"] = json!(request_id);
                    sql(self.connection()?.execute("UPDATE operations SET body=? WHERE request_id=?",params![javascript_json(&recovered,false),attempt]))?;
                }
            }
            let mut committed = operation.receipt; committed["status"] = json!("committed"); committed["result"] = receipt.clone();
            sql(self.connection()?.execute("UPDATE operations SET body=? WHERE request_id=?",params![javascript_json(&committed,false),request_id]))?;
            Ok(receipt)
        })
    }
    pub fn recoverable_edits(&self) -> StoreResult<Vec<Value>> {
        let mut statement = sql(self.connection()?.prepare("SELECT request_id FROM operations WHERE kind='edit' AND intent IS NOT NULL AND json_extract(body,'$.status')='pending'"))?;
        let rows = sql(statement.query_map([], |row| row.get::<_, String>(0)))?;
        let ids = sql(rows.collect::<rusqlite::Result<Vec<_>>>())?;
        ids.iter().map(|id| self.edit_intent(id)).collect()
    }
    pub fn runtime_record(&self, id: &str) -> StoreResult<Option<Value>> {
        identifier(id)?;
        let body: Option<String> = sql(self
            .connection()?
            .query_row("SELECT body FROM runtime_records WHERE id=?", [id], |row| {
                row.get(0)
            })
            .optional())?;
        body.map(|body| serde_json::from_str(&body).map_err(|error| error.to_string()))
            .transpose()
    }
    pub fn save_runtime_records(&self, records: &Value) -> StoreResult<()> {
        let records = records.as_object().ok_or("Comfy 数据结构不正确。")?;
        self.transaction(|| {
            for (id,value) in records { identifier(id)?; sql(self.connection()?.execute("INSERT INTO runtime_records VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",params![id,javascript_json(value,false)]))?; }
            Ok(())
        })
    }
    pub fn runtime_state_hash(&self) -> StoreResult<String> {
        let mut tables = Vec::new();
        for table in ["operations", "runs", "provider_jobs", "run_artifacts"] {
            let mut statement = sql(self
                .connection()?
                .prepare(&format!("SELECT * FROM {table} ORDER BY rowid")))?;
            let names = statement
                .column_names()
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>();
            let rows = sql(statement.query_map([], |row| {
                let mut result = serde_json::Map::new();
                for (index, name) in names.iter().enumerate() {
                    let value = match row.get_ref(index)? {
                        rusqlite::types::ValueRef::Null => Value::Null,
                        rusqlite::types::ValueRef::Integer(value) => json!(value),
                        rusqlite::types::ValueRef::Real(value) => json!(value),
                        rusqlite::types::ValueRef::Text(value) => {
                            json!(String::from_utf8_lossy(value))
                        }
                        rusqlite::types::ValueRef::Blob(value) => json!(value),
                    };
                    result.insert(name.clone(), value);
                }
                Ok(Value::Object(result))
            }))?;
            tables.push(Value::Array(sql(rows.collect())?));
        }
        Ok(hash(&javascript_json(&Value::Array(tables), false)))
    }
    pub fn get_runtime_port(&self) -> StoreResult<Option<u16>> {
        let value: Option<rusqlite::types::Value> = sql(self.connection()?.query_row(
            "SELECT runtime_port FROM metadata WHERE id=1",
            [],
            |row| row.get(0),
        ))?;
        match value {
            None | Some(rusqlite::types::Value::Null) => Ok(None),
            Some(rusqlite::types::Value::Integer(value)) if (1024..=65535).contains(&value) => {
                Ok(Some(value as u16))
            }
            _ => Err("Comfy 持久端口格式不正确。".into()),
        }
    }
    #[cfg(test)]
    pub fn set_runtime_port(&self, port: i64) -> StoreResult<u16> {
        if !(1024..=65535).contains(&port) {
            return Err("Comfy 持久端口格式不正确。".into());
        }
        sql(self.connection()?.execute(
            "UPDATE metadata SET runtime_port=? WHERE id=1 AND runtime_port IS NULL",
            [port],
        ))?;
        self.get_runtime_port()?
            .ok_or_else(|| "Comfy 持久端口格式不正确。".into())
    }
    pub fn graph_initialized(&self) -> StoreResult<bool> {
        let value: i64 = sql(self.connection()?.query_row(
            "SELECT graph_initialized FROM metadata WHERE id=1",
            [],
            |row| row.get(0),
        ))?;
        Ok(value == 1)
    }
    pub fn mark_graph_initialized(&self) -> StoreResult<()> {
        sql(self
            .connection()?
            .execute("UPDATE metadata SET graph_initialized=1 WHERE id=1", []))?;
        Ok(())
    }
    #[cfg(test)]
    pub fn create_run(&self, input: &Value) -> StoreResult<Value> {
        object(input)?;
        let request_id = text(&input["requestId"])?;
        let observation = self.observation(&input["observation"])?;
        if let Some(id) = input.get("id") {
            text(id)?;
        }
        let mut canonical = json!({"requestId":request_id,"observation":observation});
        if let Some(id) = input.get("id") {
            canonical["id"] = id.clone();
        }
        let input_hash = hash(&javascript_json(&canonical, false));
        self.bind_operation(request_id, "run", &input_hash)?;
        self.transaction(|| {
            let operation = self.operation(request_id)?;
            if operation.receipt["status"] == "committed" { return Ok(operation.receipt["result"].clone()); }
            let id = input["id"].as_str().map(str::to_string).map(Ok).unwrap_or_else(crate::registration::id)?;
            let run = json!({"id":id,"requestId":request_id,"observation":observation,"status":"prepared","assets":[]});
            sql(self.connection()?.execute("INSERT INTO runs(id,body) VALUES (?,?)",params![id,javascript_json(&run,false)]))?;
            let mut committed = operation.receipt; committed["status"] = json!("committed"); committed["result"] = run.clone();
            sql(self.connection()?.execute("UPDATE operations SET body=?,kind=?,input_hash=? WHERE request_id=?",params![javascript_json(&committed,false),"run",input_hash,request_id]))?;
            Ok(run)
        })
    }
    fn asset(&self, value: &Value) -> StoreResult<Value> {
        object(value)?;
        text(&value["id"])?;
        let relative = text(&value["relativePath"])?;
        text(&value["mime"])?;
        let bytes = relative.as_bytes();
        if Path::new(relative).is_absolute()
            || relative.starts_with(['\\', '/'])
            || bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
        {
            return Err("Comfy 成果路径必须在项目内。".into());
        }
        self.inside(&self.root.join(relative))?;
        let size = value["bytes"].as_f64();
        if !value["sha256"].as_str().is_some_and(version_id)
            || !size.is_some_and(|size| {
                size >= 0.0 && size <= 9_007_199_254_740_991.0 && size.fract() == 0.0
            })
        {
            return Err("Comfy 成果格式不正确。".into());
        }
        Ok(
            json!({"id":value["id"],"relativePath":relative,"mime":value["mime"],"sha256":value["sha256"],"bytes":value["bytes"]}),
        )
    }
    fn run(&self, value: &Value) -> StoreResult<Value> {
        object(value)?;
        text(&value["id"])?;
        text(&value["requestId"])?;
        if !matches!(
            value["status"].as_str(),
            Some(
                "prepared"
                    | "submitting"
                    | "submission_unknown"
                    | "queued"
                    | "running"
                    | "downloading"
                    | "succeeded"
                    | "failed"
                    | "cancel_requested"
                    | "cancelled"
                    | "needs_reconciliation"
            )
        ) || !value["assets"].is_array()
        {
            return Err("Comfy 运行格式不正确。".into());
        }
        if let Some(prompt) = value.get("promptId") {
            text(prompt)?;
        }
        if let Some(error) = value.get("error") {
            object(error)?;
            text(&error["code"])?;
            text(&error["message"])?;
        }
        if let Some(warning) = value.get("validationWarning") {
            object(warning)?;
            if warning["code"] != "native_partial_validation" {
                return Err("Invalid native validation warning.".into());
            }
            text(&warning["message"])?;
        }
        if value
            .get("waiting")
            .is_some_and(|waiting| !waiting.is_boolean())
        {
            return Err("Invalid run waiting state.".into());
        }
        if value.get("nativeStop").is_some_and(|state| {
            state != "removed"
                || value["status"] != "cancelled"
                || value["promptId"].as_str().unwrap_or_default().is_empty()
        }) {
            return Err("Invalid native removal outcome.".into());
        }
        let assets = value["assets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|asset| self.asset(asset))
            .collect::<StoreResult<Vec<_>>>()?;
        let mut result = json!({"id":value["id"],"observation":self.observation(&value["observation"])? ,"requestId":value["requestId"],"status":value["status"],"assets":assets});
        if let Some(warning) = value.get("validationWarning") {
            result["validationWarning"] =
                json!({"code":warning["code"],"message":warning["message"]});
        }
        for key in ["nativeStop", "waiting", "promptId"] {
            if let Some(field) = value.get(key) {
                result[key] = field.clone();
            }
        }
        if let Some(error) = value.get("error") {
            result["error"] = json!({"code":error["code"],"message":error["message"]});
        }
        Ok(result)
    }
    pub fn get_run(&self, id: &str) -> StoreResult<Option<Value>> {
        identifier(id)?;
        let body: Option<String> = sql(self
            .connection()?
            .query_row("SELECT body FROM runs WHERE id=?", [id], |row| row.get(0))
            .optional())?;
        body.map(|body| {
            let value: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
            let run = self.run(&value)?;
            if run["id"] != id {
                return Err("Comfy 运行标识与存储记录不匹配。".into());
            }
            Ok(run)
        })
        .transpose()
    }
    pub fn update_run(&self, id: &str, patch: &Value) -> StoreResult<Value> {
        object(patch)?;
        if patch.as_object().unwrap().keys().any(|key| {
            ![
                "status",
                "promptId",
                "assets",
                "error",
                "waiting",
                "nativeStop",
            ]
            .contains(&key.as_str())
        }) {
            return Err("Comfy 运行更新字段不正确。".into());
        }
        self.transaction(|| {
            let existing = self.get_run(id)?.ok_or("Comfy 运行不存在。")?;
            let mut next = existing.clone();
            for (key, value) in patch.as_object().unwrap() {
                next[key] = value.clone();
            }
            if next.get("error").is_some_and(Value::is_null) {
                next.as_object_mut().unwrap().shift_remove("error");
            }
            if patch.get("error").is_none()
                && existing["error"]["code"] == "native_submission_unknown"
                && matches!(
                    next["status"].as_str(),
                    Some("queued" | "running" | "succeeded" | "failed" | "cancelled")
                )
            {
                next.as_object_mut().unwrap().shift_remove("error");
            }
            let run = self.run(&next)?;
            sql(self.connection()?.execute(
                "UPDATE runs SET body=? WHERE id=?",
                params![javascript_json(&run, false), id],
            ))?;
            Ok(run)
        })
    }
    pub fn list_runs(&self, cursor: Option<&str>, limit: usize) -> StoreResult<Value> {
        let cursor = match cursor {
            None => 9_007_199_254_740_991_i64,
            Some(cursor)
                if !cursor.is_empty()
                    && !cursor.starts_with('0')
                    && cursor.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                cursor
                    .parse::<i64>()
                    .ok()
                    .filter(|value| *value <= 9_007_199_254_740_991)
                    .ok_or("Comfy 运行分页游标不正确。")?
            }
            _ => return Err("Comfy 运行分页游标不正确。".into()),
        };
        if !(1..=100).contains(&limit) {
            return Err("Comfy 运行分页大小必须为 1 到 100。".into());
        }
        let mut statement = sql(self
            .connection()?
            .prepare("SELECT seq,body FROM runs WHERE seq < ? ORDER BY seq DESC LIMIT ?"))?;
        let rows = sql(
            statement.query_map(params![cursor, (limit + 1) as i64], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            }),
        )?;
        let rows = sql(rows.collect::<rusqlite::Result<Vec<_>>>())?;
        let runs = rows
            .iter()
            .take(limit)
            .map(|(_, body)| {
                self.run(&serde_json::from_str(body).map_err(|error| error.to_string())?)
            })
            .collect::<StoreResult<Vec<_>>>()?;
        let mut result = json!({"runs":runs});
        if rows.len() > limit {
            result["nextCursor"] = json!(rows[limit - 1].0.to_string());
        }
        Ok(result)
    }
    pub fn run_for_prompt(&self, prompt_id: &str) -> StoreResult<Option<Value>> {
        identifier(prompt_id)?;
        let body: Option<String> = sql(self
            .connection()?
            .query_row(
                "SELECT body FROM runs WHERE json_extract(body,'$.promptId')=?",
                [prompt_id],
                |row| row.get(0),
            )
            .optional())?;
        body.map(|body| self.run(&serde_json::from_str(&body).map_err(|error| error.to_string())?))
            .transpose()
    }
    pub fn active_runs(&self) -> StoreResult<Vec<Value>> {
        let mut statement = sql(self.connection()?.prepare("SELECT body FROM runs WHERE json_extract(body,'$.status') NOT IN ('succeeded','failed','cancelled')"))?;
        let rows = sql(statement.query_map([], |row| row.get::<_, String>(0)))?;
        let bodies = sql(rows.collect::<rusqlite::Result<Vec<_>>>())?;
        bodies
            .iter()
            .map(|body| self.run(&serde_json::from_str(body).map_err(|error| error.to_string())?))
            .collect()
    }
    pub fn register_artifact(&self, run_id: &str, artifact: &Value) -> StoreResult<()> {
        if self.get_run(run_id)?.is_none() {
            return Err("Artifact run missing.".into());
        }
        let artifact = self.asset(artifact)?;
        sql(self.connection()?.execute(
            "INSERT INTO run_artifacts VALUES (?,?,?) ON CONFLICT(id) DO NOTHING",
            params![
                artifact["id"].as_str().unwrap(),
                run_id,
                javascript_json(&artifact, false)
            ],
        ))?;
        Ok(())
    }
    pub fn artifact(&self, run_id: &str, id: &str) -> StoreResult<Option<Value>> {
        identifier(run_id)?;
        identifier(id)?;
        let body: Option<String> = sql(self
            .connection()?
            .query_row(
                "SELECT body FROM run_artifacts WHERE run_id=? AND id=?",
                params![run_id, id],
                |row| row.get(0),
            )
            .optional())?;
        body.map(|body| {
            self.asset(&serde_json::from_str(&body).map_err(|error| error.to_string())?)
        })
        .transpose()
    }
    // Feedback preserves the original localImage wire format. Check its
    // registration again at admission and dispatch, including after a restart.
    pub fn verify_feedback_image(root: &Path, project: &str, path: &Path) -> StoreResult<()> {
        let invalid = "Comfy 图片未登记在当前项目，或成果文件已经发生变化。";
        let relative = path
            .strip_prefix(root)
            .ok()
            .and_then(Path::to_str)
            .ok_or(invalid)?;
        let db_path = root.join(".mixcat/comfy/state.sqlite");
        crate::files::database_paths(&db_path, true)?;
        let db = Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| invalid)?;
        let body: String = db
            .query_row(
                "SELECT a.body FROM run_artifacts a JOIN runs r ON r.id=a.run_id
             JOIN metadata m ON m.id=1 AND m.project_id=?1
             WHERE json_extract(a.body,'$.relativePath')=?2 AND json_extract(a.body,'$.id')=a.id",
                params![project, relative],
                |row| row.get(0),
            )
            .map_err(|_| invalid)?;
        let asset: Value = serde_json::from_str(&body).map_err(|_| invalid)?;
        if !asset["mime"]
            .as_str()
            .is_some_and(|v| v.starts_with("image/"))
            || crate::comfy_artifacts::verified_path(root, &asset)? != path
        {
            return Err(invalid.into());
        }
        Ok(())
    }

    pub fn known_runtime_artifact(&self, id: &str) -> StoreResult<Option<Value>> {
        identifier(id)?;
        let body: Option<String> = sql(self
            .connection()?
            .query_row("SELECT body FROM run_artifacts WHERE id=?", [id], |row| {
                row.get(0)
            })
            .optional())?;
        body.map(|body| {
            let artifact =
                self.asset(&serde_json::from_str(&body).map_err(|error| error.to_string())?)?;
            if artifact["id"] != id {
                return Err("Comfy 成果身份冲突。".into());
            }
            Ok(artifact)
        })
        .transpose()
    }
    pub fn insert_provider_job(&self, job: &Value) -> StoreResult<()> {
        if self
            .get_run(job["runId"].as_str().unwrap_or_default())?
            .is_none()
        {
            return Err("Provider run not found.".into());
        }
        let input = &job["input"];
        sql(self.connection()?.execute(
            "INSERT INTO provider_jobs VALUES (?,?,?,?,?)",
            params![
                job["id"].as_str(),
                job["runId"].as_str(),
                input["nodeId"].as_str(),
                input["sequence"].as_f64(),
                javascript_json(job, false)
            ],
        ))?;
        Ok(())
    }
    pub fn save_provider_job(&self, job: &Value) -> StoreResult<()> {
        let prior = self.provider_job(job["id"].as_str().unwrap_or_default())?;
        if prior.as_ref().is_none_or(|prior| {
            prior["runId"] != job["runId"] || prior["fingerprint"] != job["fingerprint"]
        }) {
            return Err("Provider job identity conflict.".into());
        }
        sql(self.connection()?.execute(
            "UPDATE provider_jobs SET body=? WHERE id=?",
            params![javascript_json(job, false), job["id"].as_str()],
        ))?;
        Ok(())
    }
    pub fn provider_job(&self, id: &str) -> StoreResult<Option<Value>> {
        identifier(id)?;
        let body: Option<String> = sql(self
            .connection()?
            .query_row("SELECT body FROM provider_jobs WHERE id=?", [id], |row| {
                row.get(0)
            })
            .optional())?;
        body.map(|body| serde_json::from_str(&body).map_err(|error| error.to_string()))
            .transpose()
    }
    pub fn provider_jobs(&self, run_id: Option<&str>) -> StoreResult<Vec<Value>> {
        let run_id = run_id.filter(|id| !id.is_empty());
        if let Some(id) = run_id {
            identifier(id)?;
        }
        let mut statement = sql(self.connection()?.prepare(if run_id.is_some() {
            "SELECT body FROM provider_jobs WHERE run_id=?"
        } else {
            "SELECT body FROM provider_jobs"
        }))?;
        let mut rows = sql(statement.query(rusqlite::params_from_iter(run_id)))?;
        let mut result = Vec::new();
        while let Some(row) = sql(rows.next())? {
            let body: String = sql(row.get(0))?;
            result.push(serde_json::from_str(&body).map_err(|error| error.to_string())?);
        }
        Ok(result)
    }
}

impl ComfyStore {
    pub fn stage_run(
        &self,
        request_id: &str,
        observation: &Value,
        payload: &Value,
        actor: &Value,
    ) -> StoreResult<Value> {
        let observation = self.observation(observation)?;
        validation::validate_prompt(payload)?;
        if payload.get("prompt_id").is_some() {
            return Err("Comfy prompt_id 必须由持久受理分配。".into());
        }
        self.bind_operation(
            request_id,
            "run",
            &hash(&javascript_json(
                &json!({"observation":observation,"payload":payload,"actor":actor}),
                false,
            )),
        )?;
        self.transaction(|| {
            if self.submission(request_id)?.is_some() || self.operation(request_id)?.receipt["status"] == "committed" { return Err("Comfy 提交已受理，不能重复发送。".into()); }
            let run = json!({"id":crate::registration::id()?,"requestId":request_id,"observation":observation,"status":"submitting","promptId":crate::registration::id()?,"assets":[]});
            let workflow_id = self.save_version(&payload["extra_data"]["extra_pnginfo"]["workflow"])?;
            let mut payload = payload.clone(); payload["prompt_id"] = run["promptId"].clone();
            let intent = json!({"runId":run["id"],"payload":payload,"actor":actor,"workflowVersionId":workflow_id});
            sql(self.connection()?.execute("INSERT INTO versions VALUES (?) ON CONFLICT(id) DO NOTHING",[&workflow_id]))?;
            sql(self.connection()?.execute("INSERT INTO runs(id,body) VALUES (?,?)",params![run["id"].as_str(),javascript_json(&run,false)]))?;
            sql(self.connection()?.execute("UPDATE operations SET intent=? WHERE request_id=?",params![javascript_json(&intent,false),request_id]))?;
            let mut result = json!({"run":run});
            for (key,value) in intent.as_object().unwrap() { result[key] = value.clone(); }
            Ok(result)
        })
    }
    pub fn submission(&self, request_id: &str) -> StoreResult<Option<Value>> {
        identifier(request_id)?;
        let body: Option<Option<String>> = sql(self
            .connection()?
            .query_row(
                "SELECT intent FROM operations WHERE request_id=? AND kind='run'",
                [request_id],
                |row| row.get(0),
            )
            .optional())?;
        let Some(body) = body.flatten().filter(|body| !body.is_empty()) else {
            return Ok(None);
        };
        let intent: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
        validation::validate_prompt(&intent["payload"])?;
        let run = self
            .get_run(intent["runId"].as_str().unwrap_or_default())?
            .ok_or("Comfy 提交记录不正确。")?;
        if run["requestId"] != request_id || run["promptId"] != intent["payload"]["prompt_id"] {
            return Err("Comfy 提交记录不正确。".into());
        }
        let mut result = json!({"run":run,"payload":intent["payload"],"actor":intent["actor"],"workflowVersionId":intent["workflowVersionId"]});
        if let Some(response) = intent
            .get("response")
            .filter(|value| !value.is_null() && **value != false)
        {
            result["response"] = response.clone();
        }
        Ok(Some(result))
    }
    pub fn finish_submission(
        &self,
        request_id: &str,
        response: Option<&Value>,
    ) -> StoreResult<Value> {
        self.transaction(|| {
            let submission = self
                .submission(request_id)?
                .ok_or("Comfy 提交尚未持久受理。")?;
            let operation = self.operation(request_id)?;
            if operation.receipt["status"] == "committed" {
                return Ok(operation.receipt["result"].clone());
            }
            let mut run = submission["run"].clone();
            let outcome =
                diagnostics::native_submission_outcome(response, run["promptId"].as_str().unwrap());
            if matches!(
                run["status"].as_str(),
                Some("submitting" | "submission_unknown")
            ) {
                for (key, value) in outcome.as_object().unwrap() {
                    run[key] = value.clone();
                }
                if outcome.get("error").is_none() {
                    run.as_object_mut().unwrap().shift_remove("error");
                }
            }
            if let Some(warning) = outcome.get("validationWarning") {
                run["validationWarning"] = warning.clone();
            }
            sql(self.connection()?.execute(
                "UPDATE runs SET body=? WHERE id=?",
                params![javascript_json(&run, false), run["id"].as_str()],
            ))?;
            if let Some(response) = response {
                let body: String = sql(self.connection()?.query_row(
                    "SELECT intent FROM operations WHERE request_id=?",
                    [request_id],
                    |row| row.get(0),
                ))?;
                let mut intent: Value =
                    serde_json::from_str(&body).map_err(|error| error.to_string())?;
                intent["response"] = response.clone();
                sql(self.connection()?.execute(
                    "UPDATE operations SET intent=? WHERE request_id=?",
                    params![javascript_json(&intent, false), request_id],
                ))?;
            }
            let mut committed = operation.receipt;
            committed["status"] = json!("committed");
            committed["result"] = run.clone();
            sql(self.connection()?.execute(
                "UPDATE operations SET body=? WHERE request_id=?",
                params![javascript_json(&committed, false), request_id],
            ))?;
            Ok(run)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "comfy-store-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        path
    }
    fn oracle(mode: &str, root: &Path) -> Value {
        crate::test_records::run("comfy-store", mode, root)
    }
    fn call(store: &ComfyStore, step: &Value) -> Result<Value, String> {
        let args = &step["args"];
        let text = |index: usize| args[index].as_str().unwrap();
        match step["call"].as_str().unwrap() {
            "beginOperation" => store.begin_operation(text(0), text(1)),
            "commitEdit" => store.commit_edit(text(0), &args[1], &args[2]),
            "readVersion" => store.read_version(text(0)),
            "listVersions" => store.list_versions().map(|value| json!(value)),
            "stageEdit" => store.stage_edit(text(0), &args[1], &args[2], args[3].as_str()),
            "finishEdit" => store.finish_edit(text(0), &args[1]),
            "recoverableEdits" => store.recoverable_edits().map(|value| json!(value)),
            "runtimeRecord" => store.runtime_record(text(0)).map(|value| json!(value)),
            "saveRuntimeRecords" => store.save_runtime_records(&args[0]).map(|_| Value::Null),
            "runtimeStateHash" => store.runtime_state_hash().map(|value| json!(value)),
            "getRuntimePort" => store.get_runtime_port().map(|value| json!(value)),
            "setRuntimePort" => store
                .set_runtime_port(args[0].as_i64().unwrap())
                .map(|value| json!(value)),
            "graphInitialized" => store.graph_initialized().map(|value| json!(value)),
            "markGraphInitialized" => store.mark_graph_initialized().map(|_| Value::Null),
            "createRun" => store.create_run(&args[0]),
            "getRun" => store.get_run(text(0)).map(|value| json!(value)),
            "updateRun" => store.update_run(text(0), &args[1]),
            "listRuns" => {
                store.list_runs(args[0].as_str(), args[1].as_u64().unwrap_or(25) as usize)
            }
            "runForPrompt" => store.run_for_prompt(text(0)).map(|value| json!(value)),
            "activeRuns" => store.active_runs().map(|value| json!(value)),
            "registerArtifact" => store
                .register_artifact(text(0), &args[1])
                .map(|_| Value::Null),
            "artifact" => store.artifact(text(0), text(1)).map(|value| json!(value)),
            "knownRuntimeArtifact" => store
                .known_runtime_artifact(text(0))
                .map(|value| json!(value)),
            "insertProviderJob" => store.insert_provider_job(&args[0]).map(|_| Value::Null),
            "saveProviderJob" => store.save_provider_job(&args[0]).map(|_| Value::Null),
            "providerJob" => store.provider_job(text(0)).map(|value| json!(value)),
            "providerJobs" => store
                .provider_jobs(args[0].as_str())
                .map(|value| json!(value)),
            "stageRun" => store.stage_run(text(0), &args[1], &args[2], &args[3]),
            "submission" => store.submission(text(0)).map(|value| json!(value)),
            "finishSubmission" => {
                store.finish_submission(text(0), args.get(1).filter(|value| !value.is_null()))
            }
            _ => panic!("Unimplemented oracle call: {step}"),
        }
    }
    #[test]
    fn comfy_edits_match_typescript_receipts_hashes_replay_conflicts_and_reopen() {
        let fixture = fixture();
        let expected = oracle("edits", &fixture);
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let store = ComfyStore::open(root, expected["projectId"].as_str().unwrap()).unwrap();
        for step in expected["steps"].as_array().unwrap() {
            let result = call(&store, step);
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{step}");
            } else {
                assert_eq!(result.unwrap(), step["reply"], "{step}");
            }
        }
        drop(store);
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        let operation = reopened.begin_operation("edit-1", "fingerprint-1").unwrap();
        let workflow = reopened
            .read_version(operation["result"]["afterVersionId"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            json!({"operation":operation,"versions":reopened.list_versions().unwrap(),"workflow":workflow}),
            expected["reopened"]
        );
    }
    #[test]
    fn comfy_edit_recovery_matches_typescript_and_supersedes_only_linked_failed_attempts() {
        let expected = oracle("recovery", &fixture());
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let mut store = ComfyStore::open(root, expected["projectId"].as_str().unwrap()).unwrap();
        for step in expected["steps"].as_array().unwrap() {
            let result = call(&store, step);
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{step}");
            } else {
                assert_eq!(result.unwrap(), step["reply"], "{step}");
            }
        }
        store.close().unwrap();
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        let receipts =
            ["original", "attempt", "restore"].map(|id| reopened.begin_operation(id, id).unwrap());
        assert_eq!(
            json!({"edits":reopened.recoverable_edits().unwrap(),"receipts":receipts}),
            expected["final"]
        );
    }
    #[test]
    fn comfy_runs_artifacts_provider_jobs_and_runtime_metadata_match_typescript_and_reopen() {
        let expected = oracle("runs", &fixture());
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let mut store = ComfyStore::open(root, expected["projectId"].as_str().unwrap()).unwrap();
        for step in expected["steps"].as_array().unwrap() {
            let result = call(&store, step);
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{step}");
            } else {
                assert_eq!(result.unwrap(), step["reply"], "{step}");
            }
        }
        store.close().unwrap();
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        assert_eq!(
            json!({
              "runs":reopened.list_runs(None,25).unwrap(), "jobs":reopened.provider_jobs(None).unwrap(),
              "runtime":reopened.runtime_record("runtime").unwrap(), "initialized":reopened.graph_initialized().unwrap(),
              "port":reopened.get_runtime_port().unwrap(), "hash":reopened.runtime_state_hash().unwrap()
            }),
            expected["final"]
        );
    }
    fn map_values(
        value: &Value,
        replacements: &std::collections::HashMap<String, String>,
    ) -> Value {
        match value {
            Value::String(text) => replacements
                .get(text)
                .map(|text| json!(text))
                .unwrap_or_else(|| value.clone()),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .map(|item| map_values(item, replacements))
                    .collect(),
            ),
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| (key.clone(), map_values(value, replacements)))
                    .collect(),
            ),
            _ => value.clone(),
        }
    }
    #[test]
    fn comfy_submission_acceptance_diagnostics_and_no_resubmit_match_typescript_and_reopen() {
        let expected = oracle("submissions", &fixture());
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let mut store = ComfyStore::open(root, expected["projectId"].as_str().unwrap()).unwrap();
        let mut replacements = std::collections::HashMap::new();
        for step in expected["steps"].as_array().unwrap() {
            let mapped = map_values(step, &replacements);
            let result = call(&store, &mapped);
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{step}");
            } else {
                let actual = result.unwrap();
                if step["call"] == "stageRun" {
                    for key in ["id", "promptId"] {
                        replacements.insert(
                            step["reply"]["run"][key].as_str().unwrap().into(),
                            actual["run"][key].as_str().unwrap().into(),
                        );
                    }
                    assert_eq!(actual["payload"]["prompt_id"], actual["run"]["promptId"]);
                }
                assert_eq!(actual, map_values(&step["reply"], &replacements), "{step}");
            }
        }
        store.close().unwrap();
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        let runs = reopened.list_runs(None, 25).unwrap();
        let submissions: Vec<_> = runs["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                reopened
                    .submission(r["requestId"].as_str().unwrap())
                    .unwrap()
            })
            .collect();
        assert_eq!(
            json!({"runs":runs,"submissions":submissions}),
            map_values(&expected["final"], &replacements)
        );
    }
    fn graph(revision: &str, workflow: Value) -> Value {
        json!({"observation":{"projectId":"comfy-oracle","instanceId":"instance","workflowId":"workflow","tabId":"tab","revision":revision},"workflow":workflow,"subgraphPath":[],"selectedNodeIds":[]})
    }
    #[test]
    fn a_failed_edit_transaction_keeps_the_bound_input_pending_and_prior_versions_readable() {
        let root = fixture();
        let store = ComfyStore::open(&root, "comfy-oracle").unwrap();
        let before = graph("r1", json!({"nodes":[]}));
        let after = graph("r2", json!({"nodes":[1]}));
        store.begin_operation("saved", "saved").unwrap();
        let saved = store.commit_edit("saved", &before, &after).unwrap();
        store.begin_operation("failed", "failed").unwrap();
        let external = Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap();
        external.execute_batch("CREATE TRIGGER fail_edit BEFORE UPDATE ON operations WHEN NEW.request_id='failed' AND json_extract(NEW.body,'$.status')='committed' BEGIN SELECT RAISE(ABORT,'injected transaction failure'); END").unwrap();
        let next = graph("r3", json!({"nodes":[2]}));
        assert!(store
            .commit_edit("failed", &after, &next)
            .unwrap_err()
            .contains("injected transaction failure"));
        assert_eq!(
            store.begin_operation("failed", "failed").unwrap()["status"],
            "pending"
        );
        assert_eq!(
            store
                .read_version(saved["beforeVersionId"].as_str().unwrap())
                .unwrap(),
            before["workflow"]
        );
        assert_eq!(
            store
                .read_version(saved["afterVersionId"].as_str().unwrap())
                .unwrap(),
            after["workflow"]
        );
        assert!(store
            .create_run(&json!({"requestId":"failed","observation":before["observation"]}))
            .unwrap_err()
            .contains("冲突"));
        assert_eq!(store.list_versions().unwrap().len(), 2);
        external.execute_batch("DROP TRIGGER fail_edit").unwrap();
        drop(external);
        store.commit_edit("failed", &after, &next).unwrap();
        drop(store);
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        assert_eq!(
            reopened.begin_operation("failed", "failed").unwrap()["status"],
            "committed"
        );
    }
    #[test]
    fn failed_run_commits_roll_back_the_run_and_corrupt_receipts_are_rejected_after_reopen() {
        let root = fixture();
        let store = ComfyStore::open(&root, "comfy-oracle").unwrap();
        store.begin_operation("failed", "failed").unwrap();
        let external = Connection::open(root.join(".mixcat/comfy/state.sqlite")).unwrap();
        external.execute_batch("CREATE TRIGGER fail_run BEFORE UPDATE ON operations WHEN NEW.request_id='failed' AND json_extract(NEW.body,'$.status')='committed' BEGIN SELECT RAISE(ABORT,'injected run failure'); END").unwrap();
        let input = json!({"requestId":"failed","observation":graph("r1",json!({}))["observation"],"id":"failed-run"});
        assert!(store
            .create_run(&input)
            .unwrap_err()
            .contains("injected run failure"));
        assert!(store.get_run("failed-run").unwrap().is_none());
        assert_eq!(
            store.begin_operation("failed", "failed").unwrap()["status"],
            "pending"
        );
        external.execute_batch("DROP TRIGGER fail_run").unwrap();
        store.create_run(&input).unwrap();
        external
            .execute(
                "UPDATE operations SET body=? WHERE request_id='failed'",
                [r#"{"requestId":"failed","fingerprint":"failed","status":"invented"}"#],
            )
            .unwrap();
        drop(external);
        drop(store);
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        assert!(reopened
            .begin_operation("failed", "failed")
            .unwrap_err()
            .contains("回执数据格式"));
        assert!(reopened.get_run("failed-run").unwrap().is_some());
    }
    #[test]
    fn original_sqlite_columns_are_migrated_and_snapshot_hashes_and_directory_links_are_checked() {
        let root = fixture();
        let directory = root.join(".mixcat/comfy");
        fs::create_dir_all(&directory).unwrap();
        let external = Connection::open(directory.join("state.sqlite")).unwrap();
        external.execute_batch("CREATE TABLE metadata (id INTEGER PRIMARY KEY, project_id TEXT NOT NULL); CREATE TABLE operations (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL, kind TEXT, input_hash TEXT);").unwrap();
        external
            .execute("INSERT INTO metadata VALUES (1,?)", ["comfy-oracle"])
            .unwrap();
        external
            .execute(
                "INSERT INTO operations VALUES (?,?,?,NULL,NULL)",
                params![
                    "legacy",
                    "legacy",
                    r#"{"requestId":"legacy","fingerprint":"legacy","status":"pending"}"#
                ],
            )
            .unwrap();
        drop(external);
        assert!(ComfyStore::open(&root, "foreign")
            .err()
            .unwrap()
            .contains("其他项目"));
        let store = ComfyStore::open(&root, "comfy-oracle").unwrap();
        assert_eq!(
            store.begin_operation("legacy", "legacy").unwrap()["status"],
            "pending"
        );
        assert!(!store.graph_initialized().unwrap());
        store.mark_graph_initialized().unwrap();
        store.set_runtime_port(17717).unwrap();
        store.begin_operation("edit", "edit").unwrap();
        let receipt = store
            .commit_edit(
                "edit",
                &graph("r1", json!({})),
                &graph("r2", json!({"nodes":[]})),
            )
            .unwrap();
        let version = receipt["afterVersionId"].as_str().unwrap();
        fs::write(
            directory.join("workflows").join(format!("{version}.json")),
            "{\"nodes\":[1]}",
        )
        .unwrap();
        assert!(store
            .read_version(version)
            .unwrap_err()
            .contains("哈希不匹配"));
        let workflows = directory.join("workflows");
        let parked = directory.join("parked");
        fs::rename(&workflows, &parked).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&parked, &workflows).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&parked, &workflows).unwrap();
        let result = store.read_version(receipt["beforeVersionId"].as_str().unwrap());
        #[cfg(windows)]
        fs::remove_dir(&workflows).unwrap();
        #[cfg(unix)]
        fs::remove_file(&workflows).unwrap();
        fs::rename(&parked, &workflows).unwrap();
        assert!(result.unwrap_err().contains("Directory links"));
        drop(store);
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        assert!(reopened.graph_initialized().unwrap());
        assert_eq!(reopened.get_runtime_port().unwrap(), Some(17717));
    }
    #[test]
    fn provider_job_sequences_from_json_numbers_keep_the_original_sqlite_identity() {
        let root = fixture();
        let store = ComfyStore::open(&root, "comfy-oracle").unwrap();
        store.begin_operation("run", "run").unwrap();
        store.create_run(&json!({"requestId":"run","id":"run","observation":graph("r1",json!({}))["observation"]})).unwrap();
        let job = json!({"id":"job","runId":"run","fingerprint":"fingerprint","input":{"nodeId":"node","sequence":1.0},"status":"submitting"});
        store.insert_provider_job(&job).unwrap();
        assert_eq!(
            store.provider_job("job").unwrap().unwrap()["input"]["sequence"].as_f64(),
            Some(1.0)
        );
        let mut duplicate = job.clone();
        duplicate["id"] = json!("duplicate");
        duplicate["input"]["sequence"] = json!(1);
        assert!(store.insert_provider_job(&duplicate).is_err());
        assert_eq!(store.provider_jobs(Some("run")).unwrap().len(), 1);
    }
}
