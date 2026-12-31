use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;
mod download;
mod video;

const IMAGE_LIMIT: u64 = 64 * 1024 * 1024;
const VIDEO_LIMIT: u64 = 512 * 1024 * 1024;
#[derive(Clone, Copy)]
struct MediaType {
    mime: &'static str,
    extension: &'static str,
    kind: &'static str,
}
fn media_type(bytes: &[u8]) -> Option<MediaType> {
    let (mime, extension, kind) = if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) {
        ("image/png", "png", "image")
    } else if bytes.starts_with(&[255, 216, 255]) {
        ("image/jpeg", "jpg", "image")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("image/webp", "webp", "image")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        ("image/gif", "gif", "image")
    } else if bytes.get(4..8) == Some(b"ftyp") {
        ("video/mp4", "mp4", "video")
    } else if bytes.starts_with(&[26, 69, 223, 163]) {
        ("video/webm", "webm", "video")
    } else {
        return None;
    };
    Some(MediaType {
        mime,
        extension,
        kind,
    })
}
fn contains(bytes: &[u8], secret: &[u8]) -> bool {
    secret.is_empty() || bytes.windows(secret.len()).any(|part| part == secret)
}
fn decode_base64(text: &str, limit: u64) -> Result<Vec<u8>, ()> {
    if text.len() as u64 > limit.div_ceil(3) * 4 || text.len() % 4 != 0 {
        return Err(());
    }
    let unpadded = text.trim_end_matches('=');
    if text.len() - unpadded.len() > 2
        || !unpadded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/".contains(&byte))
    {
        return Err(());
    }
    let config = base64::engine::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true);
    let bytes = base64::engine::GeneralPurpose::new(&base64::alphabet::STANDARD, config)
        .decode(text)
        .map_err(|_| ())?;
    if bytes.len() as u64 > limit {
        return Err(());
    }
    Ok(bytes)
}
fn decode_uri(text: &str) -> Option<String> {
    let mut decoded = Vec::new();
    let mut index = 0;
    let bytes = text.as_bytes();
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let digit = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
            decoded.push(digit(*bytes.get(index + 1)?)? * 16 + digit(*bytes.get(index + 2)?)?);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}
fn image_model(model: &str) -> Option<(usize, &'static [&'static str], u64, u64)> {
    Some(match model {
        "doubao-seedream-5-0-pro-260628" | "doubao-seedream-5-0-flash-260915" => {
            (10, &["1K", "1.5K", "2K"], 921600, 4624220)
        }
        "doubao-seedream-4-5-251128" => (14, &["2K", "4K"], 3686400, 16777216),
        "doubao-seedream-4-0-250828" => (14, &["1K", "2K", "4K"], 921600, 16777216),
        _ => return None,
    })
}

