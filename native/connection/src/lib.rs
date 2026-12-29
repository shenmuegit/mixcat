use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{net::SocketAddr, path::PathBuf};
mod codex;
mod registry;
mod transport;
#[cfg(windows)]
mod windows_spawn;
pub use codex::{agent_executable, antigravity_executable, codex_executable};
pub use registry::{connect_or_start, state_directory, EngineLease};
pub use transport::exchange;
pub const FRAME_LIMIT: u64 = 65 * 1024 * 1024;

#[derive(Clone)]
pub struct Endpoint {
    pub address: SocketAddr,
    pub pid: u32,
    pub instance_id: String,
    token: String,
    workbench: PathBuf,
    executable: PathBuf,
    identified: bool,
}
fn random_hex_32_bytes() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not create the engine capability")?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
fn is_hex_32_bytes(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}
fn equal(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}
impl Endpoint {
    /// Trusted launcher handoff used by existing verification adapters only.
    pub fn from_ready(body: &str) -> Result<Self, String> {
        if body.len() > 2048 {
            return Err("Engine readiness data is too large".into());
        }
        let value: Value =
            serde_json::from_str(body).map_err(|_| "Invalid engine readiness data")?;
        if value["type"] != "ready" {
            return Err("Invalid engine readiness type".into());
        }
        let address = value["address"]
            .as_str()
            .ok_or("Missing engine address")?
            .parse::<SocketAddr>()
            .map_err(|_| "Invalid engine address")?;
        if !address.ip().is_loopback() || address.port() == 0 {
            return Err("The engine address must be a loopback endpoint".into());
        }
        let token = value["token"]
            .as_str()
            .filter(|value| is_hex_32_bytes(value))
            .ok_or("Invalid engine token")?;
        Ok(Self {
            address,
            token: token.into(),
            pid: value["pid"].as_u64().unwrap_or(0) as u32,
            instance_id: value["instanceId"].as_str().unwrap_or("").into(),
            workbench: PathBuf::new(),
            executable: PathBuf::new(),
            identified: false,
        })
    }
    /// Native capability: never serialize this value into a renderer or public log.
    pub fn ready(&self) -> Value {
        json!({"type":"ready","protocol":1,"address":self.address.to_string(),"token":self.token,"pid":self.pid,"instanceId":self.instance_id,"workbench":self.workbench,"executable":self.executable})
    }
    pub fn authorized(&self, provided: &Value) -> bool {
        provided
            .as_str()
            .is_some_and(|value| equal(value, &self.token))
    }
    fn proof(&self, nonce: &str) -> String {
        let input = serde_json::to_vec(&json!([
            1,
            nonce,
            self.address.to_string(),
            self.pid,
            self.instance_id,
            self.workbench,
            self.executable
        ]))
        .unwrap();
        let mut inner_pad = [0x36u8; 64];
        let mut outer_pad = [0x5cu8; 64];
        for (index, byte) in self.token.bytes().enumerate() {
            inner_pad[index] ^= byte;
            outer_pad[index] ^= byte;
        }
        let mut inner = Sha256::new();
        inner.update(inner_pad);
        inner.update(input);
        let mut outer = Sha256::new();
        outer.update(outer_pad);
        outer.update(inner.finalize());
        format!("{:x}", outer.finalize())
    }
    pub fn handshake_reply(&self, request: &Value) -> Option<Value> {
        let challenge = request.get("handshake")?;
        let valid = challenge["nonce"].as_str().is_some_and(is_hex_32_bytes)
            && challenge["instanceId"] == self.instance_id;
        Some(if valid {
            json!({"id":request["id"],"result":{"proof":self.proof(challenge["nonce"].as_str().unwrap())}})
        } else {
            json!({"id":request["id"],"error":"Engine identity does not match"})
        })
    }
}

/// Keys accepted by both sides of the ComfyUI storage preflight.
pub fn is_workflow_key(key: &str) -> bool {
    key.starts_with("Comfy.Workflow.")
        || [
            "Comfy.OpenWorkflowsPaths",
            "Comfy.ActiveWorkflowIndex",
            "Comfy.PreviousWorkflow",
            "workflow",
        ]
        .iter()
        .any(|prefix| {
            key.strip_prefix(prefix)
                .is_some_and(|tail| tail.is_empty() || tail.starts_with(':'))
        })
}

#[cfg(test)]
mod tests;
