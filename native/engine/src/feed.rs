use crate::{
    agent_protocol::{AgentId, RuntimeManager},
    workflow::now,
};
use mixcat_engine::{feed_reads, feed_store::FeedStore};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

mod actions;
mod execution;
mod notion;
mod plugins;
mod runtime;

pub fn is_command(command: &Value) -> bool {
    command["type"]
        .as_str()
        .is_some_and(|name| name.starts_with("feed_") || name.contains("_feed_"))
}

#[derive(Clone)]
pub struct Feed {
    shared: Arc<Shared>,
}
struct Shared {
    runtimes: Mutex<std::collections::HashMap<String, Arc<runtime::Runtime>>>,
    workbench: PathBuf,
    runtime_manager: Arc<RuntimeManager>,
    state: Mutex<State>,
    changed: Condvar,
    wake: mpsc::Sender<()>,
}
struct State {
    store: Option<FeedStore>,
    error: Option<String>,
    login_pending: bool,
    switching_runtime: bool,
    cleanup_error: Option<String>,
}

pub(super) fn collection_thread_id(collection: &Value, agent: AgentId) -> Option<&str> {
    if let Some(id) = collection["threads"][agent.as_str()]
        .as_str()
        .filter(|id| !id.is_empty())
    {
        return Some(id);
    }
    if agent == AgentId::Codex {
        return collection["threadId"].as_str().filter(|id| !id.is_empty());
    }
    None
}

pub(super) fn feed_thread_json_paths(agent: AgentId) -> (String, String) {
    let key = agent.as_str();
    (format!("$.threads.{key}"), format!("$.{key}"))
}

fn database_error(e: rusqlite::Error) -> String {
    format!("信息流存储失败：{e}")
}
fn decode(body: String) -> Result<Value, String> {
    serde_json::from_str(&body).map_err(|_| "信息流数据格式无效。".into())
}
fn rows(db: &Connection, sql: &str) -> Result<Vec<Value>, String> {
    let mut statement = db.prepare(sql).map_err(database_error)?;
    let records = statement
        .query_map([], |row| row.get(0))
        .map_err(database_error)?;
    records
        .map(|record| decode(record.map_err(database_error)?))
        .collect()
}

fn run_by_id(db: &Connection, id: &str) -> Result<Value, String> {
    decode(
        db.query_row("SELECT body FROM feed_runs WHERE id=?1", [id], |r| r.get(0))
            .map_err(database_error)?,
    )
}
fn save_run(db: &Connection, run: &Value) -> Result<(), String> {
    let id = run["id"].as_str().ok_or("缺少采集运行编号。")?;
    if db
        .execute(
            "UPDATE feed_runs SET body=?1 WHERE id=?2",
            params![run.to_string(), id],
        )
        .map_err(database_error)?
        != 1
    {
        return Err("采集运行不存在。".into());
    }
    db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
        .map_err(database_error)?;
    Ok(())
}

fn recover(tx: &Connection) -> Result<(), String> {
    for mut run in rows(&tx,"SELECT r.body FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE json_extract(c.body,'$.deletedAt') IS NULL AND json_extract(r.body,'$.status') IN ('starting','running','stopping','queued','waiting_account')")? {
        let queued=matches!(run["status"].as_str(),Some("queued"|"waiting_account"));
        let unsent=run["turnId"].is_null() && (run["dispatchState"]=="not_sent"||queued && run["dispatchState"].is_null());
        if unsent && queued {continue;}
        if !unsent{
            run["status"]=json!("needs_reconciliation");
            run["error"]=json!("上次执行状态未知，请核对原生会话。");
        }else{
            run["error"]=Value::Null;
            if run["status"]=="stopping" {
                run["status"]=json!("stopped");run["completedAt"]=json!(now());
            }else{
                run["status"]=json!("queued");
                for field in ["startedAt","instructionSnapshot","sourcePreferencesSnapshot","instructionRevision","capabilitiesSnapshot"]{run[field]=Value::Null;}
            }
        }
        save_run(&tx,&run)?;
    }
    Ok(())
}

