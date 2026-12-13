use super::{files, model::Entry, policy};
use std::io::Read;
use std::path::PathBuf;
pub fn csp(media: Option<&str>) -> String {
    format!("default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; media-src 'self' data: blob: {}",media.unwrap_or(""))
}
pub fn resolve(entry: &Entry, uri: &str) -> Result<PathBuf, String> {
    if !allowed(entry, &entry.label, uri) {
        return Err("Not found".into());
    }
    let url = url::Url::parse(uri).map_err(|_| "Invalid preview URL")?;
    let (_, resource) = parts(&url).ok_or("Invalid preview URL")?;
    let encoded = resource.as_bytes();
    for (index, byte) in encoded.iter().enumerate() {
        if *byte == b'%'
            && (encoded
                .get(index + 1)
                .is_none_or(|byte| !byte.is_ascii_hexdigit())
                || encoded
                    .get(index + 2)
                    .is_none_or(|byte| !byte.is_ascii_hexdigit()))
        {
            return Err("Invalid preview URL".into());
        }
    }
    let decoded = percent_encoding::percent_decode_str(resource)
        .decode_utf8()
        .map_err(|_| "Invalid preview URL")?;
    let current = files::panel_file_path(
        &entry.root,
        entry.panel["path"].as_str().ok_or("Not found")?,
    )?;
    let directory = current.parent().ok_or("Invalid preview directory")?;
    let resource = files::panel_file_path(
        &entry.root,
        &directory
            .join(decoded.trim_start_matches('/'))
            .to_string_lossy(),
    )?;
    files::inside(directory, &resource)?;
    if resource != current && policy::preview_type(resource.to_str().unwrap_or_default()).is_none()
    {
        return Err("Unsupported preview resource".into());
    }
    Ok(resource)
}
pub const ORIGIN: &str = "http://mixcat-preview.localhost";

// The CEF backend routes custom protocols through a loopback origin.
// The first path component identifies the view; siblings resolve under it.
pub fn parts(url: &url::Url) -> Option<(&str, &str)> {
    if url.origin().ascii_serialization() != ORIGIN
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    url.path().strip_prefix('/')?.split_once('/')
}
pub fn allowed(entry: &Entry, label: &str, uri: &str) -> bool {
    label == entry.label
        && entry.panel["kind"] == "file"
        && url::Url::parse(uri)
            .is_ok_and(|url| parts(&url).is_some_and(|(id, _)| entry.panel["id"] == id))
}
pub fn player(mime: &str, title: &str, media_url: &str) -> Vec<u8> {
    let media_url = playback_url(mime, media_url);
    let element = if mime.starts_with("audio/") {
        "audio"
    } else {
        "video"
    };
    format!("<!doctype html><meta charset=\"utf-8\"><title>{title}</title><style>html,body{{margin:0;height:100%;background:#151515;display:grid;place-items:center}}video{{width:100%;height:100%;object-fit:contain}}audio{{width:min(90vw,640px)}}</style><{element} controls preload=\"metadata\" src=\"{}\"></{element}>",policy::escape_html(&media_url)).into_bytes()
}
pub fn playback_url(mime: &str, url: &str) -> String {
    if mime == "video/mp4" {
        format!("{url}?compatible")
    } else {
        url.into()
    }
}

