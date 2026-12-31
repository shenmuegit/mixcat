//! One read-only loopback service supplies streaming bodies that Tauri's
//! buffered custom-scheme responder cannot represent. A capability is issued
//! only to the native view which owns a preview; closing it revokes the stream.
use super::{
    codec::{Codec, Playback},
    files, media,
    model::{Entry, Model},
    policy, preview,
};
use http_body_util::{BodyExt, Full};
use hyper::{
    body::{Body, Bytes, Frame, Incoming, SizeHint},
    Request, Response,
};
use std::{
    convert::Infallible,
    future::{poll_fn, Future},
    io::{self, Seek, SeekFrom},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, ReadBuf};

type ResponseBody = http_body_util::combinators::BoxBody<Bytes, io::Error>;
struct Shutdown {
    closed: AtomicBool,
    changed: tokio::sync::Notify,
}
pub struct Server {
    pub origin: String,
    shutdown: Arc<Shutdown>,
    codecs: Arc<Mutex<Option<Arc<Codec>>>>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.shutdown.closed.store(true, Ordering::Release);
        self.shutdown.changed.notify_one();
        let codec = self.codecs.lock().ok().and_then(|mut codecs| codecs.take());
        if let Some(codec) = codec {
            codec.shutdown();
        }
    }
}
impl Server {
    #[cfg(test)]
    fn with_codec(model: Weak<Mutex<Model>>, codec: Arc<Codec>) -> Result<Self, String> {
        Self::start(model, Some(codec))
    }
    pub fn new(model: Weak<Mutex<Model>>) -> Result<Self, String> {
        Self::start(model, None)
    }
    fn start(model: Weak<Mutex<Model>>, codec: Option<Arc<Codec>>) -> Result<Self, String> {
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .map_err(|error| error.to_string())?;
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let origin = format!(
            "http://{}",
            listener.local_addr().map_err(|error| error.to_string())?
        );
        let authority = origin.trim_start_matches("http://").to_owned();
        let shutdown = Arc::new(Shutdown {
            closed: AtomicBool::new(false),
            changed: tokio::sync::Notify::new(),
        });
        let signal = shutdown.clone();
        let codecs = Arc::new(Mutex::new(codec));
        let active_codecs = codecs.clone();
        let (ready, started) = std::sync::mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("mixcat-panel-media".into())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_io()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        let _ = ready.send(Err(error.to_string()));
                        return;
                    }
                };
                runtime.block_on(async move {
                    let listener = match tokio::net::TcpListener::from_std(listener) {
                        Ok(listener) => listener,
                        Err(error) => {
                            let _ = ready.send(Err(error.to_string()));
                            return;
                        }
                    };
                    if ready.send(Ok(())).is_err() {
                        return;
                    }
                    let connections = Arc::new(tokio::sync::Semaphore::new(16));
                    loop {
                        let wake = signal.changed.notified();
                        let mut wake = std::pin::pin!(wake);
                        let next = poll_fn(|cx| {
                            if signal.closed.load(Ordering::Acquire) {
                                return Poll::Ready(None);
                            }
                            if wake.as_mut().poll(cx).is_ready() {
                                return Poll::Ready(None);
                            }
                            listener.poll_accept(cx).map(Some)
                        })
                        .await;
                        let Some(Ok((socket, address))) = next else {
                            break;
                        };
                        if !address.ip().is_loopback() {
                            continue;
                        }
                        let Ok(permit) = connections.clone().try_acquire_owned() else {
                            continue;
                        };
                        let model = model.clone();
                        let authority = authority.clone();
                        let codecs = active_codecs.clone();
                        let cancellation = signal.clone();
                        tokio::spawn(async move {
                            let _permit = permit;
                            let service = hyper::service::service_fn(move |request| {
                                let model = model.clone();
                                let authority = authority.clone();
                                let codecs = codecs.clone();
                                let cancellation = cancellation.clone();
                                async move {
                                    Ok::<_, Infallible>(
                                        respond(request, &authority, model, codecs, cancellation)
                                            .await,
                                    )
                                }
                            });
                            let _ = hyper::server::conn::http1::Builder::new()
                                .keep_alive(false)
                                .max_headers(32)
                                .max_buf_size(8192)
                                .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                                .await;
                        });
                    }
                });
            })
            .map_err(|error| error.to_string())?;
        match started.recv_timeout(std::time::Duration::from_secs(3)) {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(error),
            Err(error) => {
                shutdown.closed.store(true, Ordering::Release);
                shutdown.changed.notify_one();
                return Err(error.to_string());
            }
        }
        Ok(Self {
            origin,
            shutdown,
            codecs,
        })
    }
    pub fn url(&self, entry: &Entry, uri: &str) -> Result<String, String> {
        if entry.media_token.is_empty() {
            return Err("Preview capability unavailable".into());
        }
        let url = url::Url::parse(uri).map_err(|_| "Invalid preview URL")?;
        let (id, path) = preview::parts(&url).ok_or("Invalid preview URL")?;
        if entry.panel["id"] != id {
            return Err("Invalid preview panel".into());
        }
        Ok(format!("{}/{id}/{}/{path}", self.origin, entry.media_token))
    }
}
fn empty(status: u16) -> Response<ResponseBody> {
    Response::builder()
        .status(status)
        .header("Content-Length", "0")
        .body(
            Full::new(Bytes::new())
                .map_err(|never| match never {})
                .boxed(),
        )
        .unwrap()
}
fn live(model: &Weak<Mutex<Model>>, id: &str, token: &str) -> bool {
    model.upgrade().is_some_and(|model| {
        model.lock().is_ok_and(|state| {
            !state.closed
                && state
                    .entry(id)
                    .is_some_and(|entry| !token.is_empty() && entry.media_token == token)
        })
    })
}
async fn respond(
    request: Request<Incoming>,
    authority: &str,
    model: Weak<Mutex<Model>>,
    codecs: Arc<Mutex<Option<Arc<Codec>>>>,
    cancellation: Arc<Shutdown>,
) -> Response<ResponseBody> {
    if request
        .headers()
        .get("host")
        .and_then(|value| value.to_str().ok())
        != Some(authority)
    {
        return empty(403);
    }
    if !matches!(request.method().as_str(), "GET" | "HEAD") {
        return empty(405);
    }
    let player = request.uri().query() == Some("player");
    let compatible = request.uri().query() == Some("compatible");
    if request.uri().query().is_some() && !player && !compatible {
        return empty(404);
    }
    let mut parts = request.uri().path().trim_start_matches('/').splitn(3, '/');
    let (Some(id), Some(token), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
        return empty(404);
    };
    let Some(state) = model.upgrade() else {
        return empty(404);
    };
    let entry = {
        let Ok(state) = state.lock() else {
            return empty(404);
        };
        if state.closed {
            return empty(404);
        }
        state
            .entry(id)
            .filter(|entry| {
                !token.is_empty() && entry.media_token == token && entry.panel["kind"] == "file"
            })
            .cloned()
    };
    let Some(entry) = entry else {
        return empty(404);
    };
    for header in ["origin", "referer"] {
        if let Some(value) = request.headers().get(header) {
            let Ok(value) = value.to_str() else {
                return empty(403);
            };
            if value == format!("http://{authority}{}?player", request.uri().path())
                || value == format!("http://{authority}")
            {
                continue;
            }
            if value != "null"
                && !url::Url::parse(value).is_ok_and(|url| {
                    url.origin().ascii_serialization() == preview::ORIGIN
                        && (url.path() == "/"
                            || preview::parts(&url).is_some_and(|(panel, _)| panel == id))
                })
            {
                return empty(403);
            }
        }
    }
    let uri = format!("{}/{id}/{path}", preview::ORIGIN);
    let Ok(path) = preview::resolve(&entry, &uri) else {
        return empty(403);
    };
    let Some(mut mime) = policy::preview_type(path.to_str().unwrap_or_default())
        .filter(|mime| mime.starts_with("video/") || mime.starts_with("audio/"))
    else {
        return empty(415);
    };
    if player {
        if entry.panel["path"].as_str() != path.to_str() {
            return empty(404);
        }
        let title = policy::escape_html(&path.file_name().unwrap_or_default().to_string_lossy());
        let html = preview::player(mime, &title, request.uri().path());
        return Response::builder()
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Content-Length", html.len().to_string())
            .header("Cache-Control", "no-store")
            .header("Content-Security-Policy", preview::csp(None))
            .body(
                Full::new(Bytes::from(html))
                    .map_err(|never| match never {})
                    .boxed(),
            )
            .unwrap();
    }
    let mut playback = None;
    let path = if compatible {
        if mime != "video/mp4" {
            return empty(415);
        }
        let root = entry.root.clone();
        let model = model.clone();
        let id = id.to_owned();
        let token = token.to_owned();
        let prepared = tokio::task::spawn_blocking(move || {
            let codec = {
                let mut codecs = codecs.lock().map_err(|_| "视频解码器不可用。".to_owned())?;
                if codecs.is_none() {
                    *codecs = Some(Codec::bundled()?);
                }
                codecs.as_ref().unwrap().clone()
            };
            let scope = format!("{id}:{token}");
            codec.prepare(
                &root,
                &path,
                &scope,
                Arc::new(move || {
                    !cancellation.closed.load(Ordering::Acquire) && live(&model, &id, &token)
                }),
            )
        })
        .await;
        match prepared {
            Ok(Ok(prepared)) => {
                let path = prepared.path.clone();
                playback = Some(prepared);
                mime = "video/webm";
                path
            }
            Ok(Err(error)) => {
                eprintln!("Video playback preparation failed: {error}");
                return empty(422);
            }
            Err(error) => {
                eprintln!("Video playback worker failed: {error}");
                return empty(500);
            }
        }
    } else {
        path
    };
    let Ok((mut file, record)) = files::open_checked(&entry.root, &path.to_string_lossy()) else {
        return empty(403);
    };
    if record.size > 9_007_199_254_740_991 {
        return empty(403);
    }
    let plan = media::plan(
        request.method().as_str(),
        request
            .headers()
            .get("range")
            .and_then(|value| value.to_str().ok()),
        record.size,
    );
    if file.seek(SeekFrom::Start(plan.start)).is_err() {
        return empty(403);
    }
    let mut response = Response::builder()
        .status(plan.status)
        .header("Content-Type", mime)
        .header("Content-Length", plan.length.to_string())
        .header("Accept-Ranges", "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Content-Security-Policy", preview::csp(None));
    if let Some(range) = plan.content_range {
        response = response.header("Content-Range", range);
    }
    let body = if plan.body {
        Stream {
            file: tokio::fs::File::from_std(file),
            remaining: plan.length,
            buffer: vec![0; 65536],
            model,
            id: id.into(),
            token: token.into(),
            _playback: playback,
        }
        .boxed()
    } else {
        Full::new(Bytes::new())
            .map_err(|never| match never {})
            .boxed()
    };
    response.body(body).unwrap()
}
struct Stream {
    file: tokio::fs::File,
    remaining: u64,
    buffer: Vec<u8>,
    model: Weak<Mutex<Model>>,
    id: String,
    token: String,
    _playback: Option<Arc<Playback>>,
}
impl Body for Stream {
    type Data = Bytes;
    type Error = io::Error;
    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        let this = self.get_mut();
        if this.remaining == 0 {
            return Poll::Ready(None);
        }
        if !live(&this.model, &this.id, &this.token) {
            this.remaining = 0;
            return Poll::Ready(Some(Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Preview closed",
            ))));
        }
        let capacity = (this.remaining as usize).min(this.buffer.len());
        let mut buffer = ReadBuf::new(&mut this.buffer[..capacity]);
        match Pin::new(&mut this.file).poll_read(cx, &mut buffer) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => {
                this.remaining = 0;
                Poll::Ready(Some(Err(error)))
            }
            Poll::Ready(Ok(())) => {
                let count = buffer.filled().len();
                if count == 0 {
                    this.remaining = 0;
                    return Poll::Ready(Some(Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Media file changed",
                    ))));
                }
                this.remaining -= count as u64;
                Poll::Ready(Some(Ok(Frame::data(Bytes::copy_from_slice(
                    buffer.filled(),
                )))))
            }
        }
    }
    fn is_end_stream(&self) -> bool {
        self.remaining == 0
    }
    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    fn request(url: &str, method: &str, extra: &str) -> (String, Vec<u8>) {
        let url = url::Url::parse(url).unwrap();
        let address = format!("{}:{}", url.host_str().unwrap(), url.port().unwrap());
        let mut socket = std::net::TcpStream::connect(&address).unwrap();
        socket
            .set_read_timeout(Some(std::time::Duration::from_secs(3)))
            .unwrap();
        write!(
            socket,
            "{method} {} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n{extra}\r\n",
            &url[url::Position::BeforePath..]
        )
        .unwrap();
        let mut bytes = Vec::new();
        socket.read_to_end(&mut bytes).unwrap();
        let split = bytes
            .windows(4)
            .position(|bytes| bytes == b"\r\n\r\n")
            .unwrap()
            + 4;
        (
            String::from_utf8_lossy(&bytes[..split]).into_owned(),
            bytes[split..].to_vec(),
        )
    }
    #[test]
    fn guarded_preview_streams_ranges_and_revokes_capability_when_view_closes() {
        let root = super::super::files::tests::fixture("media-server");
        let path = root.join("video.mp4");
        let bytes = (0..131080)
            .map(|index| (index % 251) as u8)
            .collect::<Vec<_>>();
        std::fs::write(&path, &bytes).unwrap();
        let id = files::id().unwrap();
        let label = format!("panel-{id}");
        let host = super::super::PanelHost::default();
        host.inner.lock().unwrap().entries.push(Entry {
            root: root.clone(),
            label: label.clone(),
            media_token: String::new(),
            panel: json!({"id":id,"kind":"file","path":path,"projectId":"p","sessionId":"s"}),
        });
        let uri = format!("{}/{id}/video.mp4", preview::ORIGIN);
        let response = preview::response(
            &host,
            "main",
            Request::builder().uri(&uri).body(Vec::new()).unwrap(),
        );
        assert_eq!(response.status(), 404);
        let response = preview::response(
            &host,
            &label,
            Request::builder().uri(&uri).body(Vec::new()).unwrap(),
        );
        assert_eq!(response.status(), 200);
        let document = String::from_utf8(response.body().clone()).unwrap();
        assert!(document.contains("<video controls"));
        let (url, origin) = host.media_url(&id, &uri).unwrap();
        let player = format!("{url}?player");
        let (headers, html) = request(&player, "GET", "");
        assert!(headers.starts_with("HTTP/1.1 200"));
        assert!(String::from_utf8_lossy(&html).contains("<video controls"));
        let (headers, _) = request(
            &url,
            "GET",
            &format!("Referer: {player}\r\nRange: bytes=0-8\r\n"),
        );
        assert!(headers.starts_with("HTTP/1.1 206"));
        assert!(response.headers()["Content-Security-Policy"]
            .to_str()
            .unwrap()
            .contains(&origin));
        let (headers, body) = request(&url, "GET", "Range: bytes=10-19\r\n");
        assert!(headers.starts_with("HTTP/1.1 206"), "{headers}");
        assert!(headers
            .to_ascii_lowercase()
            .contains("content-range: bytes 10-19/131080"));
        assert_eq!(body, bytes[10..20]);
        let (headers, body) = request(&url, "HEAD", "Range: bytes=10-19\r\n");
        assert!(headers.starts_with("HTTP/1.1 200"));
        assert!(headers
            .to_ascii_lowercase()
            .contains("content-length: 131080"));
        assert!(body.is_empty());
        assert!(request(&url, "GET", "Range: bytes=999999-\r\n")
            .0
            .starts_with("HTTP/1.1 416"));
        assert!(request(&url, "POST", "").0.starts_with("HTTP/1.1 405"));
        assert!(request(&url, "GET", "Origin: https://example.com\r\n")
            .0
            .starts_with("HTTP/1.1 403"));
        let token = host
            .inner
            .lock()
            .unwrap()
            .entry(&id)
            .unwrap()
            .media_token
            .clone();
        assert!(request(&url.replace(&token, "wrong"), "GET", "")
            .0
            .starts_with("HTTP/1.1 404"));
        let (file, record) = files::open_checked(&root, &path.to_string_lossy()).unwrap();
        let mut body = Stream {
            file: tokio::fs::File::from_std(file),
            remaining: record.size,
            buffer: vec![0; 65536],
            model: Arc::downgrade(&host.inner),
            id: id.clone(),
            token,
            _playback: None,
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime.block_on(async {
            let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
            assert_eq!(first.len(), 65536);
            host.inner.lock().unwrap().entries.clear();
            assert!(body.frame().await.unwrap().is_err());
        });
        assert!(request(&url, "GET", "").0.starts_with("HTTP/1.1 404"));
        drop(body);
        drop(host);
    }
    #[test]
    fn h264_compatible_route_returns_webm_while_original_range_keeps_original_bytes() {
        let root = super::super::files::tests::fixture("h264-loopback");
        let path = root.join("original.mp4");
        let original = std::fs::read(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../tests/fixtures/comfy-preview.mp4"),
        )
        .unwrap();
        std::fs::write(&path, &original).unwrap();
        let helper = super::super::files::normalized(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../node_modules/ffmpeg-static")
                .join(if cfg!(windows) {
                    "ffmpeg.exe"
                } else {
                    "ffmpeg"
                }),
        );
        let codec = super::super::codec::Codec::new(helper).unwrap();
        let host = super::super::PanelHost::default();
        let id = files::id().unwrap();
        host.inner.lock().unwrap().entries.push(Entry {
            root: root.clone(),
            label: format!("panel-{id}"),
            media_token: files::id().unwrap(),
            panel: json!({"id":id,"kind":"file","path":path}),
        });
        *host.server.lock().unwrap() =
            Some(Server::with_codec(Arc::downgrade(&host.inner), codec).unwrap());
        let (url, _) = host
            .media_url(&id, &format!("{}/{id}/original.mp4", preview::ORIGIN))
            .unwrap();
        let (headers, body) = request(&url, "GET", "Range: bytes=0-7\r\n");
        assert!(headers.starts_with("HTTP/1.1 206"));
        assert_eq!(body, original[..8]);
        let (headers, body) = request(&format!("{url}?compatible"), "GET", "");
        assert!(headers.starts_with("HTTP/1.1 200"), "{headers}");
        assert!(headers.to_lowercase().contains("content-type: video/webm"));
        assert_eq!(&body[..4], &[0x1a, 0x45, 0xdf, 0xa3]);
        let (range, part) = request(&format!("{url}?compatible"), "GET", "Range: bytes=0-3\r\n");
        assert!(range.starts_with("HTTP/1.1 206"));
        assert_eq!(part, &body[..4]);
        let (_, player) = request(&format!("{url}?player"), "GET", "");
        assert!(String::from_utf8_lossy(&player).contains("?compatible"));
        assert_eq!(std::fs::read(&path).unwrap(), original);
        host.inner.lock().unwrap().entries.clear();
        assert!(request(&format!("{url}?compatible"), "GET", "")
            .0
            .starts_with("HTTP/1.1 404"));
    }
}
