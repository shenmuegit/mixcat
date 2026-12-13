use crate::commands::{Dispatcher, Engine};
use mixcat_connection::{Endpoint, EngineLease};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

// The canvas store accepts scenes of up to 64 MiB. Keep the independent
// command envelope limit and leave room for the surrounding JSON fields.
const FRAME_LIMIT: u64 = 65 * 1024 * 1024;

fn serve_client(
    stream: TcpStream,
    dispatcher: &Arc<Engine>,
    endpoint: &Endpoint,
) -> Result<(), String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(120)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream);
    loop {
        let mut input = Vec::new();
        let size = (&mut reader)
            .take(FRAME_LIMIT + 1)
            .read_until(b'\n', &mut input)
            .map_err(|e| e.to_string())?;
        if size == 0 {
            return Ok(());
        }
        if size as u64 > FRAME_LIMIT {
            return Err("Engine request is too large".into());
        }
        let request: Value = serde_json::from_slice(&input).map_err(|e| e.to_string())?;
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let handshake = endpoint.handshake_reply(&request);
        let reply = if let Some(reply) = handshake.clone() {
            reply
        } else if !endpoint.authorized(&request["token"]) {
            json!({"id":id,"error":"Unauthorized engine connection"})
        } else {
            match dispatcher.request(&request) {
                Ok(result) => json!({"id":id,"result":result}),
                Err(error) => json!({"id":id,"error":error}),
            }
        };
        writeln!(reader.get_mut(), "{reply}").map_err(|e| e.to_string())?;
        reader.get_mut().flush().map_err(|e| e.to_string())?;
        if handshake.is_none() && !endpoint.authorized(&request["token"]) {
            return Ok(());
        }
    }
}

pub fn serve(root: &Path, background: bool) -> Result<(), String> {
    crate::paths::check_root(root)?;
    // Acquire ownership before loading stores, scheduled jobs or native sessions.
    let lease = EngineLease::acquire(root)?;
    let listener =
        TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|error| error.to_string())?;
    let dispatcher = Dispatcher::open(root)?;
    let dispatcher = Engine::new(dispatcher);
    let endpoint = lease.publish(listener.local_addr().map_err(|error| error.to_string())?)?;
    let active = Arc::new(AtomicUsize::new(0));
    // The launching user's inherited stdout pipe is the only secret handoff.
    if !background {
        println!("{}", endpoint.ready());
        io::stdout().flush().map_err(|e| e.to_string())?;
    }
    let mut refreshed = Instant::now();
    loop {
        if refreshed.elapsed() >= Duration::from_millis(500) {
            // Keep accepted work alive even if connection metadata cannot be written.
            let _ = lease.repair_record(&endpoint);
            refreshed = Instant::now();
        }
        let stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            Err(error) => return Err(error.to_string()),
        };
        stream
            .set_nonblocking(false)
            .map_err(|error| error.to_string())?;
        if active.fetch_add(1, Ordering::AcqRel) >= 16 {
            active.fetch_sub(1, Ordering::AcqRel);
            continue;
        }
        let slot = ConnectionSlot(Arc::clone(&active));
        let dispatcher = Arc::clone(&dispatcher);
        let endpoint = endpoint.clone();
        let _ = thread::Builder::new()
            .name("mixcat-engine-connection".into())
            .spawn(move || {
                let _slot = slot;
                let _ = serve_client(stream, &dispatcher, &endpoint);
            });
    }
}

struct ConnectionSlot(Arc<AtomicUsize>);
impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
