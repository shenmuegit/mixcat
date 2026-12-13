use serde_json::{json, Value};
use url::Url;
pub fn panel_url(value: &Value) -> Result<String, String> {
    let text = value
        .as_str()
        .filter(|value| value.encode_utf16().count() <= 16384)
        .ok_or("网页地址不正确。")?;
    let parsed = Url::parse(text).map_err(|_| "Invalid URL")?;
    if !["http", "https"].contains(&parsed.scheme())
        || !parsed.username().is_empty()
        || parsed.password().is_some_and(|value| !value.is_empty())
    {
        return Err("面板仅支持不含账号密码的 HTTP 或 HTTPS 地址。".into());
    }
    Ok(parsed.into())
}
pub fn generation(value: &Value) -> Result<u64, String> {
    value
        .as_f64()
        .filter(|value| value.fract() == 0.0 && *value >= 1.0 && *value <= 9_007_199_254_740_991.0)
        .map(|value| value as u64)
        .ok_or_else(|| "面板显示代次不正确。".into())
}
pub fn bounds(value: &Value, width: u32, height: u32) -> Result<Option<Value>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let field = |name: &str| {
        value[name]
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| (value + 0.5).floor())
            .ok_or("面板显示范围不正确。")
    };
    let x = field("x")?.min(width as f64);
    let y = field("y")?.min(height as f64);
    Ok(Some(
        json!({"x":x as u32,"y":y as u32,"width":field("width")?.min(width as f64-x) as u32,"height":field("height")?.min(height as f64-y) as u32}),
    ))
}
#[cfg(test)]
pub fn login_url(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|value| Url::parse(value).ok())
        .is_some_and(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none_or(|value| value.is_empty())
                && url.port().is_none()
                && matches!(
                    url.host_str(),
                    Some("auth.openai.com" | "auth0.openai.com" | "chatgpt.com" | "openai.com")
                )
        })
}
fn extension(file: &str) -> String {
    std::path::Path::new(file)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}
pub fn preview_type(file: &str) -> Option<&'static str> {
    Some(match extension(file).as_str() {
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => return None,
    })
}
pub fn attachment_mime(file: &str) -> Option<&'static str> {
    let extension = file
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "webm" => "video/webm",
        _ => return None,
    })
}
pub fn escape_html(value: &str) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        out.push_str(match ch {
            '&' => "&amp;",
            '<' => "&lt;",
            '>' => "&gt;",
            '"' => "&quot;",
            '\'' => "&#39;",
            _ => {
                out.push(ch);
                continue;
            }
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn panel_policy_matches_original_url_bounds_generation_and_mime_contract() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let result = std::process::Command::new(
            std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
        )
        .current_dir(root)
        .env("TSX_DISABLE_CACHE", "1")
        .args([
            "--import",
            "tsx",
            "native/desktop/src/panels/policy-oracle.ts",
        ])
        .output()
        .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let cases: Value = serde_json::from_slice(&result.stdout).unwrap();
        for case in cases.as_array().unwrap() {
            let arg = &case["args"][0];
            let result = match case["name"].as_str().unwrap() {
                "panelUrl" => panel_url(arg).map(|value| json!(value)),
                "generation" => generation(arg).map(|value| json!(value)),
                "bounds" => bounds(arg, 100, 80).map(|value| json!(value)),
                "login" => Ok(json!(login_url(arg))),
                "previewType" => Ok(json!(preview_type(arg.as_str().unwrap()))),
                "attachmentMime" => Ok(json!(attachment_mime(arg.as_str().unwrap()))),
                _ => unreachable!(),
            };
            let actual = match result {
                Ok(value) => json!({"value":value}),
                Err(error) => json!({"error":error}),
            };
            assert_eq!(actual, case["expected"], "{case}");
        }
    }
}