type ProviderResult = Result<Value, Value>;
fn failure(code: &str, outcome: &str) -> Value {
    json!({"code":code,"outcome":outcome,"message":format!("Provider {}.",code.replace('_'," "))})
}
fn invalid() -> Value {
    failure("invalid_input", "not_submitted")
}
fn required(value: &Value) -> Result<&str, Value> {
    value
        .as_str()
        .filter(|text| !crate::session_model::js_trim(text).is_empty())
        .ok_or_else(invalid)
}
fn token(value: &Value, key: &str) -> Option<String> {
    let text = if let Some(text) = value.as_str() {
        text.to_owned()
    } else if value.is_number() {
        mixcat_engine::store::javascript_json(value, false)
    } else {
        return None;
    };
    (text.len() <= 128
        && !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
        && !text.contains(key))
    .then_some(text)
}
fn zero(value: &Value) -> bool {
    value.as_f64() == Some(0.0)
}
fn first<'a>(values: &[Option<&'a Value>]) -> Option<&'a Value> {
    values
        .iter()
        .filter_map(|value| *value)
        .find(|value| !value.is_null())
}
fn creation_outcome(
    vendor: Option<&str>,
    http: Option<&Value>,
    base: Option<&Value>,
) -> &'static str {
    let status = http.and_then(js_number).unwrap_or(f64::NAN);
    let base_rejected = base
        .and_then(Value::as_f64)
        .is_some_and(|value| [1002.0, 1004.0, 1008.0, 1026.0, 2013.0].contains(&value));
    let vendor_rejected = vendor.is_some_and(|value| {
        [
            "InvalidParameter",
            "MissingParameter",
            "AuthenticationError",
            "Unauthorized",
            "RateLimitExceeded",
        ]
        .iter()
        .any(|prefix| value == *prefix || value.starts_with(&format!("{prefix}.")))
    });
    if (400.0..500.0).contains(&status) && status != 408.0 || base_rejected || vendor_rejected {
        "rejected"
    } else {
        "submission_unknown"
    }
}
fn js_number(value: &Value) -> Option<f64> {
    if value.is_null() {
        Some(0.0)
    } else if let Some(value) = value.as_f64() {
        Some(value)
    } else if let Some(value) = value.as_bool() {
        Some(if value { 1.0 } else { 0.0 })
    } else {
        value.as_str().and_then(|text| {
            if crate::session_model::js_trim(text).is_empty() {
                Some(0.0)
            } else {
                text.parse().ok()
            }
        })
    }
}
fn network(error: ureq::Error, outcome: &str) -> Value {
    failure(
        if matches!(error, ureq::Error::Timeout(_)) {
            "timeout"
        } else {
            "network_error"
        },
        outcome,
    )
}
fn agent(timeout: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_millis(timeout)))
        .build()
        .into()
}
fn connection_key(connection: &Value) -> Result<&str, Value> {
    connection["key"]
        .as_str()
        .filter(|key| !key.is_empty() && !key.contains(['\r', '\n']))
        .ok_or_else(invalid)
}
fn endpoint(connection: &Value, prefix: &str, path: &str) -> Result<String, Value> {
    connection_key(connection)?;
    let mut url = Url::parse(
        connection["profile"]["baseUrl"]
            .as_str()
            .ok_or_else(invalid)?,
    )
    .map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    let base = url.path().trim_end_matches('/');
    let suffix_version = base.rsplit('/').next().unwrap_or("");
    if suffix_version.strip_prefix('v').is_some_and(|version| {
        !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit())
    }) && !base.ends_with(prefix)
    {
        return Err(invalid());
    }
    let (path, query) = path
        .split_once('?')
        .map_or((path, None), |(path, query)| (path, Some(query)));
    let target = format!(
        "{}{}{}",
        base,
        if base.ends_with(prefix) { "" } else { prefix },
        path
    );
    url.set_path(&target);
    url.set_query(query);
    Ok(url.to_string())
}
fn selected_model(connection: &Value, kind: &str, input: &Value) -> Result<String, Value> {
    required(
        input
            .get("model")
            .unwrap_or(&connection["profile"]["models"][kind]),
    )
    .map(str::to_owned)
}

pub struct ComfyProviders {
    pub project_root: PathBuf,
    create_ms: u64,
    query_ms: u64,
    download_ms: u64,
}

