use super::*;
use std::{
    fs::{self, OpenOptions},
    io::{Cursor, Write},
    time::Instant,
};

fn download_failure(code: &str) -> Value {
    failure(code, "output_source_retained")
}
fn transport(error: ureq::Error) -> Value {
    download_failure(if matches!(error, ureq::Error::Timeout(_)) {
        "timeout"
    } else {
        "download_failed"
    })
}
impl ComfyProviders {
    pub fn materialize(&self, connection: &Value, source: &Value) -> ProviderResult {
        let started = Instant::now();
        let deadline = || {
            if started.elapsed() >= Duration::from_millis(self.download_ms) {
                Err(download_failure("timeout"))
            } else {
                Ok(())
            }
        };
        let kind = source["kind"]
            .as_str()
            .filter(|kind| ["image", "video"].contains(kind))
            .ok_or_else(|| download_failure("download_failed"))?;
        let limit = if kind == "image" {
            IMAGE_LIMIT
        } else {
            VIDEO_LIMIT
        };
        let id = crate::registration::id().map_err(|_| download_failure("download_failed"))?;
        let directory = crate::comfy_artifacts::directory(
            &self.project_root,
            ".mixcat/comfy/provider-artifacts",
        )
        .map_err(|_| download_failure("download_failed"))?;
        let temporary = crate::comfy_artifacts::inside(
            &self.project_root,
            &directory.join(format!("{id}.part")),
        )
        .map_err(|_| download_failure("download_failed"))?;
        let mut created = false;
        let result = (|| {
            deadline()?;
            let mut reader: Box<dyn Read> = if let Some(url) = source.get("url") {
                let url = self.media_url(connection, url)?;
                let remaining = self
                    .download_ms
                    .saturating_sub(started.elapsed().as_millis() as u64)
                    .max(1);
                let response = agent(remaining).get(&url).call().map_err(transport)?;
                let status = response.status().as_u16();
                if !(200..300).contains(&status) {
                    let mut error = download_failure("download_failed");
                    error["httpStatus"] = json!(status);
                    return Err(error);
                }
                if response
                    .headers()
                    .get("content-length")
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse::<f64>().ok())
                    .is_some_and(|value| value > limit as f64)
                {
                    return Err(download_failure("media_too_large"));
                }
                Box::new(response.into_body().into_reader())
            } else {
                if kind != "image" {
                    return Err(download_failure("download_failed"));
                }
                let bytes = source["base64"]
                    .as_str()
                    .and_then(|value| decode_base64(value, limit).ok())
                    .ok_or_else(|| download_failure("download_failed"))?;
                Box::new(Cursor::new(bytes))
            };
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(&temporary)
                .map_err(|_| download_failure("download_failed"))?;
            created = true;
            let mut hash = Sha256::new();
            let mut bytes = 0u64;
            let mut header = Vec::new();
            let mut tail = Vec::new();
            let mut buffer = [0u8; 64 * 1024];
            let secret = connection["key"].as_str().unwrap_or("").as_bytes();
            loop {
                deadline()?;
                let count = reader
                    .read(&mut buffer)
                    .map_err(|error| transport(error.into()))?;
                if count == 0 {
                    break;
                }
                bytes += count as u64;
                if bytes > limit {
                    return Err(download_failure("media_too_large"));
                }
                tail.extend_from_slice(&buffer[..count]);
                if contains(&tail, secret) {
                    return Err(download_failure("download_failed"));
                }
                let keep = secret.len().saturating_sub(1);
                if tail.len() > keep {
                    tail.drain(..tail.len() - keep);
                }
                if header.len() < 16 {
                    header.extend_from_slice(&buffer[..count.min(16 - header.len())]);
                }
                hash.update(&buffer[..count]);
                file.write_all(&buffer[..count])
                    .map_err(|_| download_failure("download_failed"))?;
            }
            let media = media_type(&header)
                .filter(|media| media.kind == kind)
                .ok_or_else(|| download_failure("download_failed"))?;
            file.sync_all()
                .map_err(|_| download_failure("download_failed"))?;
            drop(file);
            let target = crate::comfy_artifacts::inside(
                &self.project_root,
                &directory.join(format!("{id}.{}", media.extension)),
            )
            .map_err(|_| download_failure("download_failed"))?;
            deadline()?;
            fs::rename(&temporary, &target).map_err(|_| download_failure("download_failed"))?;
            Ok(
                json!({"id":id,"relativePath":target.strip_prefix(&self.project_root).map_err(|_|download_failure("download_failed"))?.to_string_lossy().replace('\\',"/"),"mime":media.mime,"sha256":format!("{:x}",hash.finalize()),"bytes":bytes}),
            )
        })();
        if created {
            let _ = fs::remove_file(&temporary);
        }
        result
    }
}
