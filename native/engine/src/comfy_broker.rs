use crate::{comfy_artifacts, comfy_runs::ComfyRuns};
use http_body_util::{combinators::BoxBody, BodyExt, Full, Limited};
use hyper::{
    body::{Body, Bytes, Frame, Incoming, SizeHint},
    server::conn::http1,
    service::service_fn,
    Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    fs::File,
    io::{self, Read},
    net::{Ipv4Addr, TcpListener},
    path::Path,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    task::{Context, Poll},
    thread,
    time::Duration,
};
use tokio::{net::TcpListener as AsyncListener, task::JoinSet};

type HttpBody = BoxBody<Bytes, io::Error>;
type HttpResponse = Response<HttpBody>;
const BODY_LIMIT: usize = 1024 * 1024;

/// Private loopback capability. Its token is only injected into the native process.
pub struct ComfyBroker {
    pub origin: String,
    pub token: String,
    stopping: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl ComfyBroker {
    pub fn start(runs: Arc<ComfyRuns>, instance_id: &str) -> Result<Self, String> {
        let listener =
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|error| error.to_string())?;
        let origin = format!(
            "http://{}",
            listener.local_addr().map_err(|error| error.to_string())?
        );
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).map_err(|error| error.to_string())?;
        let token = secret
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let authorization: Arc<str> = Arc::from(format!("Bearer {token}"));
        let instance: Arc<str> = Arc::from(instance_id);
        let runs = Arc::downgrade(&runs);
        let stopping = Arc::new(AtomicBool::new(false));
        let stop = stopping.clone();
        let worker = thread::Builder::new()
            .name("mixcat-comfy-broker".into())
            .spawn(move || {
                runtime.block_on(async move {
                    let Ok(listener) = AsyncListener::from_std(listener) else {
                        return;
                    };
                    let mut connections = JoinSet::new();
                    while !stop.load(Ordering::Acquire) {
                        if let Ok(Ok((stream, _))) =
                            tokio::time::timeout(Duration::from_millis(25), listener.accept()).await
                        {
                            let runs = runs.clone();
                            let instance = instance.clone();
                            let authorization = authorization.clone();
                            let service = service_fn(move |request| {
                                handle(
                                    request,
                                    runs.clone(),
                                    instance.clone(),
                                    authorization.clone(),
                                )
                            });
                            connections.spawn(async move {
                                let _ = http1::Builder::new()
                                    .keep_alive(false)
                                    .timer(TokioTimer::new())
                                    .header_read_timeout(Duration::from_secs(30))
                                    .serve_connection(TokioIo::new(stream), service)
                                    .await;
                            });
                        }
                        while connections.try_join_next().is_some() {}
                    }
                    connections.abort_all();
                    while connections.join_next().await.is_some() {}
                });
                // The last Runs owner can disappear inside spawn_blocking and drop
                // the Host-owned broker there. Do not wait for that same callback
                // when its broker joins this listener thread during shutdown.
                runtime.shutdown_background();
            })
            .map_err(|error| error.to_string())?;
        Ok(Self {
            origin,
            token,
            stopping,
            worker: Some(worker),
        })
    }
    pub fn descriptor(&self) -> Value {
        json!({"origin":self.origin,"token":self.token})
    }
    pub fn close(&mut self) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            worker
                .join()
                .map_err(|_| "Provider broker could not close.".to_string())?;
        }
        Ok(())
    }
}
impl Drop for ComfyBroker {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn response(status: StatusCode, value: Value) -> HttpResponse {
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json")
        .header("Cache-Control", "no-store")
        .body(
            Full::new(Bytes::from(value.to_string()))
                .map_err(|never: Infallible| match never {})
                .boxed(),
        )
        .unwrap()
}
fn rejected() -> HttpResponse {
    response(
        StatusCode::BAD_REQUEST,
        json!({"error":"Provider broker request rejected."}),
    )
}
fn header<'a>(headers: &'a hyper::HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    value.to_str().ok()
}
fn equal_token(supplied: &[u8], expected: &[u8]) -> bool {
    if supplied.len() != expected.len() {
        return false;
    }
    supplied
        .iter()
        .zip(expected)
        .fold(0u8, |different, (a, b)| different | (a ^ b))
        == 0
}
async fn body(request: Request<Incoming>) -> Result<Value, ()> {
    let body = Limited::new(request.into_body(), BODY_LIMIT)
        .collect()
        .await
        .map_err(|_| ())?
        .to_bytes();
    serde_json::from_str(&String::from_utf8_lossy(&body)).map_err(|_| ())
}
fn route_id<'a>(path: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    let id = path.strip_prefix(prefix)?.strip_suffix(suffix)?;
    (!id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-'))
    .then_some(id)
}

