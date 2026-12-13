use serde_json::{json, Value};
pub fn native_execution_error(messages: &Value, prompt_id: &str) -> Value {
    let mut lines = Vec::new();
    let events = messages.as_array().map(Vec::as_slice).unwrap_or_default();
    for event in &events[events.len().saturating_sub(100)..] {
        if !event.is_array()
            || !matches!(
                event[0].as_str(),
                Some("execution_error" | "execution_interrupted")
            )
        {
            continue;
        }
        let detail = &event[1];
        if detail["prompt_id"] != prompt_id {
            continue;
        }
        let cause = exception_cause(&detail["exception_message"]);
        let cause = if !cause.is_empty() {
            cause
        } else if event[0] == "execution_interrupted" {
            "Native execution interrupted"
        } else {
            "Native node execution failed (unrecognized details withheld)"
        };
        lines.push(joined(&[
            identifier(&detail["node_id"]),
            identifier(&detail["node_type"]),
            identifier(&detail["exception_type"]),
            cause,
        ]));
        if lines.len() == 8 {
            break;
        }
    }
    let message = if lines.is_empty() {
        "Native execution failed; no safe node diagnostic was supplied.".into()
    } else {
        lines.join("\n")
    };
    json!({"code":"native_execution_failed","message":message.chars().take(960).collect::<String>()})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_diagnostics_match_typescript_and_withhold_raw_inputs_and_exception_text() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/storetmp");
        let expected = crate::test_oracle::run(
            "native/engine/tests/comfy-store-oracle.ts",
            "diagnostics",
            &root,
        );
        for sample in expected["executions"].as_array().unwrap() {
            assert_eq!(
                native_execution_error(&sample["messages"], "prompt"),
                sample["reply"]
            );
        }
        for sample in expected["validations"].as_array().unwrap() {
            assert_eq!(native_validation_error(&sample["body"]), sample["reply"]);
        }
    }
}

