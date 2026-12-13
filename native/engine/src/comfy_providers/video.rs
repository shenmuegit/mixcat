use super::*;

struct VideoModel {
    protocol: &'static str,
    modes: &'static [&'static str],
    min: u64,
    max: u64,
    resolutions: &'static [&'static str],
    required: bool,
    references: usize,
}
fn video_model(model: &str) -> Option<VideoModel> {
    let (protocol, modes, min, max, resolutions, required, references): (
        &str,
        &[&str],
        u64,
        u64,
        &[&str],
        bool,
        usize,
    ) = match model {
        "doubao-seedance-1-0-pro-250528" | "doubao-seedance-1-0-pro-fast-251015" => (
            "ark-video",
            &["text", "image"],
            2,
            12,
            &["480p", "720p", "1080p"],
            false,
            9,
        ),
        "doubao-seedance-2-0-260128" => (
            "ark-video",
            &["text", "image", "reference"],
            4,
            15,
            &["480p", "720p", "1080p", "4k"],
            false,
            9,
        ),
        "doubao-seedance-2-0-fast-260128" | "doubao-seedance-2-0-mini-260615" => (
            "ark-video",
            &["text", "image", "reference"],
            4,
            15,
            &["480p", "720p"],
            false,
            9,
        ),
        "doubao-seedance-2-5-260628" => (
            "ark-video",
            &["text", "image", "reference"],
            4,
            30,
            &["480p", "720p", "1080p"],
            false,
            30,
        ),
        "MiniMax-H3" => (
            "minimax-video-v2",
            &["text", "image"],
            4,
            15,
            &["768P", "2K"],
            true,
            9,
        ),
        "MiniMax-H3-Highspeed" => (
            "minimax-video-v2",
            &["text", "image"],
            4,
            15,
            &["768P"],
            true,
            9,
        ),
        "MiniMax-H3-Lite" => (
            "minimax-video-v2",
            &["text", "image"],
            4,
            15,
            &["480P", "768P"],
            true,
            9,
        ),
        "MiniMax-H3-Max" => (
            "minimax-video-v2",
            &["text", "image"],
            5,
            15,
            &["480P", "768P"],
            true,
            9,
        ),
        "MiniMax-Hailuo-2.3" => (
            "minimax-video-v1",
            &["text", "image"],
            6,
            10,
            &["768P", "1080P"],
            false,
            9,
        ),
        "MiniMax-Hailuo-2.3-Fast" => (
            "minimax-video-v1",
            &["image"],
            6,
            10,
            &["768P", "1080P"],
            false,
            9,
        ),
        "MiniMax-Hailuo-02" => (
            "minimax-video-v1",
            &["text", "image"],
            6,
            10,
            &["512P", "768P", "1080P"],
            false,
            9,
        ),
        "viduq3-turbo" => (
            "vidu-video",
            &["text", "image", "reference"],
            1,
            16,
            &["540p", "720p", "1080p"],
            false,
            9,
        ),
        "viduq3-pro" => (
            "vidu-video",
            &["text", "image"],
            1,
            16,
            &["540p", "720p", "1080p"],
            false,
            9,
        ),
        "viduq3-pro-fast" => (
            "vidu-video",
            &["image"],
            1,
            16,
            &["540p", "720p", "1080p"],
            false,
            9,
        ),
        "viduq3" => (
            "vidu-video",
            &["reference"],
            3,
            16,
            &["540p", "720p", "1080p"],
            false,
            9,
        ),
        _ => return None,
    };
    Some(VideoModel {
        protocol,
        modes,
        min,
        max,
        resolutions,
        required,
        references,
    })
}
fn video_protocol(connection: &Value) -> &'static str {
    match connection["profile"]["protocol"].as_str() {
        Some("ark") => "ark-video",
        Some("vidu") => "vidu-video",
        _ => {
            if connection["profile"]["videoApi"] == "v1" {
                "minimax-video-v1"
            } else {
                "minimax-video-v2"
            }
        }
    }
}
fn validate_model(protocol: &str, selected: &str, input: &Value) -> Result<(), Value> {
    let Some(known) = video_model(selected) else {
        return Ok(());
    };
    let mode = input["mode"].as_str().unwrap_or("");
    if known.protocol != protocol
        || !known.modes.contains(&mode)
        || known.required && (input.get("duration").is_none() || input.get("resolution").is_none())
        || input.get("duration").is_some_and(|value| {
            value
                .as_f64()
                .is_none_or(|value| value < known.min as f64 || value > known.max as f64)
        })
        || input.get("resolution").is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|value| !known.resolutions.contains(&value))
        })
    {
        return Err(invalid());
    }
    if selected == "doubao-seedance-2-5-260628"
        && mode == "image"
        && input
            .get("aspectRatio")
            .is_some_and(|value| value != "adaptive")
    {
        return Err(invalid());
    }
    if protocol == "minimax-video-v2"
        && (mode == "text"
            && input["aspectRatio"]
                .as_str()
                .is_none_or(|value| value.is_empty() || value == "adaptive")
            || mode == "image"
                && input
                    .get("aspectRatio")
                    .is_some_and(|value| value != "adaptive"))
    {
        return Err(invalid());
    }
    let prompt_length = input["prompt"]
        .as_str()
        .unwrap_or("")
        .encode_utf16()
        .count();
    if protocol == "minimax-video-v2" && prompt_length > 7000
        || protocol == "minimax-video-v1" && prompt_length > 2000
    {
        return Err(invalid());
    }
    if protocol == "minimax-video-v1"
        && (input
            .get("duration")
            .is_some_and(|value| !matches!(value.as_f64(), Some(6.0 | 10.0)))
            || input["duration"].as_f64() == Some(10.0) && input["resolution"] == "1080P")
    {
        return Err(invalid());
    }
    if protocol == "vidu-video"
        && (mode == "reference"
            && input
                .get("duration")
                .is_some_and(|value| value.as_f64().is_none_or(|value| value < 3.0))
            || mode == "image" && input.get("aspectRatio").is_some()
            || input.get("aspectRatio").is_some_and(|value| {
                !["16:9", "9:16", "1:1", "4:3", "3:4"]
                    .iter()
                    .any(|item| value == item)
            })
            || prompt_length
                > if mode == "reference" || selected == "viduq3-turbo" && mode == "text" {
                    5000
                } else {
                    20000
                })
    {
        return Err(invalid());
    }
    Ok(())
}
fn task<'a>(connection: &Value, input: &'a Value) -> Result<(&'a str, &'a str), Value> {
    let protocol = input["protocol"].as_str().ok_or_else(invalid)?;
    let id = input["id"].as_str().ok_or_else(invalid)?;
    if protocol != video_protocol(connection)
        || token(&input["id"], connection_key(connection)?).is_none()
    {
        return Err(invalid());
    }
    Ok((protocol, id))
}
fn encode_component(text: &str) -> String {
    let mut result = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            result.push(byte as char);
        } else {
            result.push_str(&format!("%{byte:02X}"));
        }
    }
    result
}
fn status(protocol: &str, raw: &str) -> &'static str {
    match (protocol, raw) {
        ("ark-video" | "minimax-video-v2", "queued") => "queued",
        ("ark-video" | "minimax-video-v2", "running") => "running",
        ("ark-video" | "minimax-video-v2", "succeeded") => "succeeded",
        ("ark-video" | "minimax-video-v2", "failed") => "failed",
        ("ark-video" | "minimax-video-v2", "cancelled") => "cancelled",
        ("ark-video", "expired") => "expired",
        ("minimax-video-v1", "Preparing" | "Queueing") => "queued",
        ("minimax-video-v1", "Processing") => "running",
        ("minimax-video-v1", "Success") => "succeeded",
        ("minimax-video-v1", "Fail") => "failed",
        ("vidu-video", "created" | "queueing") => "queued",
        ("vidu-video", "processing") => "running",
        ("vidu-video", "success") => "succeeded",
        ("vidu-video", "failed") => "failed",
        _ => "unknown",
    }
}
impl ComfyProviders {
    pub fn submit_video(&self, connection: &Value, input: &Value) -> ProviderResult {
        required(&input["prompt"])?;
        let protocol = video_protocol(connection);
        let selected = selected_model(connection, "video", input)?;
        validate_model(protocol, &selected, input)?;
        let mode = input["mode"].as_str().ok_or_else(invalid)?;
        let empty = json!([]);
        let images_input = input
            .get("images")
            .filter(|value| !value.is_null())
            .unwrap_or(&empty);
        let images_array = images_input.as_array().ok_or_else(invalid)?;
        if !["text", "image", "reference"].contains(&mode)
            || mode == "text" && !images_array.is_empty()
            || mode == "image" && images_array.len() != 1
            || mode == "reference" && images_array.is_empty()
        {
            return Err(invalid());
        }
        if input.get("duration").is_some_and(|value| {
            value
                .as_f64()
                .is_none_or(|value| value.fract() != 0.0 || !(1.0..=30.0).contains(&value))
        }) {
            return Err(invalid());
        }
        if input.get("resolution").is_some_and(|value| {
            value.as_str().is_none_or(|value| {
                value.is_empty()
                    || value.len() > 12
                    || !value.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
        }) {
            return Err(invalid());
        }
        if input.get("seed").is_some_and(|value| {
            protocol.starts_with("minimax")
                || value.as_f64().is_none_or(|value| {
                    value.fract() != 0.0 || !(0.0..=2147483647.0).contains(&value)
                })
        }) {
            return Err(invalid());
        }
        if input.get("aspectRatio").is_some_and(|value| {
            !["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]
                .iter()
                .any(|item| value == item)
                || protocol == "minimax-video-v1"
                || protocol == "vidu-video" && mode == "image"
        }) {
            return Err(invalid());
        }
        let reference_limit = if protocol == "vidu-video" {
            7
        } else {
            video_model(&selected).map_or(9, |known| known.references)
        };
        if protocol.starts_with("minimax") && mode == "reference"
            || images_array.len() > reference_limit
        {
            return Err(invalid());
        }
        let images = self.references(
            Some(images_input),
            if protocol == "vidu-video" {
                10 * 1024 * 1024 - 1
            } else if protocol == "minimax-video-v2" {
                30 * 1024 * 1024
            } else {
                20 * 1024 * 1024 - 1
            },
        )?;
        let mut body = json!({"model":selected});
        let (prefix, path) = match protocol {
            "ark-video" | "minimax-video-v2" => {
                let mut content = vec![json!({"type":"text","text":input["prompt"]})];
                for image in &images {
                    content.push(json!({"type":"image_url","image_url":{"url":image},"role":if mode=="reference" {"reference_image"} else {"first_frame"}}));
                }
                body["content"] = json!(content);
                if let Some(ratio) = input["aspectRatio"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                {
                    body["ratio"] = json!(ratio);
                }
                if protocol == "ark-video" {
                    ("/api/v3", "/contents/generations/tasks")
                } else {
                    ("/v2", "/video_generation")
                }
            }
            "minimax-video-v1" => {
                body["prompt"] = input["prompt"].clone();
                if !images.is_empty() {
                    body["first_frame_image"] = json!(images[0]);
                }
                ("/v1", "/video_generation")
            }
            _ => {
                body["prompt"] = input["prompt"].clone();
                if !images.is_empty() {
                    body["images"] = json!(images);
                }
                if let Some(ratio) = input["aspectRatio"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                {
                    body["aspect_ratio"] = json!(ratio);
                }
                (
                    "/ent/v2",
                    match mode {
                        "text" => "/text2video",
                        "image" => "/img2video",
                        _ => "/reference2video",
                    },
                )
            }
        };
        for name in ["duration", "seed"] {
            if let Some(value) = input.get(name) {
                body[name] = value.clone();
            }
        }
        if let Some(resolution) = input["resolution"]
            .as_str()
            .filter(|value| !value.is_empty())
        {
            body["resolution"] = json!(resolution);
        }
        let data = self.request(
            connection,
            prefix,
            path,
            "POST",
            Some(&body),
            "create",
            2 * 1024 * 1024,
        )?;
        if protocol == "minimax-video-v1"
            && (!data["base_resp"].is_object() || !zero(&data["base_resp"]["status_code"]))
        {
            return Err(failure("malformed_response", "submission_unknown"));
        }
        let raw = &data[if protocol == "ark-video" {
            "id"
        } else {
            "task_id"
        }];
        let id = raw
            .as_str()
            .and_then(|_| token(raw, connection["key"].as_str().unwrap_or("")))
            .ok_or_else(|| failure("malformed_response", "submission_unknown"))?;
        Ok(json!({"protocol":protocol,"id":id}))
    }
    fn read_video(&self, connection: &Value, input: &Value) -> ProviderResult {
        let (protocol, task_id) = task(connection, input)?;
        let id = encode_component(task_id);
        let (prefix, path) = match protocol {
            "ark-video" => ("/api/v3", format!("/contents/generations/tasks/{id}")),
            "minimax-video-v1" => ("/v1", format!("/query/video_generation?task_id={id}")),
            "minimax-video-v2" => ("/v2", format!("/query/video_generation/{id}")),
            _ => ("/ent/v2", format!("/tasks/{id}/creations")),
        };
        let data = self.request(
            connection,
            prefix,
            &path,
            "GET",
            None,
            "query",
            2 * 1024 * 1024,
        )?;
        let malformed = || failure("malformed_response", "remote_task_retained");
        let value = if protocol == "minimax-video-v2" {
            data.get("task")
                .filter(|value| value.is_object())
                .ok_or_else(malformed)?
        } else {
            &data
        };
        if protocol == "minimax-video-v1"
            && (!data["base_resp"].is_object() || !zero(&data["base_resp"]["status_code"]))
        {
            return Err(malformed());
        }
        if value.get("id").is_some_and(|value| value != task_id)
            || value.get("task_id").is_some_and(|value| value != task_id)
        {
            return Err(malformed());
        }
        let key = connection_key(connection)?;
        let raw = token(
            &value[if protocol == "vidu-video" {
                "state"
            } else {
                "status"
            }],
            key,
        )
        .unwrap_or_else(|| "unrecognized".into());
        let status = status(protocol, &raw);
        let mut state = json!({"status":status,"rawStatus":raw});
        if status == "failed" {
            let mut error = json!({"code":"vendor_error","outcome":"remote_task_retained","message":"Provider video task failed."});
            if let Some(code) = first(&[
                value["error"].get("code"),
                value["error"].get("type"),
                value.get("err_code"),
            ])
            .and_then(|value| token(value, key))
            {
                error["vendorCode"] = json!(code);
            }
            state["error"] = error;
        }
        if status != "succeeded" {
            return Ok(state);
        }
        let urls = match protocol {
            "ark-video" => vec![value["content"]["video_url"].clone()],
            "minimax-video-v2" => vec![value["content"]["url"].clone()],
            "vidu-video" => value["creations"]
                .as_array()
                .filter(|items| !items.is_empty())
                .ok_or_else(malformed)?
                .iter()
                .map(|item| item["url"].clone())
                .collect(),
            _ => {
                let file_id = value["file_id"]
                    .as_str()
                    .and_then(|_| token(&value["file_id"], key))
                    .ok_or_else(malformed)?;
                let file = self.request(
                    connection,
                    "/v1",
                    &format!("/files/retrieve?file_id={}", encode_component(&file_id)),
                    "GET",
                    None,
                    "query",
                    2 * 1024 * 1024,
                )?;
                if !file["base_resp"].is_object() || !zero(&file["base_resp"]["status_code"]) {
                    return Err(malformed());
                }
                vec![file["file"]["download_url"].clone()]
            }
        };
        let mut sources = Vec::new();
        for url in urls {
            sources.push(json!({"kind":"video","url":self.media_url(connection,&url)?}));
        }
        state["sources"] = json!(sources);
        Ok(state)
    }
    pub fn query_video(&self, connection: &Value, input: &Value) -> ProviderResult {
        self.read_video(connection, input).map_err(|mut error| {
            if error["outcome"] != "not_submitted" {
                error["outcome"] = json!("remote_task_retained");
            }
            error
        })
    }
    pub fn cancel_video(&self, connection: &Value, input: &Value) -> ProviderResult {
        let (protocol, task_id) = task(connection, input)?;
        if protocol == "minimax-video-v1" {
            return Ok(json!({"outcome":"not_cancellable"}));
        }
        let cancel: ProviderResult = (|| {
            let id = encode_component(task_id);
            if protocol == "vidu-video" {
                let data = self.request(
                    connection,
                    "/ent/v2",
                    &format!("/tasks/{id}/cancel"),
                    "POST",
                    Some(&json!({"id":task_id})),
                    "cancel",
                    2 * 1024 * 1024,
                )?;
                return Ok(
                    json!({"outcome":if data.as_object().is_some_and(|value| value.is_empty()) {"cancelled"} else {"unknown"}}),
                );
            }
            let state = self.query_video(connection, input)?;
            if state["status"] == "cancelled" {
                return Ok(json!({"outcome":"cancelled","state":state}));
            }
            if state["status"] != "queued" {
                return Ok(
                    json!({"outcome":if state["status"]=="unknown" {"unknown"} else {"not_cancellable"},"state":state}),
                );
            }
            let data = self.request(
                connection,
                if protocol == "ark-video" {
                    "/api/v3"
                } else {
                    "/v2"
                },
                &if protocol == "ark-video" {
                    format!("/contents/generations/tasks/{id}")
                } else {
                    format!("/video_generation/{id}")
                },
                "DELETE",
                None,
                "cancel",
                2 * 1024 * 1024,
            )?;
            if protocol == "minimax-video-v2" {
                if data.get("task_id").is_some_and(|value| value != task_id) {
                    return Ok(json!({"outcome":"unknown","state":state}));
                }
                if data["action"] == "cancelled" {
                    return Ok(
                        json!({"outcome":"cancelled","state":{"status":"cancelled","rawStatus":"cancelled"}}),
                    );
                }
                return Ok(
                    json!({"outcome":if data["action"]=="deleted" {"record_deleted"} else {"unknown"}}),
                );
            }
            let after = self.query_video(connection, input)?;
            Ok(
                json!({"outcome":if after["status"]=="cancelled" {"cancelled"} else {"unknown"},"state":after}),
            )
        })();
        match cancel {
            Ok(value) => Ok(value),
            Err(mut error) => {
                let reconcile = protocol == "vidu-video"
                    && (error["code"] == "vendor_error"
                        || error["httpStatus"].as_u64() == Some(400));
                error["outcome"] = json!("operation_unknown");
                if reconcile {
                    if let Ok(state) = self.query_video(connection, input) {
                        return Ok(
                            json!({"outcome":if state["status"]=="running" {"not_cancellable"} else {"unknown"},"state":state,"error":error}),
                        );
                    }
                }
                Ok(json!({"outcome":"unknown","error":error}))
            }
        }
    }
}