impl State {
    fn db(&self) -> Result<&Connection, String> {
        Ok(self.store()?.db())
    }
    fn store(&self) -> Result<&FeedStore, String> {
        if let Some(message) = &self.error {
            return Err(message.clone());
        }
        self.store.as_ref().ok_or_else(|| "信息流尚未启动。".into())
    }
    fn snapshot(&self) -> Value {
        let mut result=self.db().and_then(feed_reads::snapshot).unwrap_or_else(|error|
            json!({"generation":0,"revision":0,"collections":[],"runsNeedingAttention":[],"unreadCount":0,"storageError":error}));
        if let Some(error) = &self.cleanup_error {
            result["cleanupError"] = json!(error);
        }
        result
    }
}

impl Feed {
    pub fn wake(&self) {
        let _ = self.shared.wake.send(());
    }

    pub fn begin_login(&self) -> Result<(), String> {
        // Exclude the scheduler between checking active runs and opening the browser.
        let mut state = self.shared.state.lock().map_err(|_| "信息流状态不可用。")?;
        if state.login_pending {
            return Err("正在等待 Codex 登录授权。".into());
        }
        if state.store.is_some() && state.db()?.query_row("SELECT EXISTS(SELECT 1 FROM feed_runs WHERE json_extract(body,'$.status') IN ('starting','running','stopping','needs_reconciliation'))",[],|row|row.get::<_,bool>(0)).map_err(database_error)?{
            return Err("请先暂停或等待正在执行的 Codex 任务结束，再登录账号。".into());
        }
        state.login_pending = true;
        Ok(())
    }

