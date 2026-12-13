#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_ranges_head_empty_and_malformed_ranges_match_typescript() {
        let root = super::super::files::tests::fixture("media-ranges");
        let output = std::process::Command::new(
            std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()),
        )
        .args(["--import", "tsx", "src/panels/media-oracle.ts"])
        .arg(&root)
        .output()
        .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let cases: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout).unwrap();
        for case in cases {
            let plan = plan(
                case["method"].as_str().unwrap(),
                case["range"].as_str(),
                case["size"].as_u64().unwrap(),
            );
            assert_eq!(
                plan.status,
                case["status"].as_u64().unwrap() as u16,
                "{case}"
            );
            assert_eq!(
                plan.length.to_string(),
                case["length"].as_str().unwrap(),
                "{case}"
            );
            assert_eq!(
                serde_json::json!(plan.content_range),
                case["contentRange"],
                "{case}"
            );
            let body = if plan.body {
                &"0123456789"[plan.start as usize..(plan.start + plan.length) as usize]
            } else {
                ""
            };
            assert_eq!(body, case["body"].as_str().unwrap(), "{case}");
        }
    }
}
pub struct Plan {
    pub status: u16,
    pub length: u64,
    pub content_range: Option<String>,
    pub start: u64,
    pub body: bool,
}
pub fn plan(method: &str, range: Option<&str>, size: u64) -> Plan {
    let mut result = Plan {
        status: 200,
        length: size,
        content_range: None,
        start: 0,
        body: method != "HEAD" && size > 0,
    };
    if method != "GET" {
        return result;
    }
    let Some(value) = range.map(str::trim).filter(|value| {
        value
            .get(..6)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("bytes="))
    }) else {
        return result;
    };
    let Some((first, last)) = value[6..].split_once('-').filter(|(first, last)| {
        (!first.is_empty() || !last.is_empty())
            && first
                .bytes()
                .chain(last.bytes())
                .all(|byte| byte.is_ascii_digit())
    }) else {
        return result;
    };
    let number = |value: &str| value.parse::<f64>().unwrap_or(f64::INFINITY);
    let start = if first.is_empty() {
        (size as f64 - number(last)).max(0.0) as u64
    } else {
        number(first) as u64
    };
    let end = if !first.is_empty() && !last.is_empty() {
        number(last).min(size.saturating_sub(1) as f64) as u64
    } else {
        size.saturating_sub(1)
    };
    if size == 0 || start > end || start >= size {
        result.status = 416;
        result.length = 0;
        result.body = false;
        result.content_range = Some(format!("bytes */{size}"));
    } else {
        result.status = 206;
        result.start = start;
        result.length = end - start + 1;
        result.content_range = Some(format!("bytes {start}-{end}/{size}"));
    }
    result
}
