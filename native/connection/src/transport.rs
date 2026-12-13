use super::*;
use std::{
    io::{self, Read, Write},
    net::TcpStream,
    time::{Duration, Instant},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
struct ResponseFrame {
    stream: TcpStream,
    deadline: Instant,
    buffer: [u8; 16384],
    position: usize,
    available: usize,
    terminated: bool,
}
impl ResponseFrame {
    fn new(stream: TcpStream, timeout: Duration) -> Self {
        Self {
            stream,
            deadline: Instant::now() + timeout,
            buffer: [0; 16384],
            position: 0,
            available: 0,
            terminated: false,
        }
    }
}
impl Read for ResponseFrame {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() {
            return Ok(0);
        }
        if self.position == self.available {
            if self.terminated {
                return Ok(0);
            }
            let remaining = self
                .deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::TimedOut, "Engine response deadline exceeded")
                })?;
            self.stream.set_read_timeout(Some(remaining))?;
            let count = self.stream.read(&mut self.buffer)?;
            self.position = 0;
            match self.buffer[..count].iter().position(|byte| *byte == b'\n') {
                Some(end) => {
                    self.available = end;
                    self.terminated = true;
                }
                None => self.available = count,
            }
            if self.available == 0 {
                return Ok(0);
            }
        }
        let count = output.len().min(self.available - self.position);
        output[..count].copy_from_slice(&self.buffer[self.position..self.position + count]);
        self.position += count;
        Ok(count)
    }
}
fn read_reply(stream: &TcpStream, id: &Value, timeout: Duration) -> Result<Value, String> {
    let mut response = ResponseFrame::new(
        stream
            .try_clone()
            .map_err(|_| "Could not read the engine response")?,
        timeout,
    );
    let reply: Value = serde_json::from_reader(&mut response).map_err(|error| {
        if matches!(
            error.io_error_kind(),
            Some(io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)
        ) {
            "Could not read the engine response within its deadline"
        } else {
            "Invalid engine response"
        }
    })?;
    if !response.terminated {
        return Err("The engine response ended before its frame terminator".into());
    }
    if reply["id"] != *id {
        return Err("The engine response belongs to another request".into());
    }
    Ok(reply)
}
fn encode(request: &Value) -> Result<Vec<u8>, String> {
    let mut body = serde_json::to_vec(request).map_err(|_| "Invalid engine request")?;
    if body.len() as u64 >= FRAME_LIMIT {
        return Err("Engine request is too large".into());
    }
    body.push(b'\n');
    Ok(body)
}
fn send(stream: &mut TcpStream, body: &[u8]) -> Result<(), String> {
    stream
        .write_all(body)
        .and_then(|_| stream.flush())
        .map_err(|_| "Could not send the engine request; query its receipt before retrying".into())
}
fn open(endpoint: &Endpoint, timeout: Duration) -> Result<TcpStream, String> {
    if timeout.is_zero() {
        return Err("Invalid engine response timeout".into());
    }
    let stream = TcpStream::connect_timeout(&endpoint.address, CONNECT_TIMEOUT.min(timeout))
        .map_err(|_| "Could not connect to the independent engine")?;
    stream
        .set_write_timeout(Some(CONNECT_TIMEOUT))
        .map_err(|_| "Could not set the engine write timeout")?;
    Ok(stream)
}
fn handshake(stream: &mut TcpStream, endpoint: &Endpoint, timeout: Duration) -> Result<(), String> {
    let nonce = random_hex_32_bytes()?;
    let request = json!({"id":"engine-handshake","handshake":{"nonce":nonce,"instanceId":endpoint.instance_id}});
    send(stream, &encode(&request)?)?;
    let reply = read_reply(stream, &request["id"], timeout)?;
    if !reply["result"]["proof"]
        .as_str()
        .is_some_and(|proof| equal(proof, &endpoint.proof(&nonce)))
    {
        return Err("The independent engine identity could not be verified".into());
    }
    Ok(())
}
pub(crate) fn authenticate(endpoint: &Endpoint) -> Result<(), String> {
    let mut stream = open(endpoint, CONNECT_TIMEOUT)?;
    handshake(&mut stream, endpoint, CONNECT_TIMEOUT)
}
/// Authenticates the server on the same socket before sending a native request.
/// The operation is attempted once; callers reconcile an unknown write by ID.
pub fn exchange(
    endpoint: &Endpoint,
    mut request: Value,
    timeout: Duration,
) -> Result<Value, String> {
    if !request.is_object() {
        return Err("Invalid engine request".into());
    }
    request["token"] = json!(endpoint.token);
    let body = encode(&request)?;
    let mut stream = open(endpoint, timeout)?;
    if endpoint.identified {
        handshake(&mut stream, endpoint, CONNECT_TIMEOUT.min(timeout))?;
    }
    send(&mut stream, &body)?;
    let reply = read_reply(&stream, &request["id"], timeout)?;
    match (reply.get("result"), reply.get("error")) {
        (Some(result), None) => Ok(result.clone()),
        (None, Some(Value::String(error)))
            if error.len() <= 1024 && !error.contains(&endpoint.token) =>
        {
            Err(error.clone())
        }
        _ => Err("The engine returned an invalid result".into()),
    }
}