    pub fn finish_login(&self) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.login_pending = false;
        }
        self.wake();
    }

    pub fn login_pending(&self) -> bool {
        self.shared.state.lock().map_or(true, |s| s.login_pending)
    }

    pub fn begin_runtime_switch(&self) -> Result<(), String> {
        let mut state = self.shared.state.lock().map_err(|_| "信息流状态不可用。")?;
        if state.login_pending {
            return Err("正在等待 Codex 登录授权，请稍后再切换全局 Agent 运行时。".into());
        }
        if state.switching_runtime {
            return Err("正在切换全局 Agent 运行时，请稍后再试。".into());
        }
        if state.store.is_some()
            && state.db()?.query_row(
                "SELECT EXISTS(SELECT 1 FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE json_extract(c.body,'$.deletedAt') IS NULL AND (json_extract(r.body,'$.status') IN ('starting','running','stopping','needs_reconciliation') OR (json_extract(r.body,'$.status')='steered' AND json_extract(r.body,'$.dispatchState')='unknown')))",
                [],
                |row| row.get::<_, bool>(0),
            ).map_err(database_error)?
        {
            return Err("请先停止或处理正在执行或待核对的信息流运行后，再切换全局 Agent 运行时。".into());
        }
        let runtimes = self
            .shared
            .runtimes
            .lock()
            .map_err(|_| "信息流连接不可用。")?;
        if runtimes.values().any(|rt| rt.busy()) {
            return Err("请等待当前信息流操作完成后，再切换全局 Agent 运行时。".into());
        }
        drop(runtimes);
        state.switching_runtime = true;
        Ok(())
    }

    pub fn close_all_runtimes(&self) -> Result<(), String> {
        let runtimes: Vec<_> = self
            .shared
            .runtimes
            .lock()
            .map_err(|_| "信息流连接不可用。")?
            .values()
            .cloned()
            .collect();
        for rt in runtimes {
            let _guard = rt.operation()?;
            rt.close()?;
        }
        Ok(())
    }

    pub fn finish_runtime_switch(&self, switched: bool) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.switching_runtime = false;
        }
        if switched {
            self.shared.notify();
        }
        self.shared.changed.notify_all();
        self.wake();
    }

    pub fn assert_directory_unused(&self, root: &Path) -> Result<(), String> {
        let state = self.shared.state.lock().map_err(|_| "信息流状态不可用。")?;
        let lower = |path: &Path| PathBuf::from(path.to_string_lossy().to_lowercase());
        let root = lower(root);
        for collection in rows(
            state.db()?,
            "SELECT body FROM feed_collections WHERE json_extract(body,'$.deletedAt') IS NULL",
        )? {
            let Some(directory) = collection["directory"].as_str() else {
                continue;
            };
            if !crate::mcp::identifier(&collection["id"], 128) {
                return Err("采集编号无效。".into());
            }
            let directory = lower(Path::new(directory));
            let storage = directory
                .join(".mixcat/feed")
                .join(collection["id"].as_str().unwrap().to_lowercase());
            if directory.starts_with(&root)
                || storage.starts_with(&root)
                || root.starts_with(&storage)
            {
                return Err(
                    "该项目目录与信息流采集的工作或数据目录重叠，请先处理对应采集。".into(),
                );
            }
        }
        Ok(())
    }

    pub fn open(root: &Path, runtime_manager: Arc<RuntimeManager>) -> Self {
        let (wake, rx) = mpsc::channel();
        let opened = FeedStore::open(root).and_then(|store| {
            store.next_generation()?;
            store.transaction(|tx| recover(tx))?;
            Ok(store)
        });
        let state = match opened {
            Ok(store) => State {
                login_pending: false,
                switching_runtime: false,
                cleanup_error: mixcat_engine::feed_collections::finish_cleanup(store.db(), root)
                    .err(),
                store: Some(store),
                error: None,
            },
            Err(error) => State {
                login_pending: false,
                switching_runtime: false,
                cleanup_error: None,
                store: None,
                error: Some(error),
            },
        };
        let shared = Arc::new(Shared {
            runtimes: Default::default(),
            workbench: root.into(),
            runtime_manager,
            state: Mutex::new(state),
            changed: Condvar::new(),
            wake,
        });
        let weak = Arc::downgrade(&shared);
        if let Err(error) = thread::Builder::new()
            .name("mixcat-feed-clock".into())
            .spawn(move || {
                let mut due = Instant::now();
                loop {
                    let Some(service) = weak.upgrade() else { break };
                    let tick = Instant::now() >= due;
                    if tick {
                        due = Instant::now() + Duration::from_secs(30);
                    }
                    if let Err(error) = service.step(tick) {
                        service.fault(error);
                        break;
                    }
                    drop(service);
                    if matches!(
                        rx.recv_timeout(due.saturating_duration_since(Instant::now())),
                        Err(mpsc::RecvTimeoutError::Disconnected)
                    ) {
                        break;
                    }
                }
            })
        {
            shared.fault(error.to_string());
        }
        Self { shared }
    }

    pub fn command(
        &self,
        command: &Value,
        account: &crate::native_session::AccountController,
    ) -> Result<Value, String> {
        actions::command(&self.shared, command, account)
    }

    pub fn subscribe(&self, request: &Value) -> Result<Value, String> {
        let state = self.shared.state.lock().map_err(|_| "信息流状态不可用。")?;
        let current = |s: &mut State| {
            let snapshot = s.snapshot();
            request["generation"] == snapshot["generation"]
                && request["revision"] == snapshot["revision"]
        };
        let (mut state, _) = self
            .shared
            .changed
            .wait_timeout_while(state, Duration::from_secs(10), current)
            .map_err(|_| "信息流状态不可用。")?;
        Ok(if current(&mut state) {
            Value::Null
        } else {
            state.snapshot()
        })
    }
}

impl Shared {
    pub(super) fn is_switching_runtime(&self) -> bool {
        self.state.lock().map_or(true, |s| s.switching_runtime)
    }

