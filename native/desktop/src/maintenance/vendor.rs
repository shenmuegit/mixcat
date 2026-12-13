use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
pub const KEY: &str = "FAKE_Task10_LOCAL_ONLY_619138";
#[derive(Default)]
pub struct Counts {
    pub image: AtomicUsize,
    pub text: AtomicUsize,
    pub video: AtomicUsize,
}
pub struct Vendor {
    pub origin: String,
    pub counts: Arc<Counts>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Vendor {
    pub fn start() -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let origin = format!(
            "http://{}",
            listener.local_addr().map_err(|e| e.to_string())?
        );
        let stop = Arc::new(AtomicBool::new(false));
        let counts = Arc::new(Counts::default());
        let shutdown = stop.clone();
        let log = counts.clone();
        let worker = thread::spawn(move || {
            while !shutdown.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let result = serve(&mut stream, &log);
                        let (status, value) = match result {
                            Ok(v) => (200, v),
                            Err(e) => (400, json!({"error":{"message":e}})),
                        };
                        let body = value.to_string();
                        let _=write!(stream,"HTTP/1.1 {status} Result\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            origin,
            counts,
            stop,
            worker: Some(worker),
        })
    }
}
impl Drop for Vendor {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
fn serve(stream: &mut TcpStream, counts: &Counts) -> Result<Value, String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    let header;
    loop {
        let mut buffer = [0; 4096];
        let size = stream.read(&mut buffer).map_err(|e| e.to_string())?;
        if size == 0 {
            return Err("Incomplete fixture request".into());
        }
        bytes.extend_from_slice(&buffer[..size]);
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("Fixture request too large".into());
        }
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            header = end + 4;
            break;
        }
    }
    let headers = std::str::from_utf8(&bytes[..header]).map_err(|e| e.to_string())?;
    let lines = headers.lines().collect::<Vec<_>>();
    let route = lines[0].split_whitespace().nth(1).unwrap_or("").to_owned();
    if !lines[0].starts_with("POST ")
        || !lines.iter().any(|line| {
            line.split_once(':').is_some_and(|(name, value)| {
                name.eq_ignore_ascii_case("authorization")
                    && value.trim() == format!("Bearer {KEY}")
            })
        })
    {
        return Err("Fixture authentication failed".into());
    }
    let length = lines
        .iter()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            (name.eq_ignore_ascii_case("content-length"))
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .filter(|len| *len <= 8 * 1024 * 1024)
        .ok_or("Missing bounded request length")?;
    while bytes.len() < header + length {
        let mut buffer = [0; 8192];
        let size = stream.read(&mut buffer).map_err(|e| e.to_string())?;
        if size == 0 {
            return Err("Incomplete fixture body".into());
        }
        bytes.extend_from_slice(&buffer[..size]);
    }
    let body: Value =
        serde_json::from_slice(&bytes[header..header + length]).map_err(|e| e.to_string())?;
    respond(&route, &body, counts)
}
pub fn respond(route: &str, body: &Value, counts: &Counts) -> Result<Value, String> {
    if !route.ends_with("/images/generations") {
        if route.contains("chat") {
            counts.text.fetch_add(1, Ordering::AcqRel);
        } else {
            counts.video.fetch_add(1, Ordering::AcqRel);
        }
        return Err("Unexpected generation capability".into());
    }
    if body["model"] != "native-image-model"
        || !body["prompt"].as_str().is_some_and(|s| !s.is_empty())
    {
        return Err("Unexpected image model or prompt".into());
    }
    let image = body["image"][0]
        .as_str()
        .and_then(|s| s.strip_prefix("data:image/png;base64,"))
        .ok_or("Missing native PNG reference")?;
    if counts.image.fetch_add(1, Ordering::AcqRel) >= 2 {
        return Err("Only two image creates authorized".into());
    }
    Ok(json!({"data":[{"b64_json":image}]}))
}
