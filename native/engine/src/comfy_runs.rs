use crate::{comfy_providers::ComfyProviders, comfy_store::ComfyStore};
use mixcat_engine::store::javascript_json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Condvar, Mutex},
    thread,
};

const PERSISTENCE: &str = "Comfy 已受理状态尚未持久保存，请修复存储后重试关闭。";
mod jobs;
mod native;
fn terminal(status: &Value) -> bool {
    matches!(status.as_str(), Some("succeeded" | "failed" | "cancelled"))
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn merge(target: &mut Value, patch: &Value) {
    if let Some(patch) = patch.as_object() {
        for (key, value) in patch {
            if value.is_null() {
                target.as_object_mut().unwrap().shift_remove(key);
            } else {
                target[key] = value.clone();
            }
        }
    }
}

#[derive(Default)]
struct Work {
    result: Mutex<Option<Result<Value, String>>>,
    changed: Condvar,
}
impl Work {
    fn finish(&self, result: Result<Value, String>) {
        *self.result.lock().unwrap() = Some(result);
        self.changed.notify_all();
    }
    fn wait(&self) -> Result<Value, String> {
        let mut result = self.result.lock().unwrap();
        while result.is_none() {
            result = self.changed.wait(result).unwrap();
        }
        result.as_ref().unwrap().clone()
    }
}
#[derive(Default)]
struct State {
    closed: bool,
    active: HashMap<String, Arc<Work>>,
    cancellations: HashMap<String, Arc<Work>>,
    timers: HashMap<String, Arc<jobs::Timer>>,
    controls: HashMap<String, Arc<Work>>,
    reads: HashMap<String, Arc<Work>>,
    native_reads: HashMap<String, Arc<Work>>,
    pending_jobs: HashMap<String, Value>,
    pending_native: HashMap<String, Arc<Mutex<native::Outcome>>>,
    refresh_offset: usize,
}

pub trait RunHost: Send + Sync {
    fn profiles(&self) -> Result<Value, String>;
    fn with_credential(
        &self,
        id: &str,
        revision: u64,
        action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
    ) -> Result<Value, Value>;
    fn native_queue(
        &self,
        expected: &Value,
        request_id: &str,
        actor: &Value,
    ) -> Result<Value, String>;
    fn native_inspect(&self, _prompt_id: &str) -> Result<Value, String> {
        Ok(serde_json::json!({}))
    }
    fn native_stop(&self, _prompt_id: &str) -> Result<Value, String> {
        Ok(Value::Null)
    }
    fn native_data(&self) -> Option<String> {
        None
    }
}

pub struct ComfyRuns {
    pub store: Arc<Mutex<ComfyStore>>,
    host: Arc<dyn RunHost>,
    providers: ComfyProviders,
    root: PathBuf,
    state: Mutex<State>,
}

impl ComfyRuns {
    pub fn new(store: Arc<Mutex<ComfyStore>>, host: Arc<dyn RunHost>) -> Result<Arc<Self>, String> {
        let root = store.lock().map_err(|_| PERSISTENCE)?.root.clone();
        let providers = ComfyProviders::new(&root).map_err(|_| "Provider storage unavailable.")?;
        let runs = Arc::new(Self {
            store,
            host,
            providers,
            root,
            state: Mutex::new(State::default()),
        });
        let jobs = runs
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .provider_jobs(None)?;
        for job in jobs {
            if job["status"] == "submitting" {
                runs.save_job(text(&job["id"]), &json!({"status":"submission_unknown"}))?;
            }
        }
        Ok(runs)
    }
    pub fn connections(&self) -> Result<Value, String> {
        let profiles = self.host.profiles()?;
        Ok(Value::Array(profiles.as_array().ok_or("Provider profiles unavailable.")?.iter().map(|profile|json!({"id":profile["id"],"name":profile["name"],"revision":profile["revision"],"models":profile["models"],"protocol":profile["protocol"]})).collect()))
    }
    pub fn queue(
        &self,
        expected: &Value,
        request_id: &str,
        actor: &Value,
    ) -> Result<Value, String> {
        self.host.native_queue(expected, request_id, actor)
    }
    pub fn validate_prompt(&self, payload: &Value) -> Result<(), String> {
        let profiles = self.host.profiles()?;
        if let Some(prompt) = payload["prompt"].as_object() {
            for node in prompt.values() {
                if matches!(
                    node["class_type"].as_str(),
                    Some("MixcatAPIText" | "MixcatAPIImage" | "MixcatAPIVideo")
                ) && !profiles
                    .as_array()
                    .unwrap_or(&vec![])
                    .iter()
                    .any(|profile| {
                        node["inputs"]["connection"]
                            == format!("{}@{}", text(&profile["id"]), profile["revision"])
                    })
                {
                    return Err("Provider connection revision unavailable.".into());
                }
            }
        }
        Ok(())
    }
    pub fn assert_mutable(&self, id: &str, revision: u64) -> Result<(), String> {
        let store = self.store.lock().map_err(|_| PERSISTENCE)?;
        if store.provider_jobs(None)?.iter().any(|job| {
            job["input"]["connectionId"] == id
                && job["input"]["connectionRevision"] == revision
                && !terminal(&job["status"])
        }) {
            return Err("供应商连接仍被持久任务引用，不能修改或移除。".into());
        }
        let connection = format!("{id}@{revision}");
        for run in store.active_runs()? {
            if run["waiting"] == false {
                continue;
            }
            if let Some(submission) = store.submission(text(&run["requestId"]))? {
                if submission["payload"]["prompt"]
                    .as_object()
                    .is_some_and(|prompt| {
                        prompt.values().any(|node| {
                            matches!(
                                node["class_type"].as_str(),
                                Some("MixcatAPIText" | "MixcatAPIImage" | "MixcatAPIVideo")
                            ) && node["inputs"]["connection"] == connection
                        })
                    })
                {
                    return Err("供应商连接仍被已受理运行引用，不能修改或移除。".into());
                }
            }
        }
        Ok(())
    }
    pub fn submit(self: &Arc<Self>, input: &Value) -> Result<Value, String> {
        if self.state.lock().map_err(|_| PERSISTENCE)?.closed {
            return Err("Provider jobs closed.".into());
        }
        validate(input)?;
        let mut normalized = input.clone();
        normalized["sequence"] = json!(safe_integer(&input["sequence"], 0).unwrap());
        normalized["connectionRevision"] =
            json!(safe_integer(&input["connectionRevision"], 1).unwrap());
        let input = &normalized;
        let profiles = self.host.profiles()?;
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if state.closed {
            return Err("Provider jobs closed.".into());
        }
        let store = self.store.lock().map_err(|_| "Comfy 存储不可用。")?;
        let run = store
            .run_for_prompt(input["promptId"].as_str().unwrap_or_default())?
            .ok_or("Provider run identity conflict.")?;
        if run["observation"]["instanceId"] != input["instanceId"] {
            return Err("Provider run identity conflict.".into());
        }
        let fingerprint = format!(
            "{:x}",
            Sha256::digest(javascript_json(input, false).as_bytes())
        );
        if let Some(prior) = store
            .provider_jobs(Some(text(&run["id"])))?
            .into_iter()
            .find(|job| {
                job["input"]["nodeId"] == input["nodeId"]
                    && job["input"]["sequence"] == input["sequence"]
            })
        {
            if prior["fingerprint"] != fingerprint {
                return Err("Provider job input conflict.".into());
            }
            return Ok(json!({"jobId":prior["id"],"status":prior["status"]}));
        }
        if run["waiting"] == false
            || !matches!(
                run["status"].as_str(),
                Some("submitting" | "submission_unknown" | "queued" | "running")
            )
        {
            return Err("Provider run is no longer accepting nodes.".into());
        }
        let submission = store
            .submission(text(&run["requestId"]))?
            .unwrap_or(Value::Null);
        let node = &submission["payload"]["prompt"][text(&input["nodeId"])];
        let class = match text(&input["kind"]) {
            "text" => "MixcatAPIText",
            "image" => "MixcatAPIImage",
            _ => "MixcatAPIVideo",
        };
        if node["class_type"] != class
            || node["inputs"]["connection"]
                != format!(
                    "{}@{}",
                    text(&input["connectionId"]),
                    input["connectionRevision"]
                )
        {
            return Err("Provider node identity conflict.".into());
        }
        for key in ["model", "prompt"] {
            if !node["inputs"][key].is_array() && node["inputs"][key] != input[key] {
                return Err("Provider node input conflict.".into());
            }
        }
        if input["kind"] == "video"
            && !node["inputs"]["mode"].is_array()
            && node["inputs"]["mode"] != input["mode"]
        {
            return Err("Provider node mode conflict.".into());
        }
        if let Some(parameters) = node["inputs"]["parameters"].as_str() {
            if serde_json::from_str::<Value>(parameters)
                .map_err(|_| "Provider node parameters conflict.")?
                != input["parameters"]
            {
                return Err("Provider node parameters conflict.".into());
            }
        }
        let profile = profiles
            .as_array()
            .and_then(|profiles| {
                profiles.iter().find(|profile| {
                    profile["id"] == input["connectionId"]
                        && profile["revision"] == input["connectionRevision"]
                })
            })
            .ok_or("Provider connection revision unavailable.")?;
        let mut actual = input.clone();
        let model = if input["model"] == "" {
            &profile["models"][text(&input["kind"])]
        } else {
            &input["model"]
        };
        if crate::graph::js_trim(text(model)).is_empty() {
            return Err("Provider model is required.".into());
        }
        actual["model"] = model.clone();
        if let Some(references) = input["references"].as_array() {
            for reference in references {
                if store
                    .artifact(text(&run["id"]), text(&reference["id"]))?
                    .as_ref()
                    != Some(reference)
                {
                    return Err("Reference artifact identity conflict.".into());
                }
            }
        }
        let job = json!({"id":crate::registration::id()?,"runId":run["id"],"fingerprint":fingerprint,"input":actual,"credentialRevision":profile["credentialRevision"],"status":"submitting","createdAt":now(),"updatedAt":now(),"waiting":true,"assets":[]});
        store.insert_provider_job(&job)?;
        let id = text(&job["id"]).to_string();
        let work = Arc::new(Work::default());
        state.active.insert(id.clone(), work.clone());
        drop(store);
        drop(state);
        self.spawn_job(id, work, true);
        Ok(json!({"jobId":job["id"],"status":"submitting"}))
    }
    fn get_job(&self, id: &str) -> Result<Value, String> {
        let state = self.state.lock().map_err(|_| PERSISTENCE)?;
        let mut job = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .provider_job(id)?
            .ok_or("Provider job not found.")?;
        if let Some(patch) = state.pending_jobs.get(id) {
            merge(&mut job, patch);
        }
        Ok(job)
    }
    fn save_job(&self, id: &str, patch: &Value) -> Result<Value, String> {
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        let pending = state
            .pending_jobs
            .entry(id.into())
            .or_insert_with(|| json!({}));
        // Null is an explicit deletion marker until the acknowledged state is durable.
        for (key, value) in patch.as_object().ok_or(PERSISTENCE)? {
            pending[key] = value.clone();
        }
        pending["updatedAt"] = json!(now());
        self.persist_job_locked(id, &mut state)
    }
    fn persist_job_locked(&self, id: &str, state: &mut State) -> Result<Value, String> {
        let store = self.store.lock().map_err(|_| PERSISTENCE)?;
        let result: Result<Value, String> = (|| {
            let mut job = store.provider_job(id)?.ok_or("Provider job not found.")?;
            if let Some(patch) = state.pending_jobs.get(id) {
                merge(&mut job, patch);
            }
            for asset in job["assets"].as_array().ok_or(PERSISTENCE)? {
                store.register_artifact(text(&job["runId"]), asset)?;
            }
            store.save_provider_job(&job)?;
            Ok(job)
        })();
        match result {
            Ok(job) => {
                state.pending_jobs.remove(id);
                Ok(job)
            }
            Err(_) => Err(PERSISTENCE.into()),
        }
    }
    fn persist_jobs(&self) -> Result<(), String> {
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        let keys: Vec<_> = state.pending_jobs.keys().cloned().collect();
        let mut failed = false;
        for key in keys {
            if self.persist_job_locked(&key, &mut state).is_err() {
                failed = true;
            }
        }
        if failed {
            Err(PERSISTENCE.into())
        } else {
            Ok(())
        }
    }
    fn spawn_job(self: &Arc<Self>, id: String, work: Arc<Work>, create: bool) {
        let weak = Arc::downgrade(self);
        thread::spawn(move || {
            let result = if let Some(runs) = weak.upgrade() {
                let result = runs.execute(&id, create);
                runs.state.lock().unwrap().active.remove(&id);
                if let Ok(job) = runs.get_job(&id) {
                    if job["waiting"] == true
                        && job["remote"].is_object()
                        && job["status"] == "remote_running"
                    {
                        let _ = runs.schedule(
                            &id,
                            job["nextPollAt"]
                                .as_u64()
                                .unwrap_or_else(|| now() + 5000)
                                .saturating_sub(now()),
                        );
                    }
                }
                result.map(|_| Value::Null)
            } else {
                Err("Provider jobs closed.".into())
            };
            work.finish(result);
        });
    }
    pub fn job(&self, id: &str) -> Result<Value, String> {
        let job = self.get_job(id)?;
        let mut view = json!({"jobId":job["id"],"status":job["status"],"waiting":job["waiting"],"assets":job["assets"]});
        for key in ["text", "failure", "rawStatus", "cancelOutcome"] {
            if let Some(value) = job.get(key) {
                view[key] = value.clone();
            }
        }
        Ok(view)
    }
    fn view(&self, id: &str) -> Result<Value, String> {
        let state = self.state.lock().map_err(|_| PERSISTENCE)?;
        let store = self.store.lock().map_err(|_| PERSISTENCE)?;
        let mut run = store.get_run(id)?.ok_or("Comfy run not found.")?;
        let mut summaries = Vec::new();
        let mut recovered = Vec::new();
        for mut job in store.provider_jobs(Some(id))? {
            if let Some(patch) = state.pending_jobs.get(text(&job["id"])) {
                merge(&mut job, patch);
            }
            let mut summary = json!({"jobId":job["id"],"nodeId":job["input"]["nodeId"],"status":job["status"],"waiting":job["waiting"]});
            for key in ["failure", "rawStatus", "cancelOutcome"] {
                if let Some(value) = job.get(key) {
                    summary[key] = value.clone();
                }
            }
            summaries.push(summary);
            if run["status"] != "succeeded" {
                if let Some(assets) = job["assets"].as_array() {
                    recovered.extend(assets.clone());
                }
            }
        }
        run["providerJobs"] = json!(summaries);
        run["recoveredAssets"] = json!(recovered);
        Ok(run)
    }
    pub fn recent(&self) -> Result<Value, String> {
        let page = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .list_runs(None, 10)?;
        page["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|run| self.view(text(&run["id"])))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array)
    }
    pub fn list(
        self: &Arc<Self>,
        cursor: Option<&str>,
        selected: Option<&str>,
    ) -> Result<Value, String> {
        self.refresh_native(selected)?;
        let mut page = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .list_runs(cursor, 30)?;
        page["runs"] = Value::Array(
            page["runs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|run| self.view(text(&run["id"])))
                .collect::<Result<Vec<_>, _>>()?,
        );
        if let Some(id) = selected {
            page["selectedRun"] = self.view(id)?;
        }
        Ok(page)
    }
    pub fn reconcile(self: &Arc<Self>, id: &str) -> Result<Value, String> {
        self.read(id)
    }
    pub fn active_operations(&self, instance: Option<&str>) -> Result<Value, String> {
        let (in_flight, runs, jobs) = {
            let state = self.state.lock().map_err(|_| PERSISTENCE)?;
            let store = self.store.lock().map_err(|_| PERSISTENCE)?;
            (
                state.active.len() + state.controls.len(),
                store.active_runs()?,
                store.provider_jobs(None)?,
            )
        };
        let runs = runs
            .into_iter()
            .filter(|run| {
                run["waiting"] != false
                    && instance.is_none_or(|instance| run["observation"]["instanceId"] == instance)
            })
            .map(|run| self.view(text(&run["id"])))
            .collect::<Result<Vec<_>, _>>()?;
        let retained:Vec<_>=jobs.iter().filter(|job|!terminal(&job["status"])).map(|job|{let mut value=json!({"runId":job["runId"],"jobId":job["id"],"nodeId":job["input"]["nodeId"],"status":job["status"],"waiting":job["waiting"]});if let Some(outcome)=job.get("cancelOutcome"){value["cancelOutcome"]=outcome.clone();}value}).collect();
        Ok(json!({"inFlight":in_flight,"runs":runs,"retainedJobs":retained}))
    }
    pub fn can_close(&self, instance: Option<&str>) -> Result<bool, String> {
        let active = self.active_operations(instance)?;
        Ok(active["inFlight"] == 0 && active["runs"].as_array().unwrap().is_empty())
    }
    pub fn drain(&self) -> Result<(), String> {
        let work: Vec<_> = {
            let state = self.state.lock().map_err(|_| PERSISTENCE)?;
            state
                .active
                .values()
                .chain(state.controls.values())
                .chain(state.cancellations.values())
                .map(|work| (work.clone(), true))
                .chain(
                    state
                        .reads
                        .values()
                        .chain(state.native_reads.values())
                        .map(|work| (work.clone(), false)),
                )
                .collect()
        };
        let mut failed = false;
        for (work, consequential) in work {
            if let Err(error) = work.wait() {
                if consequential || error == PERSISTENCE {
                    failed = true;
                }
            }
        }
        if self.persist_native_pending().is_err() {
            failed = true;
        }
        if self.persist_jobs().is_err() {
            failed = true;
        }
        if failed {
            Err(PERSISTENCE.into())
        } else {
            Ok(())
        }
    }
    pub fn close(&self) -> Result<(), String> {
        {
            let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
            state.closed = true;
            for timer in state.timers.drain().map(|(_, timer)| timer) {
                timer.cancel();
            }
        }
        self.drain()
    }
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn safe_integer(value: &Value, minimum: u64) -> Option<u64> {
    value
        .as_f64()
        .filter(|value| {
            value.fract() == 0.0 && *value >= minimum as f64 && *value <= 9_007_199_254_740_991.0
        })
        .map(|value| value as u64)
}
fn validate(input: &Value) -> Result<(), String> {
    let invalid = "Invalid provider job input.";
    let object = input.as_object().ok_or(invalid)?;
    if object.keys().any(|key| {
        ![
            "instanceId",
            "promptId",
            "nodeId",
            "sequence",
            "connectionId",
            "connectionRevision",
            "kind",
            "model",
            "mode",
            "prompt",
            "references",
            "parameters",
        ]
        .contains(&key.as_str())
    }) || ["instanceId", "promptId", "nodeId", "connectionId"]
        .iter()
        .any(|key| {
            input[*key]
                .as_str()
                .is_none_or(|value| crate::graph::js_trim(value).is_empty())
        })
        || safe_integer(&input["sequence"], 0).is_none()
        || safe_integer(&input["connectionRevision"], 1).is_none()
        || !matches!(input["kind"].as_str(), Some("text" | "image" | "video"))
        || !matches!(input["mode"].as_str(), Some("text" | "image" | "reference"))
        || !input["prompt"].is_string()
        || !input["model"].is_string()
        || (input["model"] != "" && crate::graph::js_trim(text(&input["model"])).is_empty())
        || !input["parameters"].is_object()
    {
        return Err(invalid.into());
    }
    if input
        .get("references")
        .is_some_and(|value| value.as_array().is_none_or(|refs| refs.len() > 30))
    {
        return Err("Invalid provider references.".into());
    }
    let references = input["references"].as_array().map_or(0, Vec::len);
    if (input["kind"] == "text" && (input["mode"] != "text" || references > 0))
        || (input["mode"] == "text" && references > 0)
        || (input["mode"] == "image" && references != 1)
        || (input["mode"] == "reference" && references == 0)
    {
        return Err("Invalid provider reference mode.".into());
    }
    let allowed: &[&str] = match text(&input["kind"]) {
        "text" => &["temperature", "maxTokens"],
        "image" => &["size", "aspectRatio", "n", "seed"],
        _ => &["duration", "resolution", "aspectRatio", "seed"],
    };
    if input["parameters"]
        .as_object()
        .unwrap()
        .keys()
        .any(|key| !allowed.contains(&key.as_str()))
    {
        return Err("Invalid provider parameters.".into());
    }
    Ok(())
}

#[cfg(test)]
mod regression_tests;
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        fs,
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        path::{Path, PathBuf},
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
        thread,
        time::Duration,
    };

    pub(super) fn fixture_path(label: &str) -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/runstmp")
            .join(format!("{label}-{}", crate::registration::id().unwrap()));
        crate::paths::check_path(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        path
    }
    pub(super) fn stage(store: &ComfyStore, kind: &str) -> Value {
        store.begin_operation("queue", "queue").unwrap();
        let class = match kind {
            "text" => "MixcatAPIText",
            "image" => "MixcatAPIImage",
            _ => "MixcatAPIVideo",
        };
        let mut inputs = json!({"connection":"connection@1","model":format!("{kind}-model"),"prompt":"hello","parameters":"{}"});
        if kind == "video" {
            inputs["mode"] = json!("text");
        }
        let staged = store.stage_run("queue", &json!({"projectId":"p","instanceId":"i","workflowId":"w","tabId":"t","revision":"r"}), &json!({"client_id":"native","prompt":{"1":{"class_type":class,"inputs":inputs}},"extra_data":{"comfy_usage_source":"comfyui-frontend","extra_pnginfo":{"workflow":{"nodes":[]}}}}), &json!({"kind":"user"})).unwrap();
        store
            .finish_submission(
                "queue",
                Some(&json!({"status":200,"body":{"prompt_id":staged["run"]["promptId"]}})),
            )
            .unwrap();
        staged["run"].clone()
    }
    struct Host {
        base: String,
    }
    impl Default for Host {
        fn default() -> Self {
            Self {
                base: "http://127.0.0.1:1".into(),
            }
        }
    }
    impl RunHost for Host {
        fn profiles(&self) -> Result<Value, String> {
            Ok(
                json!([{"id":"connection","name":"Test","protocol":"ark","baseUrl":self.base,"allowInsecureHttp":true,"revision":1,"credentialRevision":1,"configured":true,"models":{"text":"text-model","image":"image-model","video":"video-model"}}]),
            )
        }
        fn with_credential(
            &self,
            _id: &str,
            _revision: u64,
            action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
        ) -> Result<Value, Value> {
            action(&json!({"profile":self.profiles().unwrap()[0],"key":"fake-only-key"}))
        }
        fn native_queue(
            &self,
            _expected: &Value,
            _request_id: &str,
            _actor: &Value,
        ) -> Result<Value, String> {
            Err("unused".into())
        }
    }
    #[test]
    fn comfy_runs_accepts_provider_work_from_the_existing_run_seam() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runs-oracle.ts",
            "text",
            &fixture_path("runs-oracle"),
        );
        let store = Arc::new(Mutex::new(
            ComfyStore::open(fixture_path("runs-text"), "p").unwrap(),
        ));
        let run = stage(&store.lock().unwrap(), "text");
        let runs = ComfyRuns::new(store, Arc::new(Host::default())).unwrap();
        let input = json!({"instanceId":"i","promptId":run["promptId"],"nodeId":"1","sequence":0,"connectionId":"connection","connectionRevision":1,"kind":"text","model":"text-model","mode":"text","prompt":"hello","parameters":{}});
        let accepted = runs.submit(&input).unwrap();
        assert_eq!(accepted["status"], expected["accepted"]);
        runs.close().unwrap();
    }
    struct Server {
        base: String,
        posts: Arc<AtomicUsize>,
        requests: Arc<Mutex<Vec<String>>>,
        quit: Arc<AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }
    impl Server {
        fn text() -> Self {
            Self::with_body(r#"{"choices":[{"message":{"content":"oracle response"}}]}"#)
        }
        fn with_body(body: &str) -> Self {
            let body = body.to_string();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let posts = Arc::new(AtomicUsize::new(0));
            let count = posts.clone();
            let quit = Arc::new(AtomicBool::new(false));
            let stopped = quit.clone();
            let requests = Arc::new(Mutex::new(Vec::new()));
            let seen = requests.clone();
            let worker = thread::spawn(move || {
                while !stopped.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            stream.set_nonblocking(false).unwrap();
                            stream
                                .set_read_timeout(Some(Duration::from_secs(2)))
                                .unwrap();
                            let mut buffer = [0u8; 8192];
                            let mut request = Vec::new();
                            loop {
                                let length = stream.read(&mut buffer).unwrap_or(0);
                                if length == 0 {
                                    break;
                                }
                                request.extend_from_slice(&buffer[..length]);
                                if let Some(end) =
                                    request.windows(4).position(|value| value == b"\r\n\r\n")
                                {
                                    let header = String::from_utf8_lossy(&request[..end]);
                                    let body_length = header
                                        .lines()
                                        .find_map(|line| {
                                            let (name, value) = line.split_once(':')?;
                                            name.eq_ignore_ascii_case("content-length")
                                                .then(|| value.trim().parse::<usize>().ok())
                                                .flatten()
                                        })
                                        .unwrap_or(0);
                                    if request.len() >= end + 4 + body_length {
                                        break;
                                    }
                                }
                            }
                            count.fetch_add(1, Ordering::SeqCst);
                            seen.lock().unwrap().push(
                                String::from_utf8_lossy(&request)
                                    .lines()
                                    .next()
                                    .unwrap_or_default()
                                    .to_string(),
                            );
                            let _=write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5))
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                base,
                posts,
                requests,
                quit,
                worker: Some(worker),
            }
        }
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.quit.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(self.base.trim_start_matches("http://"));
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }
    #[test]
    fn comfy_runs_text_replay_and_public_results_match_typescript() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runs-oracle.ts",
            "text",
            &fixture_path("runs-oracle"),
        );
        let server = Server::text();
        let store = Arc::new(Mutex::new(
            ComfyStore::open(fixture_path("runs-text"), "p").unwrap(),
        ));
        let run = stage(&store.lock().unwrap(), "text");
        let runs = ComfyRuns::new(
            store,
            Arc::new(Host {
                base: server.base.clone(),
            }),
        )
        .unwrap();
        let input = json!({"instanceId":"i","promptId":run["promptId"],"nodeId":"1","sequence":0,"connectionId":"connection","connectionRevision":1,"kind":"text","model":"text-model","mode":"text","prompt":"hello","parameters":{}});
        let accepted = runs.submit(&input).unwrap();
        runs.drain().unwrap();
        let replay = runs.submit(&input).unwrap();
        assert_eq!(accepted["jobId"], replay["jobId"]);
        assert_eq!(
            replay["status"],
            expected["replayed"],
            "{}",
            runs.job(text(&accepted["jobId"])).unwrap()
        );
        let mut changed = input.clone();
        changed["prompt"] = json!("different");
        assert_eq!(
            runs.submit(&changed).unwrap_err(),
            expected["conflict"].as_str().unwrap()
        );
        let mut job = runs.job(accepted["jobId"].as_str().unwrap()).unwrap();
        job.as_object_mut().unwrap().shift_remove("jobId");
        assert_eq!(job, expected["job"]);
        let view = runs.read(run["id"].as_str().unwrap()).unwrap();
        let mut summaries = view["providerJobs"].clone();
        for job in summaries.as_array_mut().unwrap() {
            job.as_object_mut().unwrap().shift_remove("jobId");
        }
        assert_eq!(
            json!({"status":view["status"],"assets":view["assets"],"recoveredAssets":view["recoveredAssets"],"providerJobs":summaries}),
            expected["run"]
        );
        assert_eq!(server.posts.load(Ordering::SeqCst), 1);
        runs.close().unwrap();
    }
    struct NativeHost {
        inspections: AtomicUsize,
        stops: AtomicUsize,
    }
    impl RunHost for NativeHost {
        fn profiles(&self) -> Result<Value, String> {
            Host::default().profiles()
        }
        fn with_credential(
            &self,
            id: &str,
            revision: u64,
            action: &mut dyn FnMut(&Value) -> Result<Value, Value>,
        ) -> Result<Value, Value> {
            Host::default().with_credential(id, revision, action)
        }
        fn native_queue(
            &self,
            _expected: &Value,
            _request: &str,
            _actor: &Value,
        ) -> Result<Value, String> {
            Err("unused".into())
        }
        fn native_inspect(&self, _prompt: &str) -> Result<Value, String> {
            self.inspections.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"status":"running"}))
        }
        fn native_stop(&self, prompt: &str) -> Result<Value, String> {
            self.stops.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"promptId":prompt,"instanceId":"i","removed":true,"interrupted":false}))
        }
    }
    #[test]
    fn comfy_runs_native_inspection_and_confirmed_removal_match_typescript_and_reopen() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runs-oracle.ts",
            "native",
            &fixture_path("runs-native-oracle"),
        );
        let root = fixture_path("runs-native");
        let store = Arc::new(Mutex::new(ComfyStore::open(&root, "p").unwrap()));
        let run = stage(&store.lock().unwrap(), "text");
        let id = text(&run["id"]);
        let host = Arc::new(NativeHost {
            inspections: AtomicUsize::new(0),
            stops: AtomicUsize::new(0),
        });
        let runs = ComfyRuns::new(store.clone(), host.clone()).unwrap();
        let first = runs.read(id).unwrap();
        assert_eq!(first["status"], expected["first"]);
        let stopped = runs.stop(id, "stop_waiting").unwrap();
        let replay = runs.stop(id, "stop_waiting").unwrap();
        let after = runs.read(id).unwrap();
        assert_eq!(
            json!({"first":first["status"],"stopped":{"status":stopped["status"],"waiting":stopped["waiting"],"nativeStop":stopped["nativeStop"]},"replay":replay["status"],"after":after["status"],"inspections":host.inspections.load(Ordering::SeqCst),"stops":host.stops.load(Ordering::SeqCst),"canClose":runs.can_close(None).unwrap()}),
            expected
        );
        runs.close().unwrap();
        store.lock().unwrap().close().unwrap();
        let reopened = Arc::new(Mutex::new(ComfyStore::open(root, "p").unwrap()));
        let runs = ComfyRuns::new(reopened, host.clone()).unwrap();
        assert_eq!(runs.read(id).unwrap()["status"], "cancelled");
        assert_eq!(host.stops.load(Ordering::SeqCst), 1);
        runs.close().unwrap();
    }
    #[test]
    fn comfy_runs_recovery_only_queries_the_saved_remote_identity_and_coalesces_reads() {
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-runs-oracle.ts",
            "recovery",
            &fixture_path("runs-recovery-oracle"),
        );
        let server = Server::with_body(r#"{"id":"known-video","status":"running"}"#);
        let store = Arc::new(Mutex::new(
            ComfyStore::open(fixture_path("runs-recovery"), "p").unwrap(),
        ));
        let run = stage(&store.lock().unwrap(), "video");
        let input = json!({"instanceId":"i","promptId":run["promptId"],"nodeId":"1","sequence":0,"connectionId":"connection","connectionRevision":1,"kind":"video","model":"video-model","mode":"text","prompt":"hello","parameters":{}});
        store.lock().unwrap().insert_provider_job(&json!({"id":"retained-job","runId":run["id"],"fingerprint":"saved-fingerprint","input":input,"credentialRevision":1,"status":"remote_running","createdAt":now(),"updatedAt":now(),"waiting":false,"assets":[],"remote":{"protocol":"ark-video","id":"known-video"},"nextPollAt":0})).unwrap();
        let runs = ComfyRuns::new(
            store,
            Arc::new(Host {
                base: server.base.clone(),
            }),
        )
        .unwrap();
        runs.recover().unwrap();
        let other = runs.clone();
        let id = text(&run["id"]).to_string();
        let concurrent = thread::spawn(move || other.read(&id));
        let view = runs.read(text(&run["id"])).unwrap();
        assert_eq!(concurrent.join().unwrap().unwrap(), view);
        let mut job = runs.job("retained-job").unwrap();
        job.as_object_mut().unwrap().shift_remove("jobId");
        assert_eq!(
            json!({"job":job,"run":{"status":view["status"],"waiting":view["waiting"],"assets":view["assets"],"recoveredAssets":view["recoveredAssets"]},"posts":0,"queries":server.posts.load(Ordering::SeqCst)}),
            expected
        );
        assert!(server
            .requests
            .lock()
            .unwrap()
            .iter()
            .all(|line| line.starts_with("GET ") && line.contains("known-video")));
        runs.close().unwrap();
    }
}