    fn fault(&self, error: String) {
        if let Ok(mut state) = self.state.lock() {
            state.error.get_or_insert(error);
        }
        self.changed.notify_all();
    }
    fn step(self: &Arc<Self>, tick: bool) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| "信息流状态不可用。")?;
        if tick {
            let store = state.store.as_mut().ok_or("信息流存储不可用。")?;
            if store.reconcile(&now())? {
                self.changed.notify_all();
            }
        }
        if state.login_pending || state.switching_runtime {
            return Ok(());
        }
        let active_agent = self.runtime_manager.active();
        let authenticated = self.runtime_manager.account_ready(active_agent);
        let pending = state.store()?.transaction(|tx| {
            admit_ready(tx, active_agent, authenticated, |id| {
                self.existing(id).is_some_and(|r| r.busy())
            })
        })?;
        drop(state);
        self.changed.notify_all();
        for (collection, run) in pending {
            let runtime = self.clone();
            thread::Builder::new()
                .name("mixcat-feed-run".into())
                .spawn(move || {
                    if let Err(error) = execution::execute(&runtime, &collection, &run) {
                        if let Err(storage) = runtime.finish_error(&run, error) {
                            runtime.fault(storage);
                        }
                    }
                    let _ = runtime.wake.send(());
                })
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn change(
        &self,
        id: &str,
        operation: impl FnOnce(&Connection, &mut Value) -> Result<(), String>,
    ) -> Result<(), String> {
        let state = self.state.lock().map_err(|_| "信息流状态不可用。")?;
        state.store()?.transaction(|tx| {
            let mut run = run_by_id(tx, id)?;
            operation(tx, &mut run)?;
            save_run(tx, &run)
        })?;
        self.changed.notify_all();
        Ok(())
    }

    fn finish_error(&self, run: &Value, error: String) -> Result<(), String> {
        self.change(run["id"].as_str().unwrap(), |_, current| {
            if matches!(
                current["status"].as_str(),
                Some("starting" | "running" | "stopping")
            ) {
                let unsent = current["dispatchState"] == "not_sent" && current["turnId"].is_null();
                if unsent && !self.runtime_manager.account_ready(self.runtime_manager.active()) {
                    current["status"] = json!("waiting_account");
                } else if unsent {
                    current["status"] = json!("failed");
                    current["completedAt"] = json!(now());
                } else {
                    current["status"] = json!("needs_reconciliation");
                }
                current["error"] = json!(error);
            }
            Ok(())
        })
    }
}

