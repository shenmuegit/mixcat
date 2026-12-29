//! Validation at the native server response boundary.
use serde_json::{json, Value};
use std::sync::OnceLock;

pub fn validate(method: &str, params: &Value, response: &Value) -> Result<Value, String> {
    match method {
        "item/commandExecution/requestApproval"
        | "item/fileChange/requestApproval"
        | "execCommandApproval"
        | "applyPatchApproval" => {
            require_shape(response, &["decision"], &["decision"])?;
            if !approval_decisions(method, params)
                .iter()
                .any(|decision| same_json(decision, &response["decision"]))
            {
                return Err("批准决定必须来自本次请求提供的选项。".into());
            }
            Ok(response.clone())
        }
        "item/tool/requestUserInput" => {
            require_shape(response, &["answers"], &["answers"])?;
            let valid = response["answers"].as_object().is_some_and(|answers| {
                answers.iter().all(|(id, answer)| {
                    params["questions"].as_array().is_some_and(|questions| {
                        questions
                            .iter()
                            .any(|question| question["id"] == id.as_str())
                    }) && require_shape(answer, &["answers"], &["answers"]).is_ok()
                        && answer["answers"]
                            .as_array()
                            .is_some_and(|values| values.iter().all(Value::is_string))
                })
            });
            if !valid {
                return Err("答案必须关联本次请求的实际问题 ID。".into());
            }
            Ok(response.clone())
        }
        "item/permissions/requestApproval" => {
            require_shape(
                response,
                &["permissions", "scope", "strictAutoReview"],
                &["permissions"],
            )?;
            let scope = response
                .get("scope")
                .filter(|scope| !scope.is_null())
                .unwrap_or(&Value::Null);
            let valid_scope = scope.is_null() || scope == "turn" || scope == "session";
            if !permission_profile().is_valid(&response["permissions"])
                || !subset(
                    &response["permissions"],
                    params
                        .get("permissions")
                        .filter(|value| !value.is_null())
                        .unwrap_or(&json!({})),
                )
                || !valid_scope
                || params["scope"] == "turn" && scope == "session"
                || response
                    .get("strictAutoReview")
                    .is_some_and(|value| !value.is_null() && !value.is_boolean())
            {
                return Err("授予的权限或范围超出了本次请求。".into());
            }
            let file_system = &response["permissions"]["fileSystem"];
            let entries = file_system["entries"].as_array();
            let grants_access = ["read", "write"].iter().any(|key| {
                file_system[*key]
                    .as_array()
                    .is_some_and(|paths| !paths.is_empty())
            }) || entries
                .is_some_and(|entries| entries.iter().any(|entry| entry["access"] != "deny"));
            if grants_access
                && params["permissions"]["fileSystem"]["entries"]
                    .as_array()
                    .is_some_and(|requested| {
                        requested.iter().any(|entry| {
                            entry["access"] == "deny"
                                && !entries.is_some_and(|grants| {
                                    grants.iter().any(|grant| same_json(grant, entry))
                                })
                        })
                    })
            {
                return Err("权限回应不能移除请求中的拒绝规则。".into());
            }
            Ok(response.clone())
        }
        "mcpServer/elicitation/request"
            if matches!(
                params["mode"].as_str(),
                Some("url" | "form" | "openai/form" | "openaiForm")
            ) =>
        {
            require_shape(response, &["action", "content", "_meta"], &["action"])?;
            if !matches!(
                response["action"].as_str(),
                Some("accept" | "decline" | "cancel")
            ) {
                return Err("插件响应动作不正确。".into());
            }
            if response["action"] == "accept" && params["mode"] != "url" {
                let mut schema = params
                    .get("requestedSchema")
                    .filter(|schema| schema.is_object())
                    .ok_or("插件请求缺少表单 Schema。")?
                    .clone();
                if params["mode"] == "form" {
                    if schema.get("required").is_some_and(Value::is_null) {
                        schema.as_object_mut().unwrap().remove("required");
                    }
                    if let Some(properties) =
                        schema.get_mut("properties").and_then(Value::as_object_mut)
                    {
                        for field in properties.values_mut().filter_map(Value::as_object_mut) {
                            for key in [
                                "minLength",
                                "maxLength",
                                "minimum",
                                "maximum",
                                "minItems",
                                "maxItems",
                                "format",
                                "enum",
                                "oneOf",
                            ] {
                                if field.get(key).is_some_and(Value::is_null) {
                                    field.remove(key);
                                }
                            }
                        }
                    }
                }
                let validator = jsonschema::options()
                    .with_draft(jsonschema::Draft::Draft7)
                    .should_validate_formats(true)
                    .should_ignore_unknown_formats(true)
                    .with_format("email", valid_email)
                    .offline()
                    .build(&schema)
                    .map_err(|_| "插件表单内容不符合请求 Schema。")?;
                if !validator.is_valid(&response["content"]) {
                    return Err("插件表单内容不符合请求 Schema。".into());
                }
            } else if !response["content"].is_null() {
                return Err("取消、拒绝或 URL 确认不能携带表单内容。".into());
            }
            Ok(response.clone())
        }
        "acp/requestPermission" => {
            require_shape(response, &["outcome", "_meta"], &["outcome"])?;
            let outcome = &response["outcome"];
            match outcome["outcome"].as_str() {
                Some("cancelled") => {
                    require_shape(outcome, &["outcome"], &["outcome"])?;
                    Ok(response.clone())
                }
                Some("selected") => {
                    require_shape(outcome, &["outcome", "optionId"], &["outcome", "optionId"])?;
                    let chosen = outcome["optionId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or("批准决定必须来自本次请求提供的选项。")?;
                    let valid = params["options"].as_array().is_some_and(|options| {
                        options
                            .iter()
                            .any(|option| option["optionId"].as_str() == Some(chosen))
                    });
                    if !valid {
                        return Err("批准决定必须来自本次请求提供的选项。".into());
                    }
                    Ok(response.clone())
                }
                _ => Err("原生响应字段不正确。".into()),
            }
        }
        _ => Err("这个请求需要尚未接入的宿主能力，不能提交人工响应。".into()),
    }
}

// The existing MCP SDK uses ajv-formats: ASCII mailbox atoms and a dotted hostname.
fn valid_email(value: &str) -> bool {
    let Some((mailbox, hostname)) = value.split_once('@') else {
        return false;
    };
    let atom = |character: u8| {
        character.is_ascii_alphanumeric() || b"!#$%&'*+/=?^_`{|}~-".contains(&character)
    };
    if !mailbox
        .split('.')
        .all(|part| !part.is_empty() && part.bytes().all(atom))
    {
        return false;
    }
    let mut count = 0;
    for label in hostname.split('.') {
        count += 1;
        if label.is_empty()
            || !label.as_bytes()[0].is_ascii_alphanumeric()
            || !label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
            || !label
                .bytes()
                .all(|character| character.is_ascii_alphanumeric() || character == b'-')
        {
            return false;
        }
    }
    count > 1
}

fn subset(granted: &Value, requested: &Value) -> bool {
    match granted {
        Value::Array(values) => requested.as_array().is_some_and(|entries| {
            values
                .iter()
                .all(|value| entries.iter().any(|entry| same_json(entry, value)))
        }),
        Value::Object(values) => requested.as_object().is_some_and(|entries| {
            values
                .iter()
                .all(|(key, value)| entries.get(key).is_some_and(|entry| subset(value, entry)))
        }),
        _ => same_json(granted, requested),
    }
}

fn same_json(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left
            .as_f64()
            .zip(right.as_f64())
            .is_some_and(|(left, right)| {
                left == right
                    && (left != 0.0 || left.is_sign_negative() == right.is_sign_negative())
            }),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| same_json(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .all(|(key, left)| right.get(key).is_some_and(|right| same_json(left, right)))
        }
        _ => left == right,
    }
}