fn identifier(value: &Value) -> &str {
    let Some(value) = value.as_str() else {
        return "";
    };
    let lower = value.to_ascii_lowercase();
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
        || ["sk-", "bearer", "secret", "token", "password"]
            .iter()
            .any(|needle| lower.contains(needle))
    {
        ""
    } else {
        value
    }
}
fn cause(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "no_prompt" => "No prompt provided",
        "invalid_prompt_id" => "Invalid prompt identifier",
        "prompt_no_outputs" => "Prompt has no output nodes",
        "prompt_outputs_failed_validation" => "Prompt outputs failed validation",
        "invalid_prompt" => "Invalid prompt",
        "invalid_node_type" => "Node type is not installed",
        "missing_node_type" => "Node class type is missing",
        "required_input_missing" => "Required input is missing",
        "return_type_mismatch" => "Connected output type does not match input",
        "bad_linked_input" => "Invalid input link",
        "invalid_input_type" => "Invalid input type",
        "value_not_in_list" => "Value is not an available option",
        "value_smaller_than_min" => "Value is below the minimum",
        "value_bigger_than_max" => "Value exceeds the maximum",
        "custom_validation_failed" => "Node input validation failed",
        "exception_during_validation" => "Exception during input validation",
        "exception_during_inner_validation" => "Exception during linked input validation",
        _ => return None,
    })
}
fn exception_cause(value: &Value) -> &'static str {
    let Some(value) = value.as_str() else {
        return "";
    };
    let value = char::decode_utf16(value.encode_utf16().take(4096))
        .map(|value| value.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect::<String>()
        .to_ascii_lowercase();
    for (patterns, cause) in [
        (&["division by zero"][..], "division by zero"),
        (&["out of memory"][..], "out of memory"),
        (
            &["no such file or directory", "file not found"][..],
            "file not found",
        ),
        (
            &["size mismatch", "shapes cannot be multiplied"][..],
            "tensor shape mismatch",
        ),
        (&["connection refused"][..], "connection refused"),
        (
            &["time out", "timed out", "timeout"][..],
            "operation timed out",
        ),
    ] {
        if patterns.iter().any(|pattern| value.contains(pattern)) {
            return cause;
        }
    }
    ""
}
fn joined(values: &[&str]) -> String {
    values
        .iter()
        .filter(|value| !value.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" · ")
}
fn entries(value: &Value) -> Vec<(&String, &Value)> {
    let mut entries = value
        .as_object()
        .map(|fields| fields.iter().collect::<Vec<_>>())
        .unwrap_or_default();
    entries.sort_by_key(|(key, _)| {
        key.parse::<u32>()
            .ok()
            .filter(|index| *index != u32::MAX && index.to_string() == **key)
            .map(|index| (false, index))
            .unwrap_or((true, 0))
    });
    entries
}
pub fn native_validation_error(body: &Value) -> Value {
    let mut lines = Vec::new();
    for (node_id, node) in entries(&body["node_errors"]).into_iter().take(8) {
        for error in node["errors"].as_array().into_iter().flatten().take(3) {
            let kind = identifier(&error["type"]);
            let extra = &error["extra_info"];
            let input = identifier(&extra["input_name"]);
            let input = if input.is_empty() && kind == "required_input_missing" {
                identifier(&error["details"])
            } else {
                input
            };
            lines.push(joined(&[
                identifier(&json!(node_id)),
                identifier(&node["class_type"]),
                input,
                kind,
                cause(kind)
                    .unwrap_or("Native input validation failed (unrecognized details withheld)"),
                identifier(&extra["exception_type"]),
                exception_cause(&extra["exception_message"]),
            ]));
            if lines.len() == 8 {
                break;
            }
        }
        if lines.len() == 8 {
            break;
        }
    }
    let kind = identifier(&body["error"]["type"]);
    let message = if lines.is_empty() {
        joined(&[
            kind,
            cause(kind)
                .unwrap_or("Native prompt validation failed (unrecognized details withheld)"),
        ])
    } else {
        lines.join("\n")
    };
    json!({"code":"native_validation_failed","message":message.chars().take(960).collect::<String>()})
}
pub fn native_submission_outcome(response: Option<&Value>, prompt_id: &str) -> Value {
    if let Some(response) = response {
        let body = &response["body"];
        let error = &body["error"];
        if response["status"] == 200 && body["prompt_id"] == prompt_id {
            let mut outcome = json!({"status":"queued"});
            if body["node_errors"]
                .as_object()
                .is_some_and(|fields| !fields.is_empty())
            {
                outcome["validationWarning"] = json!({"code":"native_partial_validation","message":native_validation_error(body)["message"]});
            }
            return outcome;
        }
        if response["status"] == 400
            && body.as_object().is_some_and(|fields| {
                fields.len() == 2
                    && fields.contains_key("error")
                    && fields.contains_key("node_errors")
            })
            && body["node_errors"].is_object()
            && error["message"].is_string()
            && matches!(
                error["type"].as_str(),
                Some(
                    "no_prompt"
                        | "invalid_prompt_id"
                        | "missing_node_type"
                        | "prompt_no_outputs"
                        | "prompt_outputs_failed_validation"
                )
            )
        {
            return json!({"status":"failed","error":native_validation_error(body)});
        }
        if response["status"] == 403
            && body.as_object().is_some_and(|fields| fields.len() == 1)
            && body["error"] == "Mixcat admission required"
        {
            return json!({"status":"failed","error":{"code":"native_submission_failed","message":"Native admission refused the request before queueing."}});
        }
    }
    let http = response
        .and_then(|response| response["status"].as_i64())
        .filter(|status| (100..=599).contains(status))
        .map(|status| format!(" (HTTP {status})"))
        .unwrap_or_default();
    json!({"status":"submission_unknown","error":{"code":"native_submission_unknown","message":format!("Native submission acceptance is unconfirmed{http}. Query the original prompt; do not resubmit.")}})
}
