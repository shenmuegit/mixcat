use super::{execution, notion::Notion, *};
use crate::{
    agent_protocol::{AgentEvent, AgentRequestToken, AgentSession},
    registration,
};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Weak,
    },
};

pub(super) struct Runtime {
    pub id: String,
    pub workspace: PathBuf,
    pub goal: PathBuf,
    pub notion: Notion,
    pub operation: Mutex<()>,
    pub cursors: Mutex<HashMap<String, (String, String, Vec<String>)>>,
    owner: Weak<Shared>,
    generation: AtomicU64,
    session: Mutex<Option<Arc<dyn AgentSession>>>,
    active: Mutex<Option<Attempt>>,
}

struct Request {
    key: String,
    public: Value,
    token: AgentRequestToken,
}
struct Attempt {
    id: String,
    fresh: bool,
    tx: mpsc::Sender<AgentEvent>,
    requests: Vec<Request>,
}

pub(super) struct Events {
    runtime: Arc<Runtime>,
    pub rx: mpsc::Receiver<AgentEvent>,
    id: String,
}
impl Drop for Events {
    fn drop(&mut self) {
        self.runtime.release(&self.id);
    }
}

pub(super) struct Operation<'a> {
    guard: Option<std::sync::MutexGuard<'a, ()>>,
    owner: &'a Weak<Shared>,
}
impl Drop for Operation<'_> {
    fn drop(&mut self) {
        self.guard.take();
        if let Some(owner) = self.owner.upgrade() {
            let _ = owner.wake.send(());
        }
    }
}

fn owned(run: &Value, params: &Value) -> bool {
    matches!(run["status"].as_str(), Some("starting" | "running"))
        && ["threadId", "turnId"]
            .iter()
            .all(|k| params[*k].is_null() || run[*k].is_null() || params[*k] == run[*k])
}

impl Shared {
    pub(super) fn runtime(self: &Arc<Self>, id: &str) -> Result<Arc<Runtime>, String> {
        let collection = self.collection(id)?;
        let mut runtimes = self.runtimes.lock().map_err(|_| "信息流连接不可用。")?;
        if let Some(current) = runtimes.get(id) {
            return Ok(current.clone());
        }
        let (workspace, goal) = execution::paths(&self.workbench, &collection)?;
        let runtime = Arc::new(Runtime {
            id: id.into(),
            workspace,
            goal,
            owner: Arc::downgrade(self),
            notion: Notion::default(),
            operation: Mutex::new(()),
            generation: AtomicU64::new(0),
            session: Mutex::new(None),
            active: Mutex::new(None),
            cursors: Default::default(),
        });
        runtimes.insert(id.into(), runtime.clone());
        Ok(runtime)
    }

    pub(super) fn existing(&self, id: &str) -> Option<Arc<Runtime>> {
        self.runtimes.lock().ok()?.get(id).cloned()
    }
    pub(super) fn collection(&self, id: &str) -> Result<Value, String> {
        let state = self.state.lock().map_err(|_| "信息流状态不可用。")?;
        decode(state.db()?.query_row("SELECT body FROM feed_collections WHERE id=?1 AND json_extract(body,'$.deletedAt') IS NULL",[id],|r|r.get(0)).map_err(|_|"找不到采集。")?)
    }
    pub(super) fn run(&self, id: &str) -> Result<Value, String> {
        let state = self.state.lock().map_err(|_| "信息流状态不可用。")?;
        run_by_id(state.db()?, id)
    }
    pub(super) fn write<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let state = self.state.lock().map_err(|_| "信息流状态不可用。")?;
        let result = state.store()?.transaction(|db| f(db))?;
        self.changed.notify_all();
        Ok(result)
    }
    pub(super) fn notify(&self) {
        let _ = self.write(|db| {
            db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1", [])
                .map_err(database_error)
        });
    }
}