impl ComfyProviders {
    pub fn new(root: impl AsRef<Path>) -> Result<Self, Value> {
        Self::with_timeouts(root, &json!({}))
    }
    pub fn with_timeouts(root: impl AsRef<Path>, timeouts: &Value) -> Result<Self, Value> {
        crate::paths::check_root(root.as_ref()).map_err(|_| invalid())?;
        if !root.as_ref().is_dir() {
            return Err(invalid());
        }
        let root = root.as_ref().canonicalize().map_err(|_| invalid())?;
        #[cfg(windows)]
        let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
        crate::paths::check_root(&root).map_err(|_| invalid())?;
        let mut values = Vec::new();
        for (name, max) in [
            ("createMs", 120_000),
            ("queryMs", 30_000),
            ("downloadMs", 300_000),
        ] {
            let value = match timeouts.get(name) {
                Some(value) => value
                    .as_f64()
                    .filter(|value| value.fract() == 0.0 && *value >= 1.0 && *value <= max as f64)
                    .map(|value| value as u64)
                    .ok_or_else(invalid)?,
                None => max,
            };
            values.push(value);
        }
        Ok(Self {
            project_root: root,
            create_ms: values[0],
            query_ms: values[1],
            download_ms: values[2],
        })
    }
    fn request(
        &self,
        connection: &Value,
        prefix: &str,
        path: &str,
        method: &str,
        body: Option<&Value>,
        operation: &str,
        limit: u64,
    ) -> ProviderResult {
        let url = endpoint(connection, prefix, path)?;
        let key = connection_key(connection)?;
        let body = body.map(|body| mixcat_engine::store::javascript_json(body, false));
        let request_limit =
            if connection["profile"]["protocol"] == "vidu" && path == "/reference2video" {
                20
            } else {
                64
            } * 1024
                * 1024;
        if body.as_ref().is_some_and(|body| body.len() > request_limit) {
            return Err(invalid());
        }
        let uncertain = match operation {
            "create" => "submission_unknown",
            "query" => "remote_task_retained",
            _ => "operation_unknown",
        };
        let client = agent(if operation == "create" {
            self.create_ms
        } else {
            self.query_ms
        });
        let auth = format!(
            "{} {key}",
            if connection["profile"]["protocol"] == "vidu" {
                "Token"
            } else {
                "Bearer"
            }
        );
        let response = match method {
            "POST" => client
                .post(&url)
                .header("Authorization", &auth)
                .header("Content-Type", "application/json")
                .send(body.as_deref().unwrap_or("")),
            "DELETE" => client.delete(&url).header("Authorization", &auth).call(),
            _ => client.get(&url).header("Authorization", &auth).call(),
        };
        let mut response = response.map_err(|error| network(error, uncertain))?;
        let status = response.status().as_u16();
        let mut extra = json!({"httpStatus":status});
        if let Some(retry) = response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
        {
            let seconds = if !retry.is_empty() && retry.bytes().all(|byte| byte.is_ascii_digit()) {
                retry.parse::<f64>().ok()
            } else {
                chrono::DateTime::parse_from_rfc2822(retry)
                    .ok()
                    .map(|date| {
                        ((date.timestamp_millis() - chrono::Utc::now().timestamp_millis()) as f64
                            / 1000.0)
                            .ceil()
                            .max(0.0)
                    })
            };
            if let Some(seconds) = seconds.filter(|seconds| seconds.is_finite()) {
                extra["retryAfterSeconds"] = json!(seconds.min(86400.0) as u64);
            }
        }
        let enrich = |code: &str, outcome: &str, vendor: Option<String>| {
            let mut value = failure(code, outcome);
            for (name, item) in extra.as_object().unwrap() {
                value[name] = item.clone();
            }
            if let Some(vendor) = vendor {
                value["vendorCode"] = json!(vendor);
            }
            value
        };
        if !(200..300).contains(&status) {
            let vendor = response
                .body_mut()
                .with_config()
                .limit(64 * 1024)
                .read_to_vec()
                .ok()
                .and_then(|body| {
                    serde_json::from_str::<Value>(&String::from_utf8_lossy(&body)).ok()
                })
                .and_then(|body| {
                    first(&[
                        body["error"].get("code"),
                        body["error"].get("type"),
                        body["base_resp"].get("status_code"),
                        body.get("code"),
                    ])
                    .and_then(|value| token(value, key))
                });
            return Err(enrich(
                "http_error",
                if operation == "create" && (400..500).contains(&status) && status != 408 {
                    "rejected"
                } else {
                    uncertain
                },
                vendor,
            ));
        }
        if response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<f64>().ok())
            .is_some_and(|length| length > limit as f64)
        {
            return Err(enrich("malformed_response", uncertain, None));
        }
        let bytes = response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|error| {
                if matches!(error, ureq::Error::Timeout(_)) {
                    network(error, uncertain)
                } else {
                    enrich("malformed_response", uncertain, None)
                }
            })?;
        let data = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes))
            .map_err(|_| enrich("malformed_response", uncertain, None))?;
        if !data.is_object() {
            return Err(enrich("malformed_response", uncertain, None));
        }
        let ark_failure = operation == "query"
            && connection["profile"]["protocol"] == "ark"
            && data["status"] == "failed"
            && data["id"].is_string();
        let vendor = data
            .get("error")
            .filter(|value| value.is_object() && !ark_failure);
        let base = data.get("base_resp").filter(|value| value.is_object());
        if vendor.is_some()
            || base.is_some_and(|value| !zero(&value["status_code"]))
            || data.get("code").is_some_and(|value| !zero(value))
        {
            let code = first(&[
                vendor.and_then(|value| value.get("code")),
                vendor.and_then(|value| value.get("type")),
                base.and_then(|value| value.get("status_code")),
                data.get("code"),
            ])
            .and_then(|value| token(value, key));
            let outcome = if operation == "create" {
                creation_outcome(
                    code.as_deref(),
                    first(&[
                        vendor.and_then(|value| value.get("http_code")),
                        data.get("code"),
                    ]),
                    base.and_then(|value| value.get("status_code")),
                )
            } else {
                uncertain
            };
            return Err(enrich("vendor_error", outcome, code));
        }
        Ok(data)
    }
    pub fn generate_text(&self, connection: &Value, input: &Value) -> ProviderResult {
        if connection["profile"]["protocol"] == "vidu" {
            return Err(invalid());
        }
        let messages = input["messages"]
            .as_array()
            .filter(|messages| !messages.is_empty())
            .ok_or_else(invalid)?;
        let mut body_messages = Vec::new();
        for message in messages {
            if !matches!(
                message["role"].as_str(),
                Some("system" | "user" | "assistant")
            ) {
                return Err(invalid());
            }
            required(&message["content"])?;
            body_messages.push(json!({"role":message["role"],"content":message["content"]}));
        }
        if input.get("temperature").is_some_and(|value| {
            value
                .as_f64()
                .is_none_or(|value| !(0.0..=1.0).contains(&value))
        }) || input.get("maxTokens").is_some_and(|value| {
            value
                .as_f64()
                .is_none_or(|value| value.fract() != 0.0 || value < 1.0)
        }) {
            return Err(invalid());
        }
        let mut body = json!({"model":selected_model(connection,"text",input)?,"messages":body_messages,"stream":false});
        if let Some(value) = input.get("temperature") {
            body["temperature"] = value.clone();
        }
        if let Some(value) = input.get("maxTokens") {
            body["max_tokens"] = value.clone();
        }
        let data = self.request(
            connection,
            if connection["profile"]["protocol"] == "ark" {
                "/api/v3"
            } else {
                "/v1"
            },
            "/chat/completions",
            "POST",
            Some(&body),
            "create",
            2 * 1024 * 1024,
        )?;
        let text = data["choices"][0]["message"]["content"]
            .as_str()
            .ok_or_else(|| failure("malformed_response", "submission_unknown"))?;
        Ok(json!(
            text.replace(connection_key(connection)?, "[redacted]")
        ))
    }
    fn references(&self, references: Option<&Value>, limit: u64) -> Result<Vec<String>, Value> {
        let references = match references {
            Some(value) => value.as_array().ok_or_else(invalid)?.as_slice(),
            None => &[],
        };
        let mut total = 0.0;
        for reference in references {
            total += reference["bytes"].as_f64().unwrap_or(f64::INFINITY);
        }
        if total > (48 * 1024 * 1024) as f64 {
            return Err(invalid());
        }
        let mut images = Vec::new();
        for reference in references {
            let path = reference["relativePath"].as_str().ok_or_else(invalid)?;
            let expected = reference["bytes"]
                .as_f64()
                .filter(|bytes| bytes.fract() == 0.0 && *bytes >= 1.0 && *bytes <= limit as f64)
                .ok_or_else(invalid)? as u64;
            let path = crate::comfy_artifacts::inside(&self.project_root, Path::new(path))
                .map_err(|_| invalid())?;
            let file = crate::files::checked_file(&path, true)
                .map_err(|_| invalid())?
                .ok_or_else(invalid)?;
            let mut bytes = Vec::new();
            file.take(expected + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| invalid())?;
            if bytes.len() as u64 != expected {
                return Err(invalid());
            }
            let media = media_type(&bytes)
                .filter(|media| media.kind == "image" && reference["mime"] == media.mime)
                .ok_or_else(invalid)?;
            if reference["sha256"] != format!("{:x}", Sha256::digest(&bytes)) {
                return Err(invalid());
            }
            images.push(format!(
                "data:{};base64,{}",
                media.mime,
                base64::engine::general_purpose::STANDARD.encode(bytes)
            ));
        }
        Ok(images)
    }
    fn media_url(&self, connection: &Value, value: &Value) -> Result<String, Value> {
        let malformed = || failure("malformed_response", "output_source_retained");
        let text = value.as_str().ok_or_else(malformed)?;
        let key = connection_key(connection)?;
        if text.contains(key) || decode_uri(text).ok_or_else(malformed)?.contains(key) {
            return Err(malformed());
        }
        let url = Url::parse(text).map_err(|_| malformed())?;
        let base = Url::parse(
            connection["profile"]["baseUrl"]
                .as_str()
                .ok_or_else(malformed)?,
        )
        .map_err(|_| malformed())?;
        let bound_http =
            url.scheme() == "http" && base.scheme() == "http" && url.origin() == base.origin();
        if url.scheme() != "https" && !bound_http
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(malformed());
        }
        Ok(url.to_string())
    }
    pub fn generate_image(&self, connection: &Value, input: &Value) -> ProviderResult {
        let ark = connection["profile"]["protocol"] == "ark";
        if connection["profile"]["protocol"] == "vidu" {
            return Err(invalid());
        }
        required(&input["prompt"])?;
        let selected = selected_model(connection, "image", input)?;
        let known = image_model(&selected);
        let n = input
            .get("n")
            .filter(|value| !value.is_null())
            .unwrap_or(&Value::Null)
            .as_f64()
            .unwrap_or(if input.get("n").is_none_or(Value::is_null) {
                1.0
            } else {
                f64::NAN
            });
        if n.fract() != 0.0
            || !(1.0..=9.0).contains(&n)
            || ark && n != 1.0
            || ark && input.get("aspectRatio").is_some()
            || !ark && input.get("size").is_some()
        {
            return Err(invalid());
        }
        if input.get("seed").is_some_and(|value| {
            ark || value
                .as_f64()
                .is_none_or(|value| value.fract() != 0.0 || !(0.0..=2147483647.0).contains(&value))
        }) {
            return Err(invalid());
        }
        if input.get("size").is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|value| value.encode_utf16().count() > 32)
        }) {
            return Err(invalid());
        }
        if let (Some((_, sizes, min, max)), Some(size)) = (
            known,
            input["size"].as_str().filter(|size| !size.is_empty()),
        ) {
            if !sizes.contains(&size) {
                let dimensions = regex::Regex::new(r"^(\d{1,5})x(\d{1,5})$")
                    .unwrap()
                    .captures(size)
                    .ok_or_else(invalid)?;
                let width: u64 = dimensions[1].parse().map_err(|_| invalid())?;
                let height: u64 = dimensions[2].parse().map_err(|_| invalid())?;
                let ratio = width as f64 / height as f64;
                if width * height < min
                    || width * height > max
                    || !(1.0 / 16.0..=16.0).contains(&ratio)
                {
                    return Err(invalid());
                }
            }
        }
        if !ark
            && input.get("aspectRatio").is_some_and(|value| {
                !["1:1", "16:9", "4:3", "3:2", "2:3", "3:4", "9:16", "21:9"]
                    .iter()
                    .any(|item| value == item)
            })
        {
            return Err(invalid());
        }
        if input["references"].as_array().is_some_and(|references| {
            references.len()
                > if ark {
                    known.map_or(14, |known| known.0)
                } else {
                    1
                }
        }) {
            return Err(invalid());
        }
        let images = self.references(
            input.get("references"),
            if ark {
                30 * 1024 * 1024
            } else {
                20 * 1024 * 1024
            },
        )?;
        let mut body = json!({"model":selected,"prompt":input["prompt"]});
        if ark {
            body["stream"] = json!(false);
            if let Some(size) = input["size"].as_str().filter(|size| !size.is_empty()) {
                body["size"] = json!(size);
            }
            if !images.is_empty() {
                body["image"] = json!(images);
            }
        } else {
            body["n"] = json!(n as u64);
            body["response_format"] = json!("url");
            if let Some(ratio) = input["aspectRatio"]
                .as_str()
                .filter(|ratio| !ratio.is_empty())
            {
                body["aspect_ratio"] = json!(ratio);
            }
            if !images.is_empty() {
                body["subject_reference"] = json!([{"type":"character","image_file":images[0]}]);
            }
        }
        if let Some(seed) = input.get("seed") {
            body["seed"] = seed.clone();
        }
        let data = self.request(
            connection,
            if ark { "/api/v3" } else { "/v1" },
            if ark {
                "/images/generations"
            } else {
                "/image_generation"
            },
            "POST",
            Some(&body),
            "create",
            96 * 1024 * 1024,
        )?;
        let malformed = || json!({"code":"malformed_response","message":"Provider image response item is malformed.","outcome":"submission_unknown"});
        let mut sources = Vec::new();
        let mut failures = Vec::new();
        let add_source = |value: &Value,
                          encoding: &str,
                          sources: &mut Vec<Value>,
                          failures: &mut Vec<Value>| {
            let source = if encoding == "url" {
                self.media_url(connection, value)
                    .ok()
                    .map(|url| json!({"kind":"image","url":url}))
            } else {
                value.as_str().and_then(|text| {
                    decode_base64(text, IMAGE_LIMIT)
                        .ok()
                        .filter(|bytes| {
                            !contains(bytes, connection["key"].as_str().unwrap_or("").as_bytes())
                                && media_type(bytes).is_some_and(|media| media.kind == "image")
                        })
                        .map(|_| json!({"kind":"image","base64":text}))
                })
            };
            if let Some(source) = source {
                sources.push(source);
            } else {
                failures.push(malformed());
            }
        };
        if ark {
            let items = data["data"]
                .as_array()
                .filter(|items| !items.is_empty())
                .ok_or_else(|| failure("malformed_response", "submission_unknown"))?;
            for item in items {
                if item.is_object() && item["error"].is_object() {
                    let code = token(&item["error"]["code"], connection_key(connection)?);
                    let mut error = json!({"code":"vendor_error","message":"Provider image item failed.","outcome":creation_outcome(code.as_deref(),item["error"].get("http_code"),None)});
                    if let Some(code) = code {
                        error["vendorCode"] = json!(code);
                    }
                    failures.push(error);
                } else if item["url"].is_string() {
                    add_source(&item["url"], "url", &mut sources, &mut failures);
                } else if item["b64_json"].is_string() {
                    add_source(&item["b64_json"], "base64", &mut sources, &mut failures);
                } else {
                    failures.push(malformed());
                }
            }
        } else {
            if !data["base_resp"].is_object()
                || !zero(&data["base_resp"]["status_code"])
                || !data["data"].is_object()
            {
                return Err(failure("malformed_response", "submission_unknown"));
            }
            let (items, encoding) = if let Some(items) = data["data"]["image_urls"].as_array() {
                (items, "url")
            } else if let Some(items) = data["data"]["image_base64"].as_array() {
                (items, "base64")
            } else {
                return Err(failure("malformed_response", "submission_unknown"));
            };
            for item in items {
                add_source(item, encoding, &mut sources, &mut failures);
            }
            let succeeded = data["metadata"]
                .get("success_count")
                .and_then(js_number)
                .unwrap_or(f64::NAN);
            let failed = data["metadata"]
                .get("failed_count")
                .and_then(js_number)
                .unwrap_or(f64::NAN);
            if succeeded.fract() != 0.0
                || failed.fract() != 0.0
                || succeeded != sources.len() as f64
                || succeeded < 0.0
                || failed < 0.0
                || succeeded + failed != n
            {
                if sources.is_empty() {
                    return Err(failure("malformed_response", "submission_unknown"));
                }
                failures.push(malformed());
            } else {
                for _ in 0..failed as u64 {
                    failures.push(json!({"code":"vendor_error","message":"Provider image item failed.","outcome":"rejected"}));
                }
            }
        }
        if sources.is_empty() && failures.is_empty() {
            return Err(failure("malformed_response", "submission_unknown"));
        }
        Ok(json!({"sources":sources,"failures":failures}))
    }
}

#[cfg(test)]
mod tests;