pub fn error(status: u16) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"This project resource cannot be opened".to_vec())
        .unwrap()
}
pub fn response(
    host: &super::PanelHost,
    label: &str,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    if !matches!(request.method().as_str(), "GET" | "HEAD") {
        return error(405);
    }
    let uri = request.uri().to_string();
    let Some(id) = url::Url::parse(&uri)
        .ok()
        .and_then(|url| parts(&url).map(|(id, _)| id.to_string()))
    else {
        return error(404);
    };
    let entry = {
        let Ok(state) = host.inner.lock() else {
            return error(404);
        };
        if state.closed {
            return error(404);
        }
        state
            .entry(&id)
            .filter(|entry| allowed(entry, label, &uri))
            .cloned()
    };
    let Some(entry) = entry else {
        return error(404);
    };
    let path = match resolve(&entry, &uri) {
        Ok(path) => path,
        Err(error_text) => {
            return error(if error_text == "Unsupported preview resource" {
                415
            } else {
                403
            })
        }
    };
    let Ok((media_url, origin)) = host.media_url(&id, &uri) else {
        return error(404);
    };
    let mime = policy::preview_type(path.to_str().unwrap_or_default());
    let main = entry.panel["path"].as_str() == path.to_str();
    let url = url::Url::parse(&uri).unwrap();
    let wrapper = main
        && mime.is_some_and(|mime| mime.starts_with("video/") || mime.starts_with("audio/"))
        && !url
            .query_pairs()
            .any(|(key, value)| key == "media" && value == "1");
    let title = policy::escape_html(&path.file_name().unwrap_or_default().to_string_lossy());
    let (kind, data) = if wrapper {
        (
            "text/html; charset=utf-8",
            player(mime.unwrap(), &title, &media_url),
        )
    } else if mime.is_some_and(|mime| mime.starts_with("video/") || mime.starts_with("audio/")) {
        return tauri::http::Response::builder()
            .status(307)
            .header("Location", playback_url(mime.unwrap(), &media_url))
            .header("Cache-Control", "no-store")
            .header("Content-Length", "0")
            .body(Vec::new())
            .unwrap();
    } else {
        let Ok((file, record)) = files::open_checked(&entry.root, &path.to_string_lossy()) else {
            return error(403);
        };
        if record.size > 9_007_199_254_740_991 {
            return error(403);
        }
        let mut file = file;
        let mut data = Vec::new();
        if (&mut file)
            .take(record.size + 1)
            .read_to_end(&mut data)
            .is_err()
            || data.len() as u64 != record.size
            || !file.metadata().is_ok_and(|metadata| {
                metadata.len() == record.size && metadata.modified().ok() == Some(record.modified)
            })
        {
            return error(403);
        }
        match mime {
            Some(mime)=>(mime,data),
            None=>("text/html; charset=utf-8",format!("<!doctype html><meta charset=\"utf-8\"><title>{title}</title><style>body{{margin:24px;color:#252923;background:#fafaf8}}pre{{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.6 monospace}}</style><pre>{}</pre>",policy::escape_html(&String::from_utf8_lossy(&data))).into_bytes()),
        }
    };
    // The read may outlive a project switch or a closed node.
    if !host.inner.lock().is_ok_and(|state| {
        !state.closed
            && state.entry(&id).is_some_and(|current| {
                current.root == entry.root && current.panel["path"] == entry.panel["path"]
            })
    }) {
        return error(404);
    }
    let length = data.len();
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", kind)
        .header("Content-Length", length.to_string())
        .header("Content-Security-Policy", csp(Some(&origin)))
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(if request.method() == "HEAD" {
            Vec::new()
        } else {
            data
        })
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn preview_origin_is_bound_to_native_view_and_resources_stay_under_file_directory() {
        let root = super::super::files::tests::fixture("preview-policy");
        let content = root.join("content");
        std::fs::create_dir(&content).unwrap();
        for path in [
            content.join("index.html"),
            content.join("space #.png"),
            root.join("other.txt"),
        ] {
            std::fs::write(path, b"test").unwrap();
        }
        let entry = Entry {
            root: root.clone(),
            label: "panel-one".into(),
            media_token: String::new(),
            panel: json!({"id":"one","kind":"file","path":content.join("index.html")}),
        };
        assert!(allowed(
            &entry,
            "panel-one",
            "http://mixcat-preview.localhost/one/index.html"
        ));
        assert!(!allowed(
            &entry,
            "panel-one",
            "https://other.localhost/one/index.html"
        ));
        assert!(!allowed(
            &entry,
            "main",
            "http://mixcat-preview.localhost/one/index.html"
        ));
        assert!(!allowed(
            &entry,
            "panel-two",
            "http://mixcat-preview.localhost/one/index.html"
        ));
        assert!(!allowed(
            &entry,
            "panel-one",
            "http://mixcat-preview.localhost/two/index.html"
        ));
        assert!(!allowed(
            &entry,
            "panel-one",
            "https://example.com/index.html"
        ));
        assert_eq!(
            resolve(
                &entry,
                "http://mixcat-preview.localhost/one/space%20%23.png"
            )
            .unwrap(),
            content.join("space #.png")
        );
        for uri in [
            "http://mixcat-preview.localhost/one/%2e%2e/other.txt",
            "http://mixcat-preview.localhost/one/%2e%2e%5cother.txt",
            "http://mixcat-preview.localhost/one/auth.json",
            "http://mixcat-preview.localhost/one/%zz",
            "http://mixcat-preview.localhost/one/C:%5cother.txt",
            "http://mixcat-preview.localhost/one/index.html:secret",
        ] {
            assert!(resolve(&entry, uri).is_err(), "{uri}");
        }
    }
    #[test]
    fn top_level_audio_uses_native_controls_without_navigating_the_guarded_view_to_http() {
        let root = super::super::files::tests::fixture("audio-preview");
        let path = root.join("audio.wav");
        std::fs::write(&path, b"audio fixture").unwrap();
        let host = super::super::PanelHost::default();
        host.inner.lock().unwrap().entries.push(Entry {
            root: root.clone(),
            label: "panel-audio".into(),
            media_token: String::new(),
            panel: json!({"id":"audio","kind":"file","path":path}),
        });
        let response = response(
            &host,
            "panel-audio",
            tauri::http::Request::builder()
                .uri("http://mixcat-preview.localhost/audio/audio.wav")
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(response.status(), 200);
        assert!(String::from_utf8_lossy(response.body()).contains("<audio controls"));
    }
}