fn permission_profile() -> &'static jsonschema::Validator {
    static PROFILE: OnceLock<jsonschema::Validator> = OnceLock::new();
    PROFILE.get_or_init(|| {
        let strings = json!({"type":["array","null"],"items":{"type":"string"}});
        jsonschema::options().offline().with_draft(jsonschema::Draft::Draft7).build(&json!({
            "type":"object","additionalProperties":false,"properties":{
                "network":{"type":["object","null"],"additionalProperties":false,"properties":{"enabled":{"type":["boolean","null"]}}},
                "fileSystem":{"type":["object","null"],"additionalProperties":false,"properties":{
                    "read":strings,"write":strings,"globScanMaxDepth":{"type":["integer","null"],"minimum":1},
                    "entries":{"type":["array","null"],"items":{"type":"object","required":["access","path"],"additionalProperties":false,"properties":{
                        "access":{"enum":["read","write","deny"]},"path":{"type":"object","required":["type"],"properties":{"type":{"enum":["path","glob_pattern","special"]}}}
                    }}}
                }}
            }
        })).expect("the fixed native permission schema must be valid")
    })
}

fn approval_decisions(method: &str, params: &Value) -> Vec<Value> {
    if let Some(decisions) = params["availableDecisions"].as_array() {
        return decisions.clone();
    }
    if matches!(method, "execCommandApproval" | "applyPatchApproval") {
        return vec![
            json!("approved"),
            json!("approved_for_session"),
            json!({"denied":{"rejection":"用户拒绝此操作"}}),
            json!("abort"),
        ];
    }
    let mut decisions = vec![
        json!("accept"),
        json!("acceptForSession"),
        json!("decline"),
        json!("cancel"),
    ];
    if method == "item/commandExecution/requestApproval" {
        if params["proposedExecpolicyAmendment"].is_array() {
            decisions.push(json!({"acceptWithExecpolicyAmendment":{"execpolicy_amendment":params["proposedExecpolicyAmendment"]}}));
        }
        if let Some(amendments) = params["proposedNetworkPolicyAmendments"].as_array() {
            decisions.extend(amendments.iter().map(|amendment| json!({"applyNetworkPolicyAmendment":{"network_policy_amendment":amendment}})));
        }
    }
    decisions
}

