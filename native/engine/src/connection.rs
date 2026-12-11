use crate::commands::Dispatcher;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

const FRAME_LIMIT: u64 = 4_100_000;

fn authorized(provided: &Value, secret: &str) -> bool {
    let Some(token) = provided.as_str() else {
        return false;
    };
    if token.len() != secret.len() {
        return false;
    }
    token
        .bytes()
        .zip(secret.bytes())
        .fold(0u8, |different, (a, b)| different | (a ^ b))
        == 0
}

fn serve_client(
    stream: TcpStream,
    dispatcher: &Mutex<Dispatcher>,
    secret: &str,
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
        let reply = if !authorized(&request["token"], secret) {
            json!({"id":id,"error":"Unauthorized engine connection"})
        } else {
            let result = {
                let mut engine = dispatcher
                    .lock()
                    .map_err(|_| "Engine command state is unavailable")?;
                if let Some(envelope) = request.get("envelope") {
                    engine.command(envelope)
                } else if let Some(inspect_id) = request.get("inspectId").and_then(Value::as_str) {
                    Ok(engine.inspect(inspect_id))
                } else {
                    Err("Unknown engine request".into())
                }
            };
            match result {
                Ok(result) => json!({"id":id,"result":result}),
                Err(error) => json!({"id":id,"error":error}),
            }
        };
        writeln!(reader.get_mut(), "{reply}").map_err(|e| e.to_string())?;
        reader.get_mut().flush().map_err(|e| e.to_string())?;
        if !authorized(&request["token"], secret) {
            return Ok(());
        }
    }
}

pub fn serve(dispatcher: Dispatcher) -> Result<(), String> {
    let listener =
        TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())?;
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    let secret: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let dispatcher = Arc::new(Mutex::new(dispatcher));
    let active = Arc::new(AtomicUsize::new(0));
    // The launching user's inherited stdout pipe is the only secret handoff.
    println!(
        "{}",
        json!({"type":"ready","address":listener.local_addr().map_err(|e|e.to_string())?.to_string(),"token":secret})
    );
    io::stdout().flush().map_err(|e| e.to_string())?;
    for stream in listener.incoming() {
        let stream = stream.map_err(|e| e.to_string())?;
        if active.fetch_add(1, Ordering::AcqRel) >= 16 {
            active.fetch_sub(1, Ordering::AcqRel);
            continue;
        }
        let slot = ConnectionSlot(Arc::clone(&active));
        let dispatcher = Arc::clone(&dispatcher);
        let secret = secret.clone();
        let _ = thread::Builder::new()
            .name("mixcat-engine-connection".into())
            .spawn(move || {
                let _slot = slot;
                let _ = serve_client(stream, &dispatcher, &secret);
            });
    }
    Ok(())
}

struct ConnectionSlot(Arc<AtomicUsize>);
impl Drop for ConnectionSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
