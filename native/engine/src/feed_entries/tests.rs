use super::*;
use std::{fs, path::PathBuf, process::Command};

pub(crate) fn oracle(mode: &str) -> (PathBuf, Value) {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    #[cfg(windows)]
    let repo = PathBuf::from(repo.to_string_lossy().trim_start_matches(r"\\?\"));
    let root = repo
        .join(".runtime/verification")
        .join(format!("entries-{}", crate::feed_store::uuid().unwrap()));
    crate::paths::check_path(&root).unwrap();
    fs::create_dir_all(&root).unwrap();
    let output =
        Command::new(std::env::var_os("MIXCAT_TEST_NODE").unwrap_or_else(|| "node".into()))
            .args([
                "--import",
                "tsx",
                "native/engine/tests/feed-entries-oracle.ts",
                mode,
            ])
            .arg(&root)
            .current_dir(&repo)
            .env("TSX_DISABLE_CACHE", "1")
            .env("NODE_DISABLE_COMPILE_CACHE", "1")
            .output()
            .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    (root, serde_json::from_slice(&output.stdout).unwrap())
}

#[test]
fn entries_search_matches_typescript_queries_pagination_and_rejections_on_old_data() {
    let (root, fixture) = oracle("search");
    let store = crate::feed_store::FeedStore::open(&root).unwrap();
    let before = store.revision().unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let result = command(store.db(), &case["command"]);
        if case.get("error").is_some() {
            assert!(result.is_err(), "{}", case["command"]);
        } else {
            assert_eq!(result.unwrap(), case["reply"], "{}", case["command"]);
        }
    }
    assert_eq!(store.revision().unwrap(), before);
}

fn without_live_times(
    mut value: Value,
    generated_ids: &std::collections::HashSet<String>,
) -> Value {
    fn visit(
        value: &mut Value,
        generated_ids: &std::collections::HashSet<String>,
        inherited: bool,
    ) {
        match value {
            Value::Object(fields) => {
                let generated = inherited
                    || fields
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| generated_ids.contains(id));
                for (key, value) in fields {
                    if (["updatedAt", "readAt"].contains(&key.as_str())
                        || generated && ["firstCollectedAt", "collectedAt"].contains(&key.as_str()))
                        && value.is_string()
                    {
                        *value = serde_json::json!("<live-time>");
                    } else {
                        visit(value, generated_ids, generated);
                    }
                }
            }
            Value::Array(values) => {
                for value in values {
                    visit(value, generated_ids, inherited);
                }
            }
            _ => {}
        }
    }
    visit(&mut value, generated_ids, false);
    value
}

#[test]
fn entries_notes_replay_old_receipts_and_reject_conflicts_after_reopening() {
    let (root, fixture) = oracle("note");
    replay_entry_cases(&root, &fixture);
}

fn replay_entry_cases(root: &std::path::Path, fixture: &Value) {
    fn replace(value: &mut Value, aliases: &std::collections::HashMap<String, String>) {
        match value {
            Value::String(text) => {
                if let Some(alias) = aliases.get(text) {
                    *text = alias.clone();
                }
            }
            Value::Object(fields) => {
                for value in fields.values_mut() {
                    replace(value, aliases);
                }
            }
            Value::Array(values) => {
                for value in values {
                    replace(value, aliases);
                }
            }
            _ => {}
        }
    }
    let mut aliases = std::collections::HashMap::<String, String>::new();
    for case in fixture["cases"].as_array().unwrap() {
        let store = crate::feed_store::FeedStore::open(root).unwrap();
        let before = store.revision().unwrap();
        let mut input = case["command"].clone();
        replace(&mut input, &aliases);
        let result = if input["type"] == "get_feed_entry" {
            crate::feed_reads::command(store.db(), &input).map(|mut reply| {
                reply.as_object_mut().unwrap().remove("snapshot");
                reply
            })
        } else {
            store.transaction(|db| command(db, &input))
        };
        if let Some(error) = case.get("error") {
            let actual = result.unwrap_err();
            if !error.as_str().unwrap().starts_with('[') {
                assert_eq!(actual, error.as_str().unwrap());
            }
            assert_eq!(store.revision().unwrap(), before);
        } else {
            let mut actual = result.unwrap();
            if case["reply"]["receipt"]["outcome"] == "new" {
                let expected_id = case["reply"]["receipt"]["entryId"].as_str().unwrap();
                let actual_id = actual["receipt"]["entryId"].as_str().unwrap();
                if let Some(previous) = aliases.get(expected_id) {
                    assert_eq!(
                        actual_id, previous,
                        "receipt replay allocated a different entry"
                    );
                } else {
                    assert!(
                        !aliases.values().any(|value| value == actual_id),
                        "independent results shared an entry"
                    );
                    aliases.insert(expected_id.to_owned(), actual_id.to_owned());
                }
            }
            let reverse = aliases
                .iter()
                .map(|(left, right)| (right.clone(), left.clone()))
                .collect();
            replace(&mut actual, &reverse);
            let generated_ids = aliases.keys().cloned().collect();
            assert_eq!(
                without_live_times(actual, &generated_ids),
                without_live_times(case["reply"].clone(), &generated_ids),
                "{}",
                case["command"]
            );
        }
    }
}