fn require_shape(value: &Value, keys: &[&str], required: &[&str]) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("原生响应字段不正确。".into());
    };
    if object.keys().any(|key| !keys.contains(&key.as_str()))
        || required.iter().any(|key| !object.contains_key(*key))
    {
        return Err("原生响应字段不正确。".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_responses_approval_accepts_only_exact_decisions_supplied_by_the_request() {
        let rule =
            json!({"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["git","status"]}});
        let params = json!({"availableDecisions":["decline",rule]});
        assert_eq!(
            validate(
                "item/commandExecution/requestApproval",
                &params,
                &json!({"decision":rule})
            )
            .unwrap(),
            json!({"decision":rule})
        );
        assert!(validate(
            "item/commandExecution/requestApproval",
            &params,
            &json!({"decision":"accept"})
        )
        .is_err());
        assert!(validate(
            "item/commandExecution/requestApproval",
            &params,
            &json!({"decision":{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["git"]}}})
        )
        .is_err());
        assert!(validate(
            "item/fileChange/requestApproval",
            &json!({"availableDecisions":[]}),
            &json!({"decision":"accept"})
        )
        .is_err());
    }

    #[test]
    fn native_responses_approval_uses_the_established_modern_and_legacy_fallbacks() {
        let params = json!({"proposedExecpolicyAmendment":["echo"],"proposedNetworkPolicyAmendments":[{"host":"example.invalid","action":"allow"}]});
        for decision in [
            json!("acceptForSession"),
            json!({"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["echo"]}}),
            json!({"applyNetworkPolicyAmendment":{"network_policy_amendment":{"host":"example.invalid","action":"allow"}}}),
        ] {
            assert_eq!(
                validate(
                    "item/commandExecution/requestApproval",
                    &params,
                    &json!({"decision":decision})
                )
                .unwrap(),
                json!({"decision":decision})
            );
        }
        for method in ["execCommandApproval", "applyPatchApproval"] {
            assert!(validate(method, &json!({}), &json!({"decision":"approved"})).is_ok());
            assert!(validate(
                method,
                &json!({}),
                &json!({"decision":{"denied":{"rejection":"用户拒绝此操作"}}})
            )
            .is_ok());
            assert!(validate(method, &json!({}), &json!({"decision":"accept"})).is_err());
        }
        assert!(validate(
            "item/fileChange/requestApproval",
            &params,
            &json!({"decision":{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["echo"]}}})
        )
        .is_err());
    }

    #[test]
    fn native_responses_answers_are_bound_to_actual_question_ids_and_string_answers() {
        let params = json!({"questions":[{"id":"actual"},{"id":"second"}]});
        for response in [
            json!({"answers":{"actual":{"answers":["free text"]}}}),
            json!({"answers":{}}),
        ] {
            assert_eq!(
                validate("item/tool/requestUserInput", &params, &response).unwrap(),
                response
            );
        }
        for response in [
            json!({"answers":{"invented":{"answers":["x"]}}}),
            json!({"answers":{"actual":{"answers":[1]}}}),
            json!({"answers":{"actual":{}}}),
            json!({"answers":{"actual":{"answers":[],"extra":true}}}),
            json!({"answers":[]}),
            json!({"answers":{},"extra":true}),
        ] {
            assert!(
                validate("item/tool/requestUserInput", &params, &response).is_err(),
                "invalid question response accepted: {response}"
            );
        }
    }

    #[test]
    fn native_responses_permission_grants_are_typed_subsets_with_bounded_scope() {
        let permissions = json!({"network":{"enabled":true},"fileSystem":{"write":["G:/project/a"],"read":["G:/project/b"],"globScanMaxDepth":3}});
        let params = json!({"permissions":permissions,"scope":"turn"});
        for response in [
            json!({"permissions":{},"scope":"turn"}),
            json!({"permissions":{"fileSystem":{"write":["G:/project/a"]}}}),
            json!({"permissions":permissions,"strictAutoReview":true}),
        ] {
            assert_eq!(
                validate("item/permissions/requestApproval", &params, &response).unwrap(),
                response
            );
        }
        for response in [
            json!({"permissions":permissions,"scope":"session"}),
            json!({"permissions":{"fileSystem":{"write":["G:/"]}}}),
            json!({"permissions":{"surprise":true}}),
            json!({"permissions":[]}),
            json!({"permissions":{},"scope":false}),
            json!({"permissions":{},"strictAutoReview":"yes"}),
            json!({"permissions":{"fileSystem":{"globScanMaxDepth":0}}}),
        ] {
            assert!(
                validate("item/permissions/requestApproval", &params, &response).is_err(),
                "invalid permission grant accepted: {response}"
            );
        }
        assert!(validate(
            "item/permissions/requestApproval",
            &json!({"permissions":permissions}),
            &json!({"permissions":permissions,"scope":"session"})
        )
        .is_ok());
        let invalid = json!({"permissions":{"network":{"enabled":"yes"}}});
        assert!(validate("item/permissions/requestApproval", &invalid, &invalid).is_err());
    }

    #[test]
    fn native_responses_permissions_preserve_requested_denies_when_granting_filesystem_access() {
        let deny = json!({"access":"deny","path":{"type":"path","path":"G:/project/private"}});
        let params = json!({"permissions":{"fileSystem":{"read":["G:/project"],"write":["G:/project"],"entries":[deny]}}});
        for access in ["read", "write"] {
            for entries in [None, Some(json!([]))] {
                let mut file_system = json!({access:["G:/project"]});
                if let Some(entries) = entries {
                    file_system["entries"] = entries;
                }
                let error = validate(
                    "item/permissions/requestApproval",
                    &params,
                    &json!({"permissions":{"fileSystem":file_system}}),
                )
                .unwrap_err();
                assert!(error.contains("拒绝规则"));
                file_system["entries"] = json!([deny]);
                assert!(validate(
                    "item/permissions/requestApproval",
                    &params,
                    &json!({"permissions":{"fileSystem":file_system}})
                )
                .is_ok());
            }
        }
        for permissions in [
            json!({}),
            json!({"fileSystem":{}}),
            json!({"fileSystem":{"read":[],"write":[],"entries":[]}}),
        ] {
            assert!(validate(
                "item/permissions/requestApproval",
                &params,
                &json!({"permissions":permissions})
            )
            .is_ok());
        }
    }

    #[test]
    fn native_responses_elicitation_url_and_declines_never_carry_form_content() {
        for (mode, action) in [
            ("url", "accept"),
            ("form", "decline"),
            ("openai/form", "cancel"),
            ("openaiForm", "decline"),
        ] {
            let params = json!({"mode":mode});
            for response in [
                json!({"action":action}),
                json!({"action":action,"content":null,"_meta":null}),
            ] {
                assert_eq!(
                    validate("mcpServer/elicitation/request", &params, &response).unwrap(),
                    response
                );
            }
            assert!(validate(
                "mcpServer/elicitation/request",
                &params,
                &json!({"action":action,"content":{"fake":"proof"}})
            )
            .is_err());
        }
        for response in [
            json!({"action":"approve"}),
            json!({"action":"accept","surprise":true}),
        ] {
            assert!(validate(
                "mcpServer/elicitation/request",
                &json!({"mode":"url"}),
                &response
            )
            .is_err());
        }
        assert!(validate(
            "mcpServer/elicitation/request",
            &json!({"mode":"openai/userVerification"}),
            &json!({"action":"accept"})
        )
        .is_err());
        assert!(validate("currentTime/read", &json!({}), &json!({"currentTimeAt":1})).is_err());
        assert!(validate("item/tool/call", &json!({}), &json!({"success":true})).is_err());
    }

    #[test]
    fn native_responses_forms_validate_schema_constraints_and_formats_without_external_retrieval() {
        let schema = json!({"type":"object","properties":{"age":{"type":"integer","minimum":18},"email":{"type":"string","format":"email"},"tags":{"type":"array","minItems":1,"items":{"enum":["a","b"]}}},"required":["age"],"additionalProperties":false});
        for mode in ["form", "openai/form", "openaiForm"] {
            let params = json!({"mode":mode,"requestedSchema":schema});
            let response = json!({"action":"accept","content":{"age":21,"email":"person@example.test","tags":["a"]},"_meta":null});
            assert_eq!(
                validate("mcpServer/elicitation/request", &params, &response).unwrap(),
                response
            );
            for content in [
                json!({"age":10}),
                json!({"age":21.5}),
                json!({"age":21,"email":"not-an-email"}),
                json!({"age":21,"tags":[]}),
                json!({"age":21,"extra":true}),
                json!({}),
            ] {
                assert!(
                    validate(
                        "mcpServer/elicitation/request",
                        &params,
                        &json!({"action":"accept","content":content})
                    )
                    .is_err(),
                    "invalid form content accepted: {content}"
                );
            }
        }
        for reference in [
            "https://example.invalid/schema.json",
            "file:///synthetic-schema.json",
        ] {
            let params = json!({"mode":"form","requestedSchema":{"$ref":reference}});
            assert!(validate(
                "mcpServer/elicitation/request",
                &params,
                &json!({"action":"accept","content":{}})
            )
            .is_err());
        }
    }

    #[test]
    fn native_responses_forms_normalize_nullable_rmcp_metadata_while_retaining_real_formats() {
        let params = json!({"mode":"form","requestedSchema":{"type":"object","required":null,"properties":{"email":{"type":"string","format":"email","minLength":null,"maxLength":null,"minimum":null,"maximum":null,"minItems":null,"maxItems":null,"enum":null,"oneOf":null,"default":null}}}});
        assert!(validate(
            "mcpServer/elicitation/request",
            &params,
            &json!({"action":"accept","content":{"email":"person@example.test"}})
        )
        .is_ok());
        for email in ["not-an-email", "person@localhost"] {
            assert!(
                validate(
                    "mcpServer/elicitation/request",
                    &params,
                    &json!({"action":"accept","content":{"email":email}})
                )
                .is_err(),
                "invalid email accepted: {email}"
            );
        }
        let unknown = json!({"mode":"form","requestedSchema":{"type":"string","format":"fixture-unknown-format"}});
        assert!(validate(
            "mcpServer/elicitation/request",
            &unknown,
            &json!({"action":"accept","content":"opaque"})
        )
        .is_ok());
    }

    #[test]
    fn native_responses_json_number_representations_follow_the_existing_node_boundary() {
        let params = json!({"availableDecisions":[{"permit":{"limit":3.0}}]});
        assert!(validate(
            "item/commandExecution/requestApproval",
            &params,
            &json!({"decision":{"permit":{"limit":3}}})
        )
        .is_ok());
        assert!(validate(
            "item/commandExecution/requestApproval",
            &params,
            &json!({"decision":{"permit":{"limit":4}}})
        )
        .is_err());
        let params = json!({"permissions":{"fileSystem":{"globScanMaxDepth":3.0}}});
        assert!(validate(
            "item/permissions/requestApproval",
            &params,
            &json!({"permissions":{"fileSystem":{"globScanMaxDepth":3}}})
        )
        .is_ok());
        assert!(validate(
            "item/commandExecution/requestApproval",
            &json!({"availableDecisions":[-0.0]}),
            &json!({"decision":0})
        )
        .is_err());
    }

    #[test]
    fn native_responses_acp_permission_accepts_only_advertised_options_or_cancelled() {
        let params = json!({
            "options": [
                { "optionId": "allow-once", "name": "允许一次", "kind": "allow_once" },
                { "optionId": "reject-once", "name": "拒绝", "kind": "reject_once" }
            ]
        });
        for response in [
            json!({ "outcome": { "outcome": "selected", "optionId": "allow-once" } }),
            json!({ "outcome": { "outcome": "selected", "optionId": "reject-once" }, "_meta": null }),
            json!({ "outcome": { "outcome": "cancelled" } }),
        ] {
            assert_eq!(
                validate("acp/requestPermission", &params, &response).unwrap(),
                response
            );
        }
        for invalid in [
            json!({ "outcome": { "outcome": "selected", "optionId": "invented" } }),
            json!({ "outcome": { "outcome": "selected", "optionId": "" } }),
            json!({ "outcome": { "outcome": "selected" } }),
            json!({ "outcome": { "outcome": "cancelled", "optionId": "allow-once" } }),
            json!({ "outcome": { "outcome": "approved" } }),
            json!({ "outcome": { "outcome": "cancelled" }, "extra": true }),
        ] {
            assert!(
                validate("acp/requestPermission", &params, &invalid).is_err(),
                "invalid ACP permission response accepted: {invalid}"
            );
        }
    }
}