struct FileBody {
    file: File,
    remaining: u64,
}
impl Body for FileBody {
    type Data = Bytes;
    type Error = io::Error;
    fn poll_frame(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        if self.remaining == 0 {
            return Poll::Ready(None);
        }
        let mut buffer = vec![0u8; self.remaining.min(64 * 1024) as usize];
        let result = self.file.read(&mut buffer).and_then(|count| {
            if count == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Artifact content is incomplete.",
                ));
            }
            self.remaining -= count as u64;
            buffer.truncate(count);
            Ok(Frame::data(Bytes::from(buffer)))
        });
        Poll::Ready(Some(result))
    }
    fn is_end_stream(&self) -> bool {
        self.remaining == 0
    }
    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}
enum Reply {
    Json(Value),
    File(File, Value),
    NotFound,
}
fn reply(reply: Reply) -> HttpResponse {
    match reply {
        Reply::Json(value) => response(StatusCode::OK, value),
        Reply::NotFound => response(StatusCode::NOT_FOUND, json!({"error":"Route not found."})),
        Reply::File(file, artifact) => Response::builder()
            .status(StatusCode::OK)
            .header(
                "Content-Type",
                artifact["mime"]
                    .as_str()
                    .unwrap_or("application/octet-stream"),
            )
            .header("Content-Length", artifact["bytes"].as_u64().unwrap_or(0))
            .header("Cache-Control", "no-store")
            .body(
                FileBody {
                    file,
                    remaining: artifact["bytes"].as_u64().unwrap_or(0),
                }
                .boxed(),
            )
            .unwrap(),
    }
}
async fn handle(
    request: Request<Incoming>,
    runs: Weak<ComfyRuns>,
    instance: Arc<str>,
    authorization: Arc<str>,
) -> Result<HttpResponse, Infallible> {
    let headers = request.headers();
    if !header(headers, "authorization")
        .is_some_and(|value| equal_token(value.as_bytes(), authorization.as_bytes()))
        || header(headers, "x-mixcat-instance") != Some(instance.as_ref())
        || headers
            .get("origin")
            .is_some_and(|value| !value.as_bytes().is_empty())
    {
        return Ok(response(
            StatusCode::FORBIDDEN,
            json!({"error":"Process authentication required."}),
        ));
    }
    let path = url::Url::parse("http://127.0.0.1")
        .and_then(|base| base.join(&request.uri().to_string()))
        .map(|url| url.path().to_owned());
    let Ok(path) = path else {
        return Ok(rejected());
    };
    let Some(runs) = runs.upgrade() else {
        return Ok(rejected());
    };
    let method = request.method().clone();
    if method == hyper::Method::GET && path == "/v1/connections" {
        return Ok(
            match tokio::task::spawn_blocking(move || runs.connections()).await {
                Ok(Ok(value)) => reply(Reply::Json(value)),
                _ => rejected(),
            },
        );
    }
    let Some(prompt) = header(headers, "x-mixcat-prompt").map(str::to_owned) else {
        return Ok(rejected());
    };
    let run = tokio::task::spawn_blocking({
        let runs = runs.clone();
        let instance = instance.clone();
        let prompt = prompt.clone();
        move || {
            let store = runs.store.lock().map_err(|_| ())?;
            let run = store.run_for_prompt(&prompt).map_err(|_| ())?.ok_or(())?;
            if run["observation"]["instanceId"] != instance.as_ref() {
                return Err(());
            }
            Ok::<_, ()>(run)
        }
    })
    .await;
    let Ok(Ok(run)) = run else {
        return Ok(rejected());
    };
    let needs_body = method == hyper::Method::POST
        && (path == "/v1/artifacts"
            || path == "/v1/jobs"
            || route_id(&path, "/v1/jobs/", "/stop").is_some());
    let value = if needs_body {
        match body(request).await {
            Ok(value) => Some(value),
            Err(()) => return Ok(rejected()),
        }
    } else {
        None
    };
    let result = tokio::task::spawn_blocking(move || {
        dispatch(
            runs,
            &instance,
            &prompt,
            &run,
            &method,
            &path,
            value.as_ref(),
        )
    })
    .await;
    Ok(match result {
        Ok(Ok(value)) => reply(value),
        _ => rejected(),
    })
}
fn dispatch(
    runs: Arc<ComfyRuns>,
    instance: &str,
    prompt: &str,
    run: &Value,
    method: &hyper::Method,
    path: &str,
    body: Option<&Value>,
) -> Result<Reply, String> {
    if method == hyper::Method::POST && path == "/v1/artifacts" {
        let body = body
            .and_then(Value::as_object)
            .ok_or("Relative reference path required.")?;
        let relative = body
            .get("relativePath")
            .and_then(Value::as_str)
            .ok_or("Relative reference path required.")?;
        let bytes = relative.as_bytes();
        if body.len() != 1
            || Path::new(relative).has_root()
            || bytes.len() > 1 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
        {
            return Err("Relative reference path required.".into());
        }
        let (root, input_root) = {
            let store = runs
                .store
                .lock()
                .map_err(|_| "Comfy storage unavailable.")?;
            let data = store
                .runtime_record(&format!("instance-data:{instance}"))?
                .and_then(|value| value.as_str().map(str::to_owned))
                .unwrap_or_else(|| ".mixcat/comfy/data".into());
            (
                store.root.clone(),
                comfy_artifacts::inside(&store.root, &store.root.join(data).join("input"))?,
            )
        };
        let file = comfy_artifacts::inside(
            &input_root,
            &comfy_artifacts::inside(&root, Path::new(relative))?,
        )?;
        let artifact = comfy_artifacts::register(&root, &file, false)?;
        if !artifact["mime"]
            .as_str()
            .is_some_and(|mime| mime.starts_with("image/"))
            || artifact["bytes"]
                .as_u64()
                .is_none_or(|bytes| bytes > 48 * 1024 * 1024)
        {
            return Err("Reference image required.".into());
        }
        runs.store
            .lock()
            .map_err(|_| "Comfy storage unavailable.")?
            .register_artifact(
                run["id"].as_str().ok_or("Run identity conflict.")?,
                &artifact,
            )?;
        return Ok(Reply::Json(artifact));
    }
    if method == hyper::Method::GET {
        if let Some(id) = route_id(path, "/v1/artifacts/", "") {
            let (root, artifact) = {
                let store = runs
                    .store
                    .lock()
                    .map_err(|_| "Comfy storage unavailable.")?;
                (
                    store.root.clone(),
                    store
                        .artifact(run["id"].as_str().ok_or("Run identity conflict.")?, id)?
                        .ok_or("Artifact identity conflict.")?,
                )
            };
            let path = comfy_artifacts::verified_path(&root, &artifact)?;
            let file =
                crate::files::checked_file(&path, true)?.ok_or("Artifact identity conflict.")?;
            return Ok(Reply::File(file, artifact));
        }
    }
    if method == hyper::Method::POST && path == "/v1/jobs" {
        let body = body.ok_or("Run identity conflict.")?;
        if body["instanceId"] != instance || body["promptId"] != prompt {
            return Err("Run identity conflict.".into());
        }
        return runs.submit(body).map(Reply::Json);
    }
    if method == hyper::Method::GET {
        if let Some(id) = route_id(path, "/v1/jobs/", "") {
            own_job(&runs, run, id)?;
            return runs.job(id).map(Reply::Json);
        }
    }
    if method == hyper::Method::POST {
        if let Some(id) = route_id(path, "/v1/jobs/", "/stop") {
            own_job(&runs, run, id)?;
            let body = body
                .and_then(Value::as_object)
                .ok_or("Invalid stop action.")?;
            let action = body
                .get("action")
                .and_then(Value::as_str)
                .ok_or("Invalid stop action.")?;
            if body.len() != 1 || !["stop_waiting", "cancel_remote"].contains(&action) {
                return Err("Invalid stop action.".into());
            }
            return runs.stop_job(id, action).map(Reply::Json);
        }
    }
    Ok(Reply::NotFound)
}
fn own_job(runs: &ComfyRuns, run: &Value, id: &str) -> Result<(), String> {
    if runs
        .store
        .lock()
        .map_err(|_| "Comfy storage unavailable.")?
        .provider_job(id)?
        .is_none_or(|job| job["runId"] != run["id"])
    {
        return Err("Job identity conflict.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
