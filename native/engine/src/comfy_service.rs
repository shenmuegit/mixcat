use crate::comfy_store::{
    hash,
    validation::{self, bounded, same_observation, validate_graph, validate_request},
    ComfyStore,
};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex, MutexGuard,
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub trait ComfyServiceHost: Send + Sync {
    fn graph(&self, request: Value) -> Result<Value, String>;
    fn queue_available(&self) -> bool {
        false
    }
    fn prepare(&self, _request: Value) -> Result<Value, String> {
        Err("Comfy 操作尚未实现：queue_graph".into())
    }
    fn submit(&self, _payload: Value) -> Result<Value, String> {
        Err("Comfy 操作尚未实现：queue_graph".into())
    }
    fn reconcile(&self, _prompt_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn validate(&self, _payload: &Value) -> Result<(), String> {
        Ok(())
    }
    fn read_run(&self, _run_id: &str) -> Option<Result<Value, String>> {
        None
    }
    fn stop_run(&self, _run_id: &str, _action: &str) -> Option<Result<Value, String>> {
        None
    }
    fn close_runs(&self) -> Result<(), String> {
        Ok(())
    }
}

pub struct ComfyService {
    pub store: Arc<Mutex<ComfyStore>>,
    host: Arc<dyn ComfyServiceHost>,
    project_id: String,
    closed: AtomicBool,
    tail: Mutex<()>,
    mutations: AtomicUsize,
    activities: Mutex<usize>,
    drained: Condvar,
    queue_session: Mutex<Option<Arc<Mutex<QueueSession>>>>,
    admissions: Mutex<usize>,
    admissions_drained: Condvar,
}
struct QueueSession {
    id: String,
    expires_at: i64,
    request: Value,
    actor: Value,
    queue: Value,
    index: usize,
    busy: bool,
    failed: bool,
    run: Option<Value>,
}
struct Admission<'a>(&'a ComfyService);
impl Drop for Admission<'_> {
    fn drop(&mut self) {
        if let Ok(mut count) = self.0.admissions.lock() {
            *count -= 1;
            self.0.admissions_drained.notify_all();
        }
    }
}
struct Activity<'a> {
    service: &'a ComfyService,
    mutation: bool,
}
impl Drop for Activity<'_> {
    fn drop(&mut self) {
        if self.mutation {
            self.service.mutations.fetch_sub(1, Ordering::SeqCst);
        }
        if let Ok(mut activities) = self.service.activities.lock() {
            *activities -= 1;
            self.service.drained.notify_all();
        }
    }
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn deadline(expires_at: i64) -> Result<(), String> {
    if now() >= expires_at {
        Err("Comfy 请求已超时，未受理的提交不会继续。".into())
    } else {
        Ok(())
    }
}
impl ComfyService {
    pub fn new(store: Arc<Mutex<ComfyStore>>, host: Arc<dyn ComfyServiceHost>) -> Self {
        let project_id = store
            .lock()
            .map(|store| store.project_id.clone())
            .unwrap_or_default();
        Self {
            store,
            host,
            project_id,
            closed: AtomicBool::new(false),
            tail: Mutex::new(()),
            mutations: AtomicUsize::new(0),
            activities: Mutex::new(0),
            drained: Condvar::new(),
            queue_session: Mutex::new(None),
            admissions: Mutex::new(0),
            admissions_drained: Condvar::new(),
        }
    }
    fn storage(&self) -> Result<MutexGuard<'_, ComfyStore>, String> {
        self.store.lock().map_err(|_| "Comfy 存储锁不可用。".into())
    }
    fn activity(&self, mutation: bool) -> Result<Activity<'_>, String> {
        let mut active = self
            .activities
            .lock()
            .map_err(|_| "Comfy 活跃操作锁不可用。")?;
        *active += 1;
        if mutation {
            self.mutations.fetch_add(1, Ordering::SeqCst);
        }
        Ok(Activity {
            service: self,
            mutation,
        })
    }
    fn check(&self, project_id: &str) -> Result<(), String> {
        if self.closed.load(Ordering::SeqCst) || project_id != self.project_id {
            Err("Comfy 项目已关闭或身份冲突。".into())
        } else {
            Ok(())
        }
    }
    pub fn handle(
        &self,
        project_id: &str,
        request: &Value,
        actor: &Value,
        expires_at: Option<i64>,
    ) -> Result<Value, String> {
        let expires_at = expires_at.unwrap_or_else(|| now() + 30_000);
        let mutation = matches!(
            request["type"].as_str(),
            Some("apply_graph" | "restore_graph" | "queue_graph")
        );
        let _activity = self.activity(mutation)?;
        let _serial = if request["type"] == "stop_run" {
            None
        } else {
            Some(self.tail.lock().map_err(|_| "Comfy 操作队列锁不可用。")?)
        };
        deadline(expires_at)?;
        self.perform(project_id, request, actor, expires_at)
    }
    pub fn pending_mutations(&self) -> usize {
        self.mutations.load(Ordering::SeqCst)
    }
    pub fn native_queue(
        &self,
        project_id: &str,
        request: &Value,
        queue: &Value,
    ) -> Result<Value, String> {
        let expires_at = now() + 30_000;
        let _activity = self.activity(true)?;
        let _serial = self.tail.lock().map_err(|_| "Comfy 操作队列锁不可用。")?;
        self.run_queue(
            project_id,
            request,
            &json!({"kind":"user"}),
            queue,
            expires_at,
        )
    }
    pub fn admit(
        &self,
        session_id: &str,
        source: &Value,
        payload: &Value,
    ) -> Result<Value, String> {
        let _activity = self.activity(false)?;
        {
            let mut count = self
                .admissions
                .lock()
                .map_err(|_| "Comfy 提交队列锁不可用。")?;
            *count += 1;
        }
        let _admission = Admission(self);
        validation::validate_observation(source)?;
        validation::validate_prompt(payload)?;
        self.check(source["projectId"].as_str().unwrap())?;
        let session = self
            .queue_session
            .lock()
            .map_err(|_| "Comfy 提交会话锁不可用。")?
            .clone()
            .ok_or("Comfy 提交会话已失效或身份冲突。")?;
        let (index, request_id, expires_at, actor, request, queue) = {
            let mut session = session.lock().map_err(|_| "Comfy 提交会话锁不可用。")?;
            if session.id != session_id
                || session.busy
                || session.failed
                || session.index as f64 >= session.queue["batchCount"].as_f64().unwrap()
                || !same_observation(source, &session.request["expected"])
            {
                return Err("Comfy 提交会话已失效或身份冲突。".into());
            }
            deadline(session.expires_at)?;
            session.busy = true;
            let index = session.index;
            session.index += 1;
            let base = session.request["requestId"].as_str().unwrap();
            (
                index,
                if index == 0 {
                    base.to_string()
                } else {
                    format!("{base}:item:{index}")
                },
                session.expires_at,
                session.actor.clone(),
                session.request.clone(),
                session.queue.clone(),
            )
        };
        let mut staged = false;
        let mut result = (|| {
            if index != 0 {
                self.storage()?.begin_operation(
                    &request_id,
                    &hash(&javascript_json(
                        &json!({"request":request,"queue":queue,"index":index}),
                        false,
                    )),
                )?;
            }
            self.host.validate(payload)?;
            let submission = self
                .storage()?
                .stage_run(&request_id, source, payload, &actor)?;
            staged = true;
            deadline(expires_at)?;
            let response = self.host.submit(submission["payload"].clone())?;
            bounded(&response)?;
            let run = self
                .storage()?
                .finish_submission(&request_id, Some(&response))?;
            {
                let mut state = session.lock().map_err(|_| "Comfy 提交会话锁不可用。")?;
                if state.run.is_none() {
                    state.run = Some(run.clone());
                }
            }
            if response["status"] == 200
                && response["body"]["prompt_id"] != submission["run"]["promptId"]
            {
                return Err("Comfy 后端受理身份冲突。".into());
            }
            if response["status"] != 200 || run["status"] == "submission_unknown" {
                session
                    .lock()
                    .map_err(|_| "Comfy 提交会话锁不可用。")?
                    .failed = true;
            }
            Ok(response)
        })();
        if result.is_err() {
            if let Ok(mut state) = session.lock() {
                state.failed = true;
            }
            if staged {
                match self
                    .storage()
                    .and_then(|store| store.finish_submission(&request_id, None))
                {
                    Ok(run) => {
                        if let Ok(mut state) = session.lock() {
                            if state.run.is_none() {
                                state.run = Some(run);
                            }
                        }
                    }
                    Err(error) => result = Err(error),
                }
            }
        }
        if let Ok(mut state) = session.lock() {
            state.busy = false;
        }
        result
    }
    fn run_queue(
        &self,
        project_id: &str,
        request: &Value,
        actor: &Value,
        queue: &Value,
        expires_at: i64,
    ) -> Result<Value, String> {
        validate_request(request)?;
        validation::validate_native_queue(queue)?;
        self.check(project_id)?;
        deadline(expires_at)?;
        if !self.host.queue_available() {
            return Err("Comfy 操作尚未实现：queue_graph".into());
        }
        if request["expected"]["projectId"] != project_id {
            return Err("Comfy 画布身份冲突。".into());
        }
        let id = request["requestId"].as_str().unwrap();
        let operation = self.storage()?.begin_operation(
            id,
            &hash(&javascript_json(
                &json!({"request":request,"queue":queue}),
                false,
            )),
        )?;
        if operation["status"] == "committed" {
            let run = &operation["result"];
            return Ok(
                json!({"ok":!matches!(run["status"].as_str(),Some("failed"|"submission_unknown")),"run":run}),
            );
        }
        if self.storage()?.submission(id)?.is_some() {
            return Ok(json!({"ok":false,"run":self.storage()?.finish_submission(id,None)?}));
        }
        let before = self.host.graph(json!({"type":"read_graph"}))?;
        self.check(project_id)?;
        deadline(expires_at)?;
        validate_graph(&before, project_id, None)?;
        if !same_observation(&before["observation"], &request["expected"]) {
            return Err("Comfy 画布已变更，请重新读取后显式重试。".into());
        }
        let session = Arc::new(Mutex::new(QueueSession {
            id: crate::registration::id()?,
            expires_at,
            request: request.clone(),
            actor: actor.clone(),
            queue: queue.clone(),
            index: 0,
            busy: false,
            failed: false,
            run: None,
        }));
        *self
            .queue_session
            .lock()
            .map_err(|_| "Comfy 提交会话锁不可用。")? = Some(session.clone());
        let result = (|| {
            let session_id = session
                .lock()
                .map_err(|_| "Comfy 提交会话锁不可用。")?
                .id
                .clone();
            let ack = self.host.prepare(json!({"type":"native_queue","sessionId":session_id,"expiresAt":expires_at,"requestId":id,"expected":request["expected"],"queue":queue}))?;
            self.check(project_id)?;
            let state = session.lock().map_err(|_| "Comfy 提交会话锁不可用。")?;
            let mut result = json!({"ok":ack["ok"] == true && !state.failed});
            if let Some(run) = &state.run {
                result["run"] = run.clone();
            }
            Ok(result)
        })();
        session
            .lock()
            .map_err(|_| "Comfy 提交会话锁不可用。")?
            .failed = true;
        {
            let mut current = self
                .queue_session
                .lock()
                .map_err(|_| "Comfy 提交会话锁不可用。")?;
            if current
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &session))
            {
                *current = None;
            }
        }
        let mut pending = self
            .admissions
            .lock()
            .map_err(|_| "Comfy 提交队列锁不可用。")?;
        while *pending > 0 {
            pending = self
                .admissions_drained
                .wait(pending)
                .map_err(|_| "Comfy 提交队列锁不可用。")?;
        }
        result
    }
    fn perform(
        &self,
        project_id: &str,
        request: &Value,
        actor: &Value,
        expires_at: i64,
    ) -> Result<Value, String> {
        validate_request(request)?;
        self.check(project_id)?;
        let kind = request["type"].as_str().unwrap();
        if kind == "queue_graph" {
            let result = self.run_queue(
                project_id,
                request,
                actor,
                &json!({"number":0,"batchCount":1,"options":{}}),
                expires_at,
            )?;
            return result
                .get("run")
                .cloned()
                .ok_or_else(|| "Comfy 原生队列未提交。".into());
        }
        if kind == "read_graph" {
            let mut view = self.host.graph(request.clone())?;
            self.check(project_id)?;
            validate_graph(&view, project_id, None)?;
            view.as_object_mut().unwrap().shift_remove("recovery");
            let recovery = self.storage()?.recoverable_edits()?.iter().map(|edit| {
                let mut result = json!({"requestId":edit["requestId"],"beforeVersionId":edit["beforeVersionId"]});
                if let Some(id) = edit.get("recoveryRequestId") { result["recoveryRequestId"] = id.clone(); } result
            }).collect::<Vec<_>>();
            if !recovery.is_empty() {
                view["recovery"] = json!(recovery);
            }
            bounded(&view)?;
            return Ok(view);
        }
        if kind == "read_run" {
            let id = request["runId"].as_str().unwrap();
            if let Some(result) = self.host.read_run(id) {
                return result;
            }
            let run = self.storage()?.get_run(id)?.ok_or("Comfy 运行不存在。")?;
            return self.reconcile(run);
        }
        if kind == "stop_run" {
            if let Some(result) = self.host.stop_run(
                request["runId"].as_str().unwrap(),
                request["action"].as_str().unwrap(),
            ) {
                return result;
            }
        }
        if !["apply_graph", "restore_graph"].contains(&kind) {
            return Err(format!("Comfy 操作尚未实现：{kind}"));
        }
        if request["expected"]["projectId"] != project_id {
            return Err("Comfy 画布身份冲突。".into());
        }
        let id = request["requestId"].as_str().unwrap();
        let operation = self
            .storage()?
            .begin_operation(id, &hash(&javascript_json(request, false)))?;
        if operation["status"] == "committed" {
            return Ok(operation["result"].clone());
        }
        if operation["status"] == "recovered" {
            return Err("Comfy 原编辑已显式恢复，不能重复执行。".into());
        }
        if self
            .storage()?
            .recoverable_edits()?
            .iter()
            .any(|edit| edit["requestId"] == id)
        {
            return Err("Comfy 编辑结果需核对恢复记录，不能重复执行。".into());
        }
        let workflow = if kind == "restore_graph" {
            self.storage()?
                .read_version(request["versionId"].as_str().unwrap())?
        } else {
            request["workflow"].clone()
        };
        let apply = json!({"type":"apply_graph","requestId":id,"expected":request["expected"],"workflow":workflow});
        bounded(&apply)?;
        let before = self.host.graph(json!({"type":"read_graph"}))?;
        self.check(project_id)?;
        validate_graph(&before, project_id, None)?;
        if !same_observation(&before["observation"], &request["expected"]) {
            return Err("Comfy 画布已变更，请重新读取后显式重试。".into());
        }
        self.storage()?.stage_edit(
            id,
            &before,
            &workflow,
            if kind == "restore_graph" {
                request["recoveryRequestId"].as_str()
            } else {
                None
            },
        )?;
        let after = self.host.graph(apply)?;
        self.check(project_id)?;
        validate_graph(
            &after,
            project_id,
            before["observation"]["instanceId"].as_str(),
        )?;
        self.storage()?.finish_edit(id, &after)
    }
    fn reconcile(&self, run: Value) -> Result<Value, String> {
        let Some(prompt) = run["promptId"].as_str() else {
            return Ok(run);
        };
        if !self.host.queue_available()
            || !matches!(
                run["status"].as_str(),
                Some("submitting" | "submission_unknown" | "queued" | "running")
            )
        {
            return Ok(run);
        }
        let status = self.host.reconcile(prompt)?;
        self.check(run["observation"]["projectId"].as_str().unwrap())?;
        let Some(status) = status else { return Ok(run) };
        if status == "queued" && run["status"] == "running" {
            return Ok(run);
        }
        self.storage()?
            .update_run(run["id"].as_str().unwrap(), &json!({"status":status}))
    }
    pub fn close(&self) -> Result<(), String> {
        self.closed.store(true, Ordering::SeqCst);
        let mut activities = self
            .activities
            .lock()
            .map_err(|_| "Comfy 活跃操作锁不可用。")?;
        while *activities > 0 {
            activities = self
                .drained
                .wait(activities)
                .map_err(|_| "Comfy 活跃操作锁不可用。")?;
        }
        drop(activities);
        self.host.close_runs()?;
        self.storage()?.close()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs,
        path::{Path, PathBuf},
    };
    struct GraphHost {
        graph: Mutex<Value>,
        fail: Mutex<bool>,
    }
    impl ComfyServiceHost for GraphHost {
        fn graph(&self, request: Value) -> Result<Value, String> {
            let mut current = self.graph.lock().unwrap();
            if request["type"] == "apply_graph" {
                current["workflow"] = request["workflow"].clone();
                let revision: i64 = current["observation"]["revision"]
                    .as_str()
                    .unwrap()
                    .trim_start_matches("revision-")
                    .parse::<i64>()
                    .unwrap()
                    + 1;
                current["observation"]["revision"] = json!(format!("revision-{revision}"));
                if *self.fail.lock().unwrap() {
                    return Err("native load failed".into());
                }
            }
            let mut reply = current.clone();
            reply["recovery"] =
                json!([{"requestId":"guest-injection","beforeVersionId":"a".repeat(64)}]);
            Ok(reply)
        }
    }
    fn fixture() -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp")
            .join(format!(
                "comfy-service-{}",
                crate::registration::id().unwrap()
            ));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        path
    }
    fn initial() -> Value {
        json!({"observation":{"projectId":"comfy-oracle","instanceId":"instance","workflowId":"workflow","tabId":"tab","revision":"revision-1"},"workflow":{"10":0.0000001,"2":"二","nodes":[],"scale":1e21},"subgraphPath":[],"selectedNodeIds":[]})
    }
    #[test]
    fn comfy_service_edits_match_typescript_conflicts_recovery_deadlines_and_reopen() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-store-oracle.ts",
            "service-edits",
            &fixture(),
        );
        let store = Arc::new(Mutex::new(
            ComfyStore::open(
                expected["rustRoot"].as_str().unwrap(),
                expected["projectId"].as_str().unwrap(),
            )
            .unwrap(),
        ));
        let host = Arc::new(GraphHost {
            graph: Mutex::new(initial()),
            fail: Mutex::new(true),
        });
        let service = ComfyService::new(store.clone(), host.clone());
        for step in expected["steps"].as_array().unwrap() {
            let args = &step["args"];
            if step["call"] == "host" {
                *host.fail.lock().unwrap() = args[0]["fail"].as_bool().unwrap();
                continue;
            }
            let result = service.handle(
                args[0].as_str().unwrap(),
                &args[1],
                &args[2],
                args[3].as_i64(),
            );
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{step}");
            } else {
                assert_eq!(result.unwrap(), step["reply"], "{step}");
            }
            assert_eq!(service.pending_mutations(), 0);
        }
        let current = store.lock().unwrap();
        let requests = expected["steps"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|step| step["call"] == "handle")
            .map(|step| &step["args"][1])
            .filter(|request| {
                ["original", "restore"]
                    .iter()
                    .any(|id| request["requestId"] == *id)
            })
            .collect::<Vec<_>>();
        let receipts = ["original", "restore"]
            .iter()
            .map(|id| {
                let request = requests
                    .iter()
                    .find(|request| request["requestId"] == *id)
                    .unwrap();
                current
                    .begin_operation(
                        id,
                        &crate::comfy_store::hash(&mixcat_engine::store::javascript_json(
                            request, false,
                        )),
                    )
                    .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            json!({"edits":current.recoverable_edits().unwrap(),"versions":current.list_versions().unwrap(),"receipts":receipts}),
            expected["final"]
        );
        drop(current);
        service.close().unwrap();
        assert!(service
            .handle(
                "comfy-oracle",
                &json!({"type":"read_graph"}),
                &json!({"kind":"user"}),
                None
            )
            .unwrap_err()
            .contains("关闭"));
        let reopened =
            ComfyStore::open(expected["rustRoot"].as_str().unwrap(), "comfy-oracle").unwrap();
        assert!(reopened.recoverable_edits().unwrap().is_empty());
    }
    struct QueueHost {
        service: Mutex<std::sync::Weak<ComfyService>>,
        mode: Mutex<String>,
        observed: Mutex<Option<String>>,
        posts: AtomicUsize,
        preparations: AtomicUsize,
        rejections: Mutex<Vec<String>>,
    }
    fn payload() -> Value {
        json!({"client_id":"native-client","prompt":{"1":{"class_type":"EmptyImage","inputs":{"width":16,"height":16}}},"extra_data":{"comfy_usage_source":"comfyui-frontend","extra_pnginfo":{"workflow":{"nodes":[{"id":1,"type":"PreviewImage"}]}}}})
    }
    impl ComfyServiceHost for QueueHost {
        fn graph(&self, _request: Value) -> Result<Value, String> {
            Ok(initial())
        }
        fn queue_available(&self) -> bool {
            true
        }
        fn prepare(&self, request: Value) -> Result<Value, String> {
            self.preparations.fetch_add(1, Ordering::SeqCst);
            let service = self.service.lock().unwrap().upgrade().unwrap();
            let source = initial()["observation"].clone();
            let mut foreign = source.clone();
            foreign["instanceId"] = json!("other");
            for (id, source) in [
                ("invalid-session", source.clone()),
                (request["sessionId"].as_str().unwrap(), foreign),
            ] {
                let result = service.admit(id, &source, &payload());
                self.rejections.lock().unwrap().push(result.unwrap_err());
            }
            let mut body = payload();
            body["number"] = request["queue"]["number"].clone();
            for _ in 0..request["queue"]["batchCount"].as_u64().unwrap() {
                if service
                    .admit(request["sessionId"].as_str().unwrap(), &source, &body)
                    .is_err()
                {
                    return Ok(json!({"ok":false}));
                }
            }
            Ok(json!({"ok":true}))
        }
        fn submit(&self, body: Value) -> Result<Value, String> {
            self.posts.fetch_add(1, Ordering::SeqCst);
            if *self.mode.lock().unwrap() == "lost" {
                return Err("acceptance response lost".into());
            }
            Ok(
                json!({"status":200,"body":{"prompt_id":body["prompt_id"],"number":1,"node_errors":{}}}),
            )
        }
        fn reconcile(&self, _prompt_id: &str) -> Result<Option<String>, String> {
            Ok(self.observed.lock().unwrap().clone())
        }
    }
    fn queue_host() -> Arc<QueueHost> {
        Arc::new(QueueHost {
            service: Mutex::new(std::sync::Weak::new()),
            mode: Mutex::new("accepted".into()),
            observed: Mutex::new(None),
            posts: AtomicUsize::new(0),
            preparations: AtomicUsize::new(0),
            rejections: Mutex::new(Vec::new()),
        })
    }
    fn remap(value: &Value, ids: &std::collections::HashMap<String, String>) -> Value {
        match value {
            Value::String(text) => ids
                .get(text)
                .map(|text| json!(text))
                .unwrap_or_else(|| value.clone()),
            Value::Array(values) => {
                Value::Array(values.iter().map(|value| remap(value, ids)).collect())
            }
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .map(|(key, value)| (key.clone(), remap(value, ids)))
                    .collect(),
            ),
            _ => value.clone(),
        }
    }
    fn bind_ids(
        expected: &Value,
        actual: &Value,
        ids: &mut std::collections::HashMap<String, String>,
    ) {
        match expected {
            Value::String(text)
                if text.len() == 36 && text.bytes().filter(|byte| *byte == b'-').count() == 4 =>
            {
                if let Some(actual) = actual.as_str() {
                    if let Some(previous) = ids.get(text) {
                        assert_eq!(previous, actual, "A replay changed a durable identity");
                    } else {
                        ids.insert(text.clone(), actual.into());
                    }
                }
            }
            Value::Array(values) => {
                for (index, value) in values.iter().enumerate() {
                    bind_ids(value, &actual[index], ids);
                }
            }
            Value::Object(fields) => {
                for (key, value) in fields {
                    bind_ids(value, &actual[key], ids);
                }
            }
            _ => {}
        }
    }
    #[test]
    fn comfy_service_queue_matches_typescript_admission_batch_replay_uncertainty_and_reopen() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-store-oracle.ts",
            "service-queue",
            &fixture(),
        );
        let root = Path::new(expected["rustRoot"].as_str().unwrap());
        let store = Arc::new(Mutex::new(ComfyStore::open(root, "comfy-oracle").unwrap()));
        let host = queue_host();
        let service = Arc::new(ComfyService::new(store.clone(), host.clone()));
        *host.service.lock().unwrap() = Arc::downgrade(&service);
        let mut ids = std::collections::HashMap::new();
        for step in expected["steps"].as_array().unwrap() {
            let args = remap(&step["args"], &ids);
            let result = match step["call"].as_str().unwrap() {
                "observed" => {
                    *host.observed.lock().unwrap() = args[0].as_str().map(str::to_string);
                    continue;
                }
                "responseMode" => {
                    *host.mode.lock().unwrap() = args[0].as_str().unwrap().into();
                    continue;
                }
                "nativeQueue" => {
                    service.native_queue(args[0].as_str().unwrap(), &args[1], &args[2])
                }
                "handle" => service.handle(args[0].as_str().unwrap(), &args[1], &args[2], None),
                _ => panic!("Unexpected step {step}"),
            };
            if let Some(error) = step["error"].as_str() {
                assert_eq!(result.unwrap_err(), error, "{step}");
            } else {
                let actual = result.unwrap();
                bind_ids(&step["reply"], &actual, &mut ids);
                assert_eq!(actual, remap(&step["reply"], &ids), "{step}");
            }
        }
        let current = store.lock().unwrap();
        let runs = current.list_runs(None, 25).unwrap();
        let submissions = runs["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|run| {
                current
                    .submission(run["requestId"].as_str().unwrap())
                    .unwrap()
            })
            .collect::<Vec<_>>();
        let actual = json!({"runs":runs,"submissions":submissions});
        bind_ids(&expected["final"], &actual, &mut ids);
        assert_eq!(actual, remap(&expected["final"], &ids));
        assert_eq!(
            json!({"posts":host.posts.load(Ordering::SeqCst),"preparations":host.preparations.load(Ordering::SeqCst),"admissionRejections":*host.rejections.lock().unwrap()}),
            expected["stats"]
        );
        drop(current);
        service.close().unwrap();
        let store = Arc::new(Mutex::new(ComfyStore::open(root, "comfy-oracle").unwrap()));
        let host = queue_host();
        let service = Arc::new(ComfyService::new(store, host.clone()));
        *host.service.lock().unwrap() = Arc::downgrade(&service);
        for replay in expected["replays"].as_array().unwrap() {
            assert_eq!(
                service
                    .handle(
                        "comfy-oracle",
                        &replay["request"],
                        &json!({"kind":"user"}),
                        None
                    )
                    .unwrap(),
                remap(&replay["reply"], &ids)
            );
        }
        assert_eq!(host.posts.load(Ordering::SeqCst), 0);
        assert_eq!(host.preparations.load(Ordering::SeqCst), 0);
        service.close().unwrap();
    }
    struct BlockingGraphHost {
        store: Arc<Mutex<ComfyStore>>,
        entered: std::sync::mpsc::Sender<()>,
        gate: Arc<(Mutex<bool>, Condvar)>,
        preparations: AtomicUsize,
    }
    impl ComfyServiceHost for BlockingGraphHost {
        fn graph(&self, _request: Value) -> Result<Value, String> {
            self.entered.send(()).unwrap();
            let (lock, condition) = &*self.gate;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = condition.wait(released).unwrap();
            }
            Ok(initial())
        }
        fn queue_available(&self) -> bool {
            true
        }
        fn prepare(&self, _request: Value) -> Result<Value, String> {
            self.preparations.fetch_add(1, Ordering::SeqCst);
            Err("Unexpected prepare".into())
        }
        fn stop_run(&self, id: &str, _action: &str) -> Option<Result<Value, String>> {
            Some(
                self.store
                    .lock()
                    .unwrap()
                    .update_run(id, &json!({"waiting":false})),
            )
        }
    }
    fn release(gate: &Arc<(Mutex<bool>, Condvar)>) {
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
    }
    #[test]
    fn accepted_run_controls_bypass_blocked_graph_mutations_and_close_waits_for_them() {
        let root = fixture();
        let store = Arc::new(Mutex::new(ComfyStore::open(&root, "comfy-oracle").unwrap()));
        {
            let store = store.lock().unwrap();
            store.begin_operation("control", "control").unwrap();
            store.create_run(&json!({"requestId":"control","observation":initial()["observation"],"id":"control-run"})).unwrap();
        }
        let (entered, waiting) = std::sync::mpsc::channel();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let host = Arc::new(BlockingGraphHost {
            store: store.clone(),
            entered,
            gate: gate.clone(),
            preparations: AtomicUsize::new(0),
        });
        let service = Arc::new(ComfyService::new(store, host));
        let task = {
            let service = service.clone();
            std::thread::spawn(move || {
                service.handle("comfy-oracle",&json!({"type":"apply_graph","requestId":"edit","expected":initial()["observation"],"workflow":{"nodes":[1]}}),&json!({"kind":"user"}),None)
            })
        };
        waiting
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        assert_eq!(service.pending_mutations(), 1);
        let (finished, done) = std::sync::mpsc::channel();
        let control = {
            let service = service.clone();
            std::thread::spawn(move || {
                finished
                    .send(service.handle(
                        "comfy-oracle",
                        &json!({"type":"stop_run","runId":"control-run","action":"stop_waiting"}),
                        &json!({"kind":"user"}),
                        None,
                    ))
                    .unwrap();
            })
        };
        let result = done.recv_timeout(std::time::Duration::from_secs(5));
        if result.is_err() {
            release(&gate);
        }
        assert_eq!(result.unwrap().unwrap()["waiting"], false);
        control.join().unwrap();
        let (finished, done) = std::sync::mpsc::channel();
        let closing = {
            let service = service.clone();
            std::thread::spawn(move || {
                finished.send(service.close()).unwrap();
            })
        };
        assert!(matches!(
            done.recv_timeout(std::time::Duration::from_millis(50)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        release(&gate);
        assert!(task.join().unwrap().unwrap_err().contains("关闭"));
        done.recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
            .unwrap();
        closing.join().unwrap();
        let reopened = ComfyStore::open(&root, "comfy-oracle").unwrap();
        assert_eq!(
            reopened.get_run("control-run").unwrap().unwrap()["waiting"],
            false
        );
    }
    #[test]
    fn an_expired_queue_waiting_behind_a_graph_read_never_reaches_native_preparation() {
        let root = fixture();
        let store = Arc::new(Mutex::new(ComfyStore::open(&root, "comfy-oracle").unwrap()));
        let (entered, waiting) = std::sync::mpsc::channel();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let host = Arc::new(BlockingGraphHost {
            store: store.clone(),
            entered,
            gate: gate.clone(),
            preparations: AtomicUsize::new(0),
        });
        let service = Arc::new(ComfyService::new(store.clone(), host.clone()));
        let read = {
            let service = service.clone();
            std::thread::spawn(move || {
                service.handle(
                    "comfy-oracle",
                    &json!({"type":"read_graph"}),
                    &json!({"kind":"user"}),
                    None,
                )
            })
        };
        waiting
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let expires_at = now() + 50;
        let queued = {
            let service = service.clone();
            std::thread::spawn(move || {
                service.handle("comfy-oracle",&json!({"type":"queue_graph","requestId":"expired","expected":initial()["observation"]}),&json!({"kind":"user"}),Some(expires_at))
            })
        };
        std::thread::sleep(std::time::Duration::from_millis(75));
        release(&gate);
        read.join().unwrap().unwrap();
        assert_eq!(
            queued.join().unwrap().unwrap_err(),
            "Comfy 请求已超时，未受理的提交不会继续。"
        );
        assert_eq!(host.preparations.load(Ordering::SeqCst), 0);
        assert_eq!(
            store.lock().unwrap().list_runs(None, 25).unwrap()["runs"],
            json!([])
        );
        assert_eq!(service.pending_mutations(), 0);
        service.close().unwrap();
    }
    struct LostPrepareHost {
        service: Mutex<std::sync::Weak<ComfyService>>,
        gate: Arc<(Mutex<bool>, Condvar)>,
        submitted: std::sync::mpsc::Sender<()>,
        entered: Mutex<std::sync::mpsc::Receiver<()>>,
        failed: std::sync::mpsc::Sender<()>,
        admission: Mutex<Option<std::thread::JoinHandle<Result<Value, String>>>>,
    }
    impl ComfyServiceHost for LostPrepareHost {
        fn graph(&self, _request: Value) -> Result<Value, String> {
            Ok(initial())
        }
        fn queue_available(&self) -> bool {
            true
        }
        fn prepare(&self, request: Value) -> Result<Value, String> {
            let service = self.service.lock().unwrap().upgrade().unwrap();
            *self.admission.lock().unwrap() = Some(std::thread::spawn(move || {
                service.admit(
                    request["sessionId"].as_str().unwrap(),
                    &initial()["observation"],
                    &payload(),
                )
            }));
            self.entered
                .lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            self.failed.send(()).unwrap();
            Err("renderer lost".into())
        }
        fn submit(&self, payload: Value) -> Result<Value, String> {
            self.submitted.send(()).unwrap();
            let (lock, condition) = &*self.gate;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = condition.wait(released).unwrap();
            }
            Ok(json!({"status":200,"body":{"prompt_id":payload["prompt_id"],"node_errors":{}}}))
        }
    }
    #[test]
    fn prepare_failure_and_close_wait_for_an_already_admitted_submission_to_persist() {
        let root = fixture();
        let store = Arc::new(Mutex::new(ComfyStore::open(&root, "comfy-oracle").unwrap()));
        let (submitted, entered) = std::sync::mpsc::channel();
        let (failed, failed_prepare) = std::sync::mpsc::channel();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let host = Arc::new(LostPrepareHost {
            service: Mutex::new(std::sync::Weak::new()),
            gate: gate.clone(),
            submitted,
            entered: Mutex::new(entered),
            failed,
            admission: Mutex::new(None),
        });
        let service = Arc::new(ComfyService::new(store, host.clone()));
        *host.service.lock().unwrap() = Arc::downgrade(&service);
        let (finished, done) = std::sync::mpsc::channel();
        let queued = {
            let service = service.clone();
            std::thread::spawn(move || {
                finished.send(service.handle("comfy-oracle",&json!({"type":"queue_graph","requestId":"queue","expected":initial()["observation"]}),&json!({"kind":"user"}),None)).unwrap();
            })
        };
        failed_prepare
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        assert!(matches!(
            done.recv_timeout(std::time::Duration::from_millis(50)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        let (closed, closed_result) = std::sync::mpsc::channel();
        let closing = {
            let service = service.clone();
            std::thread::spawn(move || {
                closed.send(service.close()).unwrap();
            })
        };
        assert!(matches!(
            closed_result.recv_timeout(std::time::Duration::from_millis(50)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        release(&gate);
        assert_eq!(
            done.recv_timeout(std::time::Duration::from_secs(5))
                .unwrap()
                .unwrap_err(),
            "renderer lost"
        );
        queued.join().unwrap();
        assert_eq!(
            host.admission
                .lock()
                .unwrap()
                .take()
                .unwrap()
                .join()
                .unwrap()
                .unwrap()["status"],
            200
        );
        closed_result
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
            .unwrap();
        closing.join().unwrap();
        let reopened = ComfyStore::open(root, "comfy-oracle").unwrap();
        let saved = reopened.submission("queue").unwrap().unwrap();
        assert_eq!(saved["run"]["status"], "queued");
        assert_eq!(
            saved["response"]["body"]["prompt_id"],
            saved["run"]["promptId"]
        );
    }
}