impl Runtime {
    pub fn operation(&self) -> Result<Operation<'_>, String> {
        Ok(Operation {
            guard: Some(self.operation.lock().map_err(|_| "原生连接不可用。")?),
            owner: &self.owner,
        })
    }
    pub fn busy(&self) -> bool {
        self.operation.try_lock().is_err() || self.active.lock().unwrap().is_some()
    }
    pub fn release(&self, id: &str) {
        let attempt = {
            let mut active = self.active.lock().unwrap();
            if active.as_ref().is_none_or(|a| a.id != id) {
                return;
            }
            active.take().unwrap()
        };
        if let Some(session) = self.current() {
            for pending in attempt.requests {
                session.reject_request(&pending.token, "采集运行已结束。");
            }
        }
    }
    pub fn current(&self) -> Option<Arc<dyn AgentSession>> {
        self.session.lock().ok()?.clone()
    }
    pub fn connect(self: &Arc<Self>) -> Result<Arc<dyn AgentSession>, String> {
        let owner = self.owner.upgrade().ok_or("信息流已关闭。")?;
        if owner.is_switching_runtime() {
            return Err("正在切换全局 Agent 运行时，请稍后再试。".into());
        }
        owner.collection(&self.id)?;
        let active_agent = owner.runtime_manager.active();
        if let Some(session) = self.current() {
            if session.agent_id() == active_agent {
                session.ensure_account()?;
                return Ok(session);
            }
            self.close()?;
        }
        let weak = Arc::downgrade(self);
        let generation = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        let session = owner.runtime_manager.connect_at(
            &self.workspace,
            &self.goal,
            active_agent,
            move |event| {
                if let Some(runtime) = weak.upgrade() {
                    if runtime.generation.load(Ordering::Acquire) == generation {
                        runtime.receive(event);
                    }
                }
            },
        )?;
        {
            let mut active = self.session.lock().unwrap();
            if self.generation.load(Ordering::Acquire) != generation {
                return Err("采集原生会话已断开。".into());
            }
            self.notion.reconnected();
            *active = Some(session.clone());
        }
        owner.notify();
        Ok(session)
    }

    pub fn close(&self) -> Result<(), String> {
        if self.active.lock().unwrap().is_some() {
            return Err("当前采集尚未结束。".into());
        }
        self.generation.fetch_add(1, Ordering::AcqRel);
        let session = self.session.lock().unwrap().take();
        self.cursors.lock().unwrap().clear();
        self.notion.disconnected();
        if let Some(session) = session {
            session.close()?;
        }
        Ok(())
    }

    pub fn listen(self: &Arc<Self>, id: &str, fresh: bool) -> Result<Events, String> {
        let mut active = self.active.lock().unwrap();
        if active.is_some() {
            return Err("当前采集仍有未结束的执行。".into());
        }
        let (tx, rx) = mpsc::channel();
        *active = Some(Attempt {
            id: id.into(),
            fresh,
            tx,
            requests: vec![],
        });
        Ok(Events {
            runtime: self.clone(),
            rx,
            id: id.into(),
        })
    }
    pub fn owns(&self, id: &str) -> bool {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.id == id)
    }
    pub fn fresh(&self) -> Option<String> {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|a| a.fresh)
            .map(|a| a.id.clone())
    }
    pub fn requests(&self, run: &Value) -> Vec<Value> {
        let active = self.active.lock().unwrap();
        let Some(attempt) = active.as_ref().filter(|a| run["id"] == a.id) else {
            return vec![];
        };
        attempt
            .requests
            .iter()
            .filter(|r| owned(run, &r.public["params"]))
            .map(|r| json!({"key":r.key,"request":r.public}))
            .collect()
    }

    fn receive(self: &Arc<Self>, event: AgentEvent) {
        let Some(owner) = self.owner.upgrade() else {
            return;
        };
        if matches!(event, AgentEvent::Disconnected { .. }) {
            self.generation.fetch_add(1, Ordering::AcqRel);
            let previous = self.session.lock().unwrap().take();
            self.notion.disconnected();
            self.cursors.lock().unwrap().clear();
            // AgentSession::close joins its reader. Release it off that thread.
            if let Some(session) = previous {
                thread::spawn(move || {
                    let _ = session.close();
                });
            }
            owner.notify();
        }
        if let AgentEvent::Notification { method, params } = &event {
            if method == "mcpServer/oauthLogin/completed" {
                if let Some(session) = self.current() {
                    let runtime = self.clone();
                    let (method, params) = (method.clone(), params.clone());
                    thread::spawn(move || {
                        if let Some(codex) = session.as_codex() {
                            if runtime.notion.notification(codex, &method, &params) {
                                owner.notify();
                            }
                        }
                    });
                }
                return;
            }
            if method == "serverRequest/resolved" {
                let request = self.active.lock().unwrap().as_mut().and_then(|current| {
                    let index = current
                        .requests
                        .iter()
                        .position(|r| r.public["id"] == params["requestId"])?;
                    Some(current.requests.remove(index))
                });
                if let Some(request) = request {
                    if let Err(error)=owner.write(|db|{
                        db.execute("UPDATE feed_history SET body=json_set(body,'$.completed',json('true'),'$.revision',json_extract(body,'$.revision')+1) WHERE id=?1 AND collection_id=?2 AND json_extract(body,'$.completed')=0",
                        params![format!("request:{}",request.key),self.id]).map_err(database_error)?;
                        db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1",[]).map_err(database_error)?;
                        Ok(())
                    }){owner.fault(error);}
                }
                return;
            }
        }
        if let AgentEvent::ServerRequest {
            id,
            method,
            params,
            token,
        } = event
        {
            let result = self.register(
                &owner,
                json!({"id":id,"method":method,"params":params}),
                token.clone(),
            );
            if let Err(message) = result {
                if let Some(session) = self.current() {
                    session.reject_request(&token, &message);
                }
            }
            return;
        }
        if let Some(attempt) = self.active.lock().unwrap().as_ref() {
            let _ = attempt.tx.send(event);
        }
    }

    fn register(
        &self,
        owner: &Shared,
        public: Value,
        token: AgentRequestToken,
    ) -> Result<(), String> {
        let id = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| a.id.clone())
            .ok_or("采集运行已结束。")?;
        let key = registration::id()?;
        owner.write(|db|{
            let run=run_by_id(db,&id)?;
            if !owned(&run,&public["params"]){return Err("原生请求不属于本次采集。".into());}
            let mut active=self.active.lock().unwrap();
            let attempt=active.as_mut().filter(|a|a.id==id).ok_or("采集运行已结束。")?;
            let thread=public["params"].get("threadId").unwrap_or(&run["threadId"]);
            let turn=public["params"].get("turnId").unwrap_or(&run["turnId"]);
            let entry=json!({"id":format!("request:{key}"),"seq":0,"collectionId":self.id,"runId":id,"threadId":thread,"turnId":turn,"itemId":null,
                "source":"system","nativeRole":"tool","text":public["method"],"rawItem":public,"createdAt":now(),"completed":false,"revision":1});
            db.execute("INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?1,?2,?3,?4,NULL,?5)",params![entry["id"].as_str(),self.id,thread.as_str(),turn.as_str(),entry.to_string()]).map_err(database_error)?;
            db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1",[]).map_err(database_error)?;
            attempt.requests.retain(|r|r.public["id"]!=public["id"]);
            attempt.requests.push(Request{key,public,token});
            Ok(())
        })
    }

    pub fn respond(&self, owner: &Shared, key: &str, result: &Value) -> Result<(), String> {
        let stale = "原生请求已过期。";
        let (id, public, token) = {
            let active = self.active.lock().unwrap();
            let attempt = active.as_ref().ok_or(stale)?;
            let request = attempt
                .requests
                .iter()
                .find(|r| r.key == key)
                .ok_or(stale)?;
            (
                attempt.id.clone(),
                request.public.clone(),
                request.token.clone(),
            )
        };
        if !owned(&owner.run(&id)?, &public["params"]) {
            return Err(stale.into());
        }
        let result = crate::native_responses::validate(
            public["method"].as_str().ok_or(stale)?,
            &public["params"],
            result,
        )?;
        self.current()
            .ok_or(stale)?
            .respond(&token, result.clone())
            .map_err(|_| stale)?;
        if let Some(attempt) = self.active.lock().unwrap().as_mut() {
            attempt.requests.retain(|r| r.key != key);
        }
        owner.write(|db|{
            db.execute("UPDATE feed_history SET body=json_set(body,'$.completed',json('true'),'$.rawItem',json(?1),'$.revision',json_extract(body,'$.revision')+1) WHERE id=?2 AND collection_id=?3",
                params![json!({"request":public,"response":result}).to_string(),format!("request:{key}"),self.id]).map_err(database_error)?;
            db.execute("UPDATE feed_meta SET revision=revision+1 WHERE id=1",[]).map_err(database_error)?;
            Ok(())
        })
    }
}
