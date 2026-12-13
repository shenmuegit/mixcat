use super::*;
use std::path::{Component, Path};

pub(super) struct Outcome {
    status: Value,
    paths: Vec<PathBuf>,
    assets: Vec<Value>,
    error: Option<Value>,
    native_stop: bool,
}

fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let mut absolute = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                absolute.pop();
            }
            component => absolute.push(component.as_os_str()),
        }
    }
    if absolute == root || !absolute.starts_with(root) {
        return Err("工作数据必须放在所属项目内部。".into());
    }
    crate::paths::check_path(&absolute)?;
    Ok(absolute)
}

impl ComfyRuns {
    pub(super) fn refresh_native(self: &Arc<Self>, selected: Option<&str>) -> Result<(), String> {
        let active = self.store.lock().map_err(|_| PERSISTENCE)?.active_runs()?;
        let active: Vec<_> = active
            .into_iter()
            .filter(|run| run["waiting"] != false && run["promptId"].is_string())
            .collect();
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if state.closed {
            return Ok(());
        }
        let offset = state.refresh_offset % active.len().max(1);
        state.refresh_offset = offset + 4;
        let ordered = active
            .iter()
            .filter(|run| selected == run["id"].as_str())
            .chain(active[offset..].iter())
            .chain(active[..offset].iter());
        let mut start = Vec::new();
        for run in ordered {
            let id = text(&run["id"]);
            if state.native_reads.contains_key(id) {
                continue;
            }
            if state.native_reads.len() >= 4 {
                break;
            }
            let work = Arc::new(Work::default());
            state.native_reads.insert(id.into(), work.clone());
            start.push((id.to_string(), work));
        }
        drop(state);
        for (id, work) in start {
            let weak = Arc::downgrade(self);
            thread::spawn(move || {
                let result = if let Some(runs) = weak.upgrade() {
                    let result = runs.inspect_run(&id);
                    runs.state.lock().unwrap().native_reads.remove(&id);
                    result
                } else {
                    Err("Provider jobs closed.".into())
                };
                work.finish(result);
            });
        }
        Ok(())
    }
    pub(super) fn read_native(self: &Arc<Self>, id: &str) -> Result<Value, String> {
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if let Some(work) = state.native_reads.get(id).cloned() {
            drop(state);
            return work.wait();
        }
        let work = Arc::new(Work::default());
        state.native_reads.insert(id.into(), work.clone());
        drop(state);
        let result = self.inspect_run(id);
        self.state.lock().unwrap().native_reads.remove(id);
        work.finish(result.clone());
        result
    }
    fn inspect_run(&self, id: &str) -> Result<Value, String> {
        let run = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .get_run(id)?
            .ok_or("Comfy run not found.")?;
        let retained = self
            .state
            .lock()
            .map_err(|_| PERSISTENCE)?
            .pending_native
            .get(id)
            .cloned();
        if let Some(known) = retained {
            self.persist_native(id, &known)?;
            return self.view(id);
        }
        if self.state.lock().map_err(|_| PERSISTENCE)?.closed
            || terminal(&run["status"])
            || !run["promptId"].is_string()
        {
            return self.view(id);
        }
        let result = self.host.native_inspect(text(&run["promptId"]))?;
        if self.state.lock().map_err(|_| PERSISTENCE)?.closed {
            return self.view(id);
        }
        if self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .get_run(id)?
            .is_some_and(|run| run["nativeStop"] == "removed")
        {
            return self.view(id);
        }
        let stopped = self
            .state
            .lock()
            .map_err(|_| PERSISTENCE)?
            .pending_native
            .get(id)
            .cloned();
        if stopped.is_some_and(|known| known.lock().unwrap().native_stop) {
            return self.view(id);
        }
        if let Some(status) = result.get("status") {
            let record = self
                .store
                .lock()
                .map_err(|_| PERSISTENCE)?
                .runtime_record(&format!(
                    "instance-data:{}",
                    text(&run["observation"]["instanceId"])
                ))?;
            let data = record
                .and_then(|value| value.as_str().map(str::to_string))
                .or_else(|| self.host.native_data())
                .unwrap_or_else(|| ".mixcat/comfy/data".into());
            let mut paths = Vec::new();
            if let Some(outputs) = result["outputs"].as_object() {
                for output in outputs.values() {
                    for kind in ["images", "gifs", "videos", "files"] {
                        if let Some(items) = output[kind].as_array() {
                            for item in items {
                                if !matches!(item["type"].as_str(), Some("output" | "temp"))
                                    || !item["filename"].is_string()
                                    || !item["subfolder"].is_string()
                                {
                                    return Err("Invalid native output descriptor.".into());
                                }
                                let directory = inside(
                                    &self.root,
                                    &self.root.join(&data).join(text(&item["type"])),
                                )?;
                                paths.push(inside(
                                    &directory,
                                    &directory
                                        .join(text(&item["subfolder"]))
                                        .join(text(&item["filename"])),
                                )?);
                            }
                        }
                    }
                }
            }
            let known = Arc::new(Mutex::new(Outcome {
                status: status.clone(),
                paths,
                assets: Vec::new(),
                error: result.get("error").cloned(),
                native_stop: false,
            }));
            // The stop response may have won while descriptors were being collected.
            let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
            if state.pending_native.contains_key(id) {
                drop(state);
                return self.view(id);
            }
            if self
                .store
                .lock()
                .map_err(|_| PERSISTENCE)?
                .get_run(id)?
                .is_some_and(|run| run["nativeStop"] == "removed")
            {
                drop(state);
                return self.view(id);
            }
            state.pending_native.insert(id.into(), known.clone());
            drop(state);
            self.persist_native(id, &known)?;
        }
        self.view(id)
    }
    fn persist_native(&self, id: &str, retained: &Arc<Mutex<Outcome>>) -> Result<(), String> {
        let mut known = retained.lock().map_err(|_| PERSISTENCE)?;
        while known.assets.len() < known.paths.len() {
            let path = &known.paths[known.assets.len()];
            let asset = crate::comfy_artifacts::register(&self.root, path, true)
                .map_err(|_| PERSISTENCE)?;
            known.assets.push(asset);
        }
        let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if !state
            .pending_native
            .get(id)
            .is_some_and(|pending| Arc::ptr_eq(pending, retained))
        {
            return Ok(());
        }
        let store = self.store.lock().map_err(|_| PERSISTENCE)?;
        let saved = (|| {
            for asset in &known.assets {
                store.register_artifact(id, asset)?;
            }
            let status = if state.closed && !terminal(&known.status) {
                if matches!(
                    known.status.as_str(),
                    Some("submitting" | "submission_unknown")
                ) {
                    json!("submission_unknown")
                } else {
                    json!("needs_reconciliation")
                }
            } else {
                known.status.clone()
            };
            let mut patch = json!({"status":status});
            if known.native_stop {
                patch["nativeStop"] = json!("removed");
                patch["waiting"] = json!(false);
            }
            if let Some(error) = &known.error {
                patch["error"] = error.clone();
            }
            if !known.assets.is_empty() {
                patch["assets"] = json!(known.assets);
            }
            store.update_run(id, &patch)?;
            if known.status == "failed" {
                store.provider_jobs(Some(id))
            } else {
                Ok(Vec::new())
            }
        })()
        .map_err(|_| PERSISTENCE)?;
        drop(store);
        drop(state);
        for job in saved {
            if !terminal(&job["status"]) {
                self.save_job(text(&job["id"]), &json!({"waiting":false}))?;
                self.cancel_timer(text(&job["id"]));
            }
        }
        state = self.state.lock().map_err(|_| PERSISTENCE)?;
        if state
            .pending_native
            .get(id)
            .is_some_and(|pending| Arc::ptr_eq(pending, retained))
        {
            state.pending_native.remove(id);
        }
        Ok(())
    }
    pub(super) fn persist_native_pending(&self) -> Result<(), String> {
        let pending: Vec<_> = self
            .state
            .lock()
            .map_err(|_| PERSISTENCE)?
            .pending_native
            .iter()
            .map(|(id, value)| (id.clone(), value.clone()))
            .collect();
        let mut failed = false;
        for (id, known) in pending {
            if self.persist_native(&id, &known).is_err() {
                failed = true;
            }
        }
        if failed {
            Err(PERSISTENCE.into())
        } else {
            Ok(())
        }
    }
    pub(super) fn control(
        &self,
        action: impl FnOnce() -> Result<Value, String>,
    ) -> Result<Value, String> {
        let id = crate::registration::id()?;
        let work = Arc::new(Work::default());
        {
            let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
            if state.closed {
                return Err("Provider jobs closed.".into());
            }
            state.controls.insert(id.clone(), work.clone());
        }
        let result = action();
        self.state.lock().unwrap().controls.remove(&id);
        work.finish(result.clone());
        result
    }
    pub fn stop(self: &Arc<Self>, id: &str, action: &str) -> Result<Value, String> {
        self.control(|| self.perform_stop(id, action))
    }
    pub(super) fn perform_stop(&self, id: &str, action: &str) -> Result<Value, String> {
        let run = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .get_run(id)?
            .ok_or("Comfy run not found.")?;
        if !["stop_waiting", "cancel_remote"].contains(&action) {
            return Err("Invalid stop action.".into());
        }
        let retained = self
            .state
            .lock()
            .map_err(|_| PERSISTENCE)?
            .pending_native
            .get(id)
            .cloned();
        let retained_stop = retained
            .as_ref()
            .is_some_and(|known| known.lock().unwrap().native_stop);
        if retained_stop {
            self.persist_native(id, retained.as_ref().unwrap())?;
        }
        self.store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .update_run(id, &json!({"waiting":false}))?;
        let jobs = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .provider_jobs(Some(id))?;
        for job in &jobs {
            self.save_job(text(&job["id"]), &json!({"waiting":false}))?;
            self.cancel_timer(text(&job["id"]));
        }
        if run["promptId"].is_string() && !retained_stop && !terminal(&run["status"]) {
            let result = self.host.native_stop(text(&run["promptId"]))?;
            if !result.is_null() {
                if result["promptId"] != run["promptId"]
                    || result["instanceId"] != run["observation"]["instanceId"]
                    || !result["removed"].is_boolean()
                    || !result["interrupted"].is_boolean()
                    || (result["removed"] == true && result["interrupted"] == true)
                {
                    return Err("Native stop identity or outcome conflict.".into());
                }
                if result["removed"] == true {
                    let known = Arc::new(Mutex::new(Outcome {
                        status: json!("cancelled"),
                        native_stop: true,
                        paths: Vec::new(),
                        assets: Vec::new(),
                        error: None,
                    }));
                    self.state
                        .lock()
                        .map_err(|_| PERSISTENCE)?
                        .pending_native
                        .insert(id.into(), known.clone());
                    self.persist_native(id, &known)?;
                }
            }
        }
        if action == "cancel_remote" {
            for job in jobs {
                self.cancel_job(text(&job["id"]))?;
            }
        }
        self.view(id)
    }
    pub fn suspend(&self) -> Result<(), String> {
        {
            let mut state = self.state.lock().map_err(|_| PERSISTENCE)?;
            state.closed = true;
            for timer in state.timers.drain().map(|(_, timer)| timer) {
                timer.cancel();
            }
        }
        let mut failed = false;
        let runs = self.store.lock().map_err(|_| PERSISTENCE)?.active_runs();
        match runs {
            Ok(runs) => {
                for run in runs {
                    let status = if matches!(
                        run["status"].as_str(),
                        Some("submitting" | "submission_unknown")
                    ) {
                        "submission_unknown"
                    } else {
                        "needs_reconciliation"
                    };
                    if self
                        .store
                        .lock()
                        .map_err(|_| PERSISTENCE)?
                        .update_run(text(&run["id"]), &json!({"waiting":false,"status":status}))
                        .is_err()
                    {
                        failed = true;
                    }
                }
            }
            Err(_) => failed = true,
        }
        let jobs = self
            .store
            .lock()
            .map_err(|_| PERSISTENCE)?
            .provider_jobs(None);
        match jobs {
            Ok(jobs) => {
                for job in jobs {
                    if !terminal(&job["status"])
                        && self
                            .save_job(text(&job["id"]), &json!({"waiting":false}))
                            .is_err()
                    {
                        failed = true;
                    }
                }
            }
            Err(_) => failed = true,
        }
        if failed {
            Err(PERSISTENCE.into())
        } else {
            Ok(())
        }
    }
}
