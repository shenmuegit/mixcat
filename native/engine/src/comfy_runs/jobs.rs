use super::*;
use std::time::Duration;

#[derive(Default)]
pub(super) struct Timer {
    cancelled: Mutex<bool>,
    changed: Condvar,
}
impl Timer {
    pub(super) fn cancel(&self) {
        *self.cancelled.lock().unwrap() = true;
        self.changed.notify_all();
    }
    fn wait(&self, delay: u64) -> bool {
        let (cancelled, _) = self
            .changed
            .wait_timeout_while(
                self.cancelled.lock().unwrap(),
                Duration::from_millis(delay),
                |cancelled| !*cancelled,
            )
            .unwrap();
        !*cancelled
    }
}
enum Failure {
    Storage,
    Provider(Value),
}
impl From<String> for Failure {
    fn from(_: String) -> Self {
        Self::Storage
    }
}

fn has_sources(job: &Value) -> bool {
    job["sources"]
        .as_array()
        .is_some_and(|sources| !sources.is_empty())
}
fn has_remote(job: &Value) -> bool {
    job["remote"].is_object()
}
fn age(job: &Value) -> u64 {
    now().saturating_sub(job["createdAt"].as_u64().unwrap_or(0))
}

impl ComfyRuns {
    fn credential(
        &self,
        job: &Value,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Failure> {
        self.host
            .with_credential(
                text(&job["input"]["connectionId"]),
                job["input"]["connectionRevision"].as_u64().unwrap_or(0),
                action,
            )
            .map_err(Failure::Provider)
    }
    pub(super) fn cancel_timer(&self, id: &str) {
        if let Some(timer) = self.state.lock().unwrap().timers.remove(id) {
            timer.cancel();
        }
    }
    pub(super) fn schedule(self: &Arc<Self>, id: &str, delay: u64) -> Result<(), String> {
        let timer = Arc::new(Timer::default());
        {
            let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
            if state.closed || state.pending_jobs.contains_key(id) {
                return Ok(());
            }
            if let Some(previous) = state.timers.insert(id.into(), timer.clone()) {
                previous.cancel();
            }
        }
        let weak = Arc::downgrade(self);
        let id = id.to_string();
        thread::spawn(move || {
            if !timer.wait(delay) {
                return;
            }
            if let Some(runs) = weak.upgrade() {
                let mut state = runs.state.lock().unwrap();
                if state.closed
                    || !state
                        .timers
                        .get(&id)
                        .is_some_and(|current| Arc::ptr_eq(current, &timer))
                {
                    return;
                }
                state.timers.remove(&id);
                drop(state);
                let _ = runs.launch_job(&id);
            }
        });
        Ok(())
    }
    fn launch_job(self: &Arc<Self>, id: &str) -> Result<Option<Arc<Work>>, String> {
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if let Some(work) = state.active.get(id) {
            return Ok(Some(work.clone()));
        }
        if state.closed
            || state.pending_jobs.contains_key(id)
            || state.cancellations.contains_key(id)
        {
            return Ok(None);
        }
        if let Some(timer) = state.timers.remove(id) {
            timer.cancel();
        }
        let work = Arc::new(Work::default());
        state.active.insert(id.into(), work.clone());
        drop(state);
        self.spawn_job(id.into(), work.clone(), false);
        Ok(Some(work))
    }
    pub(super) fn execute(&self, id: &str, create: bool) -> Result<(), String> {
        let mut job = self.get_job(id)?;
        if !create && job["nextPollAt"].as_u64().unwrap_or(0) > now() {
            return Ok(());
        }
        match self.execute_provider(&mut job, create) {
            Ok(()) => Ok(()),
            Err(Failure::Storage) => Err(PERSISTENCE.into()),
            Err(Failure::Provider(failure)) => {
                let failure = if failure.is_object() {
                    failure
                } else {
                    json!({"code":"network_error","outcome":if create{"submission_unknown"}else{"remote_task_retained"},"message":"Provider operation could not be completed."})
                };
                let retry_query = has_remote(&job) && !has_sources(&job) && age(&job) < 86_400_000;
                let mut patch = json!({"failure":failure,"status":if retry_query{"remote_running"}else if has_sources(&job)||has_remote(&job){"needs_reconciliation"}else if failure["outcome"]=="submission_unknown"{"submission_unknown"}else if matches!(failure["outcome"].as_str(),Some("rejected"|"not_submitted")){"failed"}else{"needs_reconciliation"}});
                if retry_query || has_sources(&job) {
                    patch["nextPollAt"] = json!(
                        now()
                            + (failure["retryAfterSeconds"]
                                .as_f64()
                                .unwrap_or(5.0)
                                .clamp(5.0, 60.0)
                                * 1000.0) as u64
                    );
                }
                self.save_job(id, &patch)?;
                Ok(())
            }
        }
    }
    fn execute_provider(&self, job: &mut Value, create: bool) -> Result<(), Failure> {
        let id = text(&job["id"]).to_string();
        let input = job["input"].clone();
        if create && input["kind"] == "text" {
            let mut request = input["parameters"].clone();
            request["model"] = input["model"].clone();
            request["messages"] = json!([{"role":"user","content":input["prompt"]}]);
            let response = self.credential(job, &mut |connection| {
                self.providers.generate_text(connection, &request)
            })?;
            *job = self.save_job(&id, &json!({"status":"succeeded","text":response}))?;
        }
        if create && input["kind"] == "image" {
            let mut request = input["parameters"].clone();
            request["model"] = input["model"].clone();
            request["prompt"] = input["prompt"].clone();
            if let Some(references) = input.get("references") {
                request["references"] = references.clone();
            }
            let response = self.credential(job, &mut |connection| {
                self.providers.generate_image(connection, &request)
            })?;
            let failures = response["failures"].as_array().cloned().unwrap_or_default();
            let uncertain = failures
                .iter()
                .any(|failure| failure["outcome"] == "submission_unknown");
            let failure = failures
                .iter()
                .find(|failure| failure["outcome"] == "submission_unknown")
                .or_else(|| failures.first())
                .cloned()
                .unwrap_or(Value::Null);
            let sources = response["sources"].as_array().cloned().unwrap_or_default();
            *job=self.save_job(&id,&json!({"sources":sources,"failure":failure,"submissionUncertain":uncertain,"status":if !sources.is_empty(){"downloading"}else if uncertain{"submission_unknown"}else{"failed"}}))?;
        }
        if create && input["kind"] == "video" {
            let mut request = input["parameters"].clone();
            request["model"] = input["model"].clone();
            request["prompt"] = input["prompt"].clone();
            request["mode"] = input["mode"].clone();
            if input["mode"] != "text" {
                request["images"] = input
                    .get("references")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
            }
            let remote = self.credential(job, &mut |connection| {
                self.providers.submit_video(connection, &request)
            })?;
            *job = self.save_job(
                &id,
                &json!({"remote":remote,"status":"remote_running","nextPollAt":now()+5000}),
            )?;
            return Ok(());
        }
        if !create
            && has_remote(job)
            && (!has_sources(job) || job["failure"]["outcome"] == "output_source_retained")
        {
            if job["nextPollAt"].as_u64().unwrap_or(0) > now() {
                return Ok(());
            }
            if age(job) >= 86_400_000 && job["status"] != "needs_reconciliation" {
                *job = self.save_job(&id, &json!({"status":"needs_reconciliation"}))?;
                return Ok(());
            }
            let state = self.credential(job, &mut |connection| {
                self.providers.query_video(connection, &job["remote"])
            })?;
            let mut patch = json!({"rawStatus":state.get("rawStatus").cloned().unwrap_or(Value::Null),"failure":state.get("error").cloned().unwrap_or(Value::Null),"nextPollAt":now()+5000,"status":match text(&state["status"]){"succeeded"=>"downloading","failed"|"expired"=>"failed","cancelled"=>"cancelled","unknown"=>"needs_reconciliation",_=>"remote_running"}});
            if let Some(sources) = state.get("sources") {
                patch["sources"] = sources.clone();
            }
            *job = self.save_job(&id, &patch)?;
            if state["status"] == "succeeded"
                && !state["sources"]
                    .as_array()
                    .is_some_and(|sources| !sources.is_empty())
            {
                *job = self.save_job(&id, &json!({"status":"needs_reconciliation"}))?;
            }
        }
        if has_sources(job) {
            let sources = job["sources"].as_array().unwrap().clone();
            let completed = job["assets"].as_array().map_or(0, Vec::len);
            for source in sources.iter().skip(completed) {
                if self.state.lock().map_err(|_| Failure::Storage)?.closed {
                    return Ok(());
                }
                let asset = self.credential(job, &mut |connection| {
                    self.providers.materialize(connection, source)
                })?;
                let mut assets = job["assets"].as_array().cloned().unwrap_or_default();
                assets.push(asset);
                *job = self.save_job(&id, &json!({"assets":assets}))?;
            }
            let mut patch = json!({"status":if job["submissionUncertain"]==true{"submission_unknown"}else{"succeeded"}});
            if job["failure"]["outcome"] == "output_source_retained" {
                patch["failure"] = Value::Null;
            }
            *job = self.save_job(&id, &patch)?;
        }
        Ok(())
    }
    pub fn read(self: &Arc<Self>, id: &str) -> Result<Value, String> {
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if let Some(work) = state.reads.get(id).cloned() {
            drop(state);
            return work.wait();
        }
        let work = Arc::new(Work::default());
        state.reads.insert(id.into(), work.clone());
        drop(state);
        let result = self.read_once(id);
        self.state.lock().unwrap().reads.remove(id);
        work.finish(result.clone());
        result
    }
    fn read_once(self: &Arc<Self>, id: &str) -> Result<Value, String> {
        self.persist_jobs()?;
        let jobs = {
            let store = self.store.lock().map_err(|_| PERSISTENCE)?;
            store.get_run(id)?.ok_or("Comfy run not found.")?;
            store.provider_jobs(Some(id))?
        };
        let mut work = Vec::new();
        for job in jobs {
            if !terminal(&job["status"])
                && job["cancelOutcome"] != "record_deleted"
                && (has_remote(&job) || has_sources(&job))
                && job["nextPollAt"].as_u64().unwrap_or(0) <= now()
            {
                if let Some(active) = self.launch_job(text(&job["id"]))? {
                    work.push(active);
                }
            }
        }
        for work in work {
            work.wait()?;
        }
        self.read_native(id)
    }
    pub fn recover(self: &Arc<Self>) -> Result<(), String> {
        let runs = self.store.lock().map_err(|_| PERSISTENCE)?.active_runs()?;
        for run in runs {
            self.store.lock().map_err(|_|PERSISTENCE)?.update_run(text(&run["id"]),&json!({"waiting":false,"status":if matches!(run["status"].as_str(),Some("submitting"|"submission_unknown")){"submission_unknown"}else{"needs_reconciliation"}}))?;
        }
        let jobs = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .provider_jobs(None)?;
        for job in jobs {
            if terminal(&job["status"])
                || job["cancelOutcome"] == "record_deleted"
                || (!has_remote(&job) && !has_sources(&job))
            {
                continue;
            }
            self.save_job(text(&job["id"]), &json!({"waiting":false}))?;
            self.schedule(
                text(&job["id"]),
                job["nextPollAt"]
                    .as_u64()
                    .unwrap_or(0)
                    .saturating_sub(now()),
            )?;
        }
        Ok(())
    }
    pub(super) fn cancel_job(&self, id: &str) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if let Some(work) = state.cancellations.get(id).cloned() {
            drop(state);
            return work.wait().map(|_| ());
        }
        let work = Arc::new(Work::default());
        state.cancellations.insert(id.into(), work.clone());
        drop(state);
        let result = self.perform_cancel(id);
        self.state.lock().unwrap().cancellations.remove(id);
        work.finish(result.clone().map(|_| Value::Null));
        result
    }
    fn perform_cancel(&self, id: &str) -> Result<(), String> {
        let mut job = self.get_job(id)?;
        if terminal(&job["status"]) {
            return Ok(());
        }
        self.save_job(
            id,
            &json!({"status":"cancel_requested","cancelRequestedAt":now()}),
        )?;
        let active = self
            .state
            .lock()
            .map_err(|_| PERSISTENCE)?
            .active
            .get(id)
            .cloned();
        if let Some(active) = active {
            active.wait()?;
        }
        job = self.get_job(id)?;
        if !has_remote(&job) || terminal(&job["status"]) {
            if !terminal(&job["status"]) {
                self.save_job(
                    id,
                    &json!({"status":"submission_unknown","cancelOutcome":"unknown"}),
                )?;
            }
            return Ok(());
        }
        self.save_job(id, &json!({"status":"cancel_requested"}))?;
        match self.credential(&job, &mut |connection| {
            self.providers.cancel_video(connection, &job["remote"])
        }) {
            Ok(result) => {
                let mut patch = json!({"cancelOutcome":result["outcome"],"failure":result.get("error").cloned().unwrap_or(Value::Null),"status":if result["outcome"]=="cancelled"{"cancelled"}else if result["outcome"]!="not_cancellable"{"needs_reconciliation"}else{match text(&result["state"]["status"]){"failed"|"expired"=>"failed","succeeded"=>"downloading",_=>"remote_running"}}});
                if let Some(state) = result.get("state") {
                    patch["rawStatus"] = state.get("rawStatus").cloned().unwrap_or(Value::Null);
                    if let Some(sources) = state.get("sources") {
                        patch["sources"] = sources.clone();
                    }
                }
                self.save_job(id, &patch)?;
            }
            Err(Failure::Provider(failure)) => {
                self.save_job(id,&json!({"status":"needs_reconciliation","cancelOutcome":"unknown","failure":failure}))?;
            }
            Err(Failure::Storage) => return Err(PERSISTENCE.into()),
        }
        Ok(())
    }
    pub fn stop_job(self: &Arc<Self>, id: &str, action: &str) -> Result<Value, String> {
        self.control(|| {
            if !["stop_waiting", "cancel_remote"].contains(&action) {
                return Err("Invalid stop action.".into());
            }
            let job = self.get_job(id)?;
            self.perform_stop(text(&job["runId"]), "stop_waiting")?;
            if action == "cancel_remote" {
                self.cancel_job(id)?;
            }
            self.job(id)
        })
    }
}