// Claim the head of each free collection under the same transaction as its
// frozen input. A previous native dispatch with unknown outcome keeps its slot.
fn admit_ready(
    tx: &Connection,
    active_agent: AgentId,
    authenticated: bool,
    busy: impl Fn(&str) -> bool,
) -> Result<Vec<(Value, Value)>, String> {
    let active=rows(&tx,"SELECT json_object('id',r.collection_id) FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE json_extract(c.body,'$.deletedAt') IS NULL AND json_extract(r.body,'$.status') IN ('starting','running','stopping','needs_reconciliation')")?;
    let mut slots = 2usize.saturating_sub(active.len());
    let mut pending = Vec::new();
    for c in rows(&tx,"SELECT body FROM feed_collections WHERE json_extract(body,'$.deletedAt') IS NULL ORDER BY rowid")?{
        if slots==0 {break;}
        if c["queueHeld"]==true || active.iter().any(|item|item["id"]==c["id"]){continue;}
        let id=c["id"].as_str().ok_or("采集编号无效。")?;
        if busy(id){continue;}
        use rusqlite::OptionalExtension;
        let Some(row)=tx.query_row("SELECT body FROM feed_runs WHERE collection_id=?1 AND json_extract(body,'$.status') IN ('queued','waiting_account') ORDER BY seq LIMIT 1",[id],|row|row.get(0)).optional().map_err(database_error)? else {continue;};
        let mut run=decode(row)?;
        if !authenticated{
            if run["status"]!="waiting_account"{run["status"]=json!("waiting_account");save_run(&tx,&run)?;}
            continue;
        }
        if run["collectionId"]!=id || run["id"].as_str().is_none(){return Err("采集运行与计划不匹配。".into());}
        run["status"]=json!("starting");
        run["dispatchState"]=json!("not_sent");
        run["startedAt"]=json!(now());
        run["instructionSnapshot"]=c["instruction"].clone();
        run["instructionRevision"]=c["instructionRevision"].clone();
        run["sourcePreferencesSnapshot"]=c["sourcePreferences"].clone();
        run["agent"]=json!(active_agent.as_str());
        run["threadId"]=json!(collection_thread_id(&c, active_agent));
        run["capabilitiesSnapshot"]=run["inputSnapshot"].get("capabilities").filter(|value|!value.is_null()).unwrap_or(&c["capabilities"]).clone();
        save_run(&tx,&run)?;
        pending.push((c,run));
        slots-=1;
    }
    Ok(pending)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn admit(db: &Connection, authenticated: bool) -> Result<Vec<(Value, Value)>, String> {
        admit_ready(db, AgentId::Codex, authenticated, |_| false)
    }
    fn queue() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE feed_meta(id INTEGER PRIMARY KEY,revision INTEGER);INSERT INTO feed_meta VALUES(1,1);
            CREATE TABLE feed_collections(id TEXT PRIMARY KEY,body TEXT);
            CREATE TABLE feed_runs(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,collection_id TEXT,body TEXT);").unwrap();
        for id in ["a", "b", "c"] {
            let c = json!({"id":id,"threadId":format!("thread-{id}"),"instruction":"saved","instructionRevision":9,"capabilities":{},"sourcePreferences":"frozen"});
            db.execute(
                "INSERT INTO feed_collections VALUES(?,?)",
                params![id, c.to_string()],
            )
            .unwrap();
            for number in 1..=2 {
                let key = format!("{id}-{number}");
                let run = json!({"id":key,"collectionId":id,"trigger":"schedule","status":"queued","dispatchState":"not_sent","inputSnapshot":{}});
                db.execute(
                    "INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?)",
                    params![key, id, run.to_string()],
                )
                .unwrap();
            }
        }
        db
    }
    #[test]
    fn account_restoration_uses_the_original_queue_and_limits_concurrent_collections() {
        let db = queue();
        assert!(admit(&db, false).unwrap().is_empty());
        let waiting = run_by_id(&db, "a-1").unwrap();
        assert_eq!(waiting["status"], "waiting_account");
        assert_eq!(run_by_id(&db, "a-2").unwrap()["status"], "queued");
        let ready = admit(&db, true).unwrap();
        assert_eq!(ready.len(), 2);
        assert_eq!(ready[0].1["id"], waiting["id"]);
        assert_eq!(ready[0].1["threadId"], "thread-a");
        assert_eq!(ready[0].1["instructionRevision"], 9);
        assert_eq!(ready[0].1["sourcePreferencesSnapshot"], "frozen");
        assert_eq!(ready[1].1["id"], "b-1");
        assert!(admit(&db, true).unwrap().is_empty());
    }
    #[test]
    fn restart_only_requeues_provably_unsent_runs_and_holds_unknown_collections() {
        let db = queue();
        admit(&db, true).unwrap();
        let mut uncertain = run_by_id(&db, "a-1").unwrap();
        uncertain["dispatchState"] = json!("unknown");
        save_run(&db, &uncertain).unwrap();
        recover(&db).unwrap();
        assert_eq!(
            run_by_id(&db, "a-1").unwrap()["status"],
            "needs_reconciliation"
        );
        let safe = run_by_id(&db, "b-1").unwrap();
        assert_eq!(safe["status"], "queued");
        assert!(safe["instructionSnapshot"].is_null());
        let accepted = admit(&db, true).unwrap();
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].1["id"], "b-1");
    }
}