#[test]
fn entries_receipt_storage_fault_rolls_back_the_entry_discovery_and_revision() {
    let (root, _) = oracle("search");
    let store = crate::feed_store::FeedStore::open(&root).unwrap();
    let before = command(
        store.db(),
        &serde_json::json!({"type":"search_feed_entries","query":{}}),
    )
    .unwrap();
    store.db().execute_batch("CREATE TRIGGER fixture_receipt_fault BEFORE INSERT ON feed_receipts BEGIN SELECT RAISE(ABORT,'fixture receipt fault'); END;").unwrap();
    let input = serde_json::json!({"type":"update_feed_entry","mutation":{"operation":"createText","requestId":"atomic-result","input":{"title":"原子保存","body":"实际正文","coverage":"full"}}});
    let error = store.transaction(|db| command(db, &input)).unwrap_err();
    assert!(error.contains("fixture receipt fault"));
    assert_eq!(
        command(
            store.db(),
            &serde_json::json!({"type":"search_feed_entries","query":{}})
        )
        .unwrap(),
        before
    );
    store
        .db()
        .execute_batch("DROP TRIGGER fixture_receipt_fault")
        .unwrap();
    let saved = store.transaction(|db| command(db, &input)).unwrap();
    let repeated = store.transaction(|db| command(db, &input)).unwrap();
    assert_eq!(saved, repeated);
    assert_eq!(
        saved["entry"]["firstCollectedAt"],
        saved["entry"]["updatedAt"]
    );
    assert!(chrono::DateTime::parse_from_rfc3339(
        saved["entry"]["firstCollectedAt"].as_str().unwrap()
    )
    .is_ok());
}

#[test]
fn entries_manual_text_and_completed_answers_persist_and_keep_retired_receipt_identity() {
    let (root, fixture) = oracle("create-answer");
    replay_entry_cases(&root, &fixture);
}

#[test]
fn entries_read_star_and_permanent_deletion_remove_links_without_replaying_changes() {
    let (root, fixture) = oracle("flags-delete");
    replay_entry_cases(&root, &fixture);
}

#[test]
fn entries_external_intents_and_agent_receipt_identity_match_typescript() {
    let (root, fixture) = oracle("receipts");
    for case in fixture["cases"].as_array().unwrap() {
        let store = crate::feed_store::FeedStore::open(&root).unwrap();
        let action = &case["command"];
        let id = action["requestId"].as_str().unwrap();
        let result = store.transaction(|db| match action["action"].as_str().unwrap() {
            "check" => check_user_request(db, id, &action["input"]).map(|_| Value::Null),
            "complete" => complete_user_request(db, id, &action["input"], &action["response"]),
            _ => {
                let mut input = action["input"].clone();
                if id == "numeric" {
                    input["expectedRevision"] = serde_json::json!(1.0);
                }
                request(db, id, &input, &action["actor"], || {
                    Ok(action["response"].clone())
                })
            }
        });
        if let Some(error) = case.get("error") {
            assert_eq!(result.unwrap_err(), error.as_str().unwrap());
        } else {
            assert_eq!(result.unwrap(), case["reply"], "{action}");
        }
    }
}
