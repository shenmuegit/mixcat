use super::*;
use crate::feed_store::{uuid, FeedStore};
use serde_json::json;
use std::{fs, path::PathBuf};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../.runtime/verification/collectiontmp")
            .join(uuid().unwrap());
        crate::paths::check_root(&path).unwrap();
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn queue_cleanup(root: &Path, ids: &[&str]) {
    let store = FeedStore::open(root).unwrap();
    for id in ids {
        let path = collection_data_path(root, id, None);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("private.txt"), "fixture data").unwrap();
        let (_, (device, inode)) = cleanup_directory(store.db(), root, id, None)
            .unwrap()
            .unwrap();
        store
            .db()
            .execute(
                "INSERT INTO feed_collection_cleanup(collection_id,device,inode) VALUES(?,?,?)",
                params![id, device, inode],
            )
            .unwrap();
    }
}

fn map_values(value: &Value, aliases: &[(String, String)], normalize: bool) -> Value {
    match value {
        Value::String(text) => {
            for (alias, id) in aliases {
                let (from, to) = if normalize { (id, alias) } else { (alias, id) };
                if text == from {
                    return json!(to);
                }
                if normalize && *text == format!("input:{from}") {
                    return json!(format!("input:{to}"));
                }
            }
            value.clone()
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|v| map_values(v, aliases, normalize))
                .collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(k, v)| (k.clone(), map_values(v, aliases, normalize)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn compare_trace(name: &str, steps: Value) -> Value {
    let fixture = Fixture::new();
    let ts = fixture.0.join("ts");
    fs::create_dir(&ts).unwrap();
    let expected = crate::test_records::run("collections", name, &ts);
    let rust = fixture.0.join("rust");
    fs::create_dir(&rust).unwrap();
    let store = FeedStore::open(&rust).unwrap();
    let mut aliases = Vec::new();
    let mut results = Vec::new();
    for step in steps.as_array().unwrap() {
        if step.get("seed").is_some() {
            let seed = map_values(&step["seed"], &aliases, false);
            for (key, table) in [
                ("collection", "feed_collections"),
                ("run", "feed_runs"),
                ("entry", "feed_entries"),
            ] {
                if let Some(value) = seed.get(key) {
                    if key == "entry" {
                        store.db().execute("INSERT INTO feed_entries(id,dedup_key,body) VALUES(?,NULL,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",params![value["id"].as_str(),value.to_string()]).unwrap();
                    } else {
                        store
                            .db()
                            .execute(
                                &format!("UPDATE {table} SET body=? WHERE id=?"),
                                params![value.to_string(), value["id"].as_str()],
                            )
                            .unwrap();
                    }
                }
            }
            for (key, table) in [("collectionId", "feed_collections"), ("runId", "feed_runs")] {
                if let Some(id) = seed[key].as_str() {
                    let body: String = store
                        .db()
                        .query_row(
                            &format!("SELECT body FROM {table} WHERE id=?"),
                            [id],
                            |row| row.get(0),
                        )
                        .unwrap();
                    let mut value: Value = serde_json::from_str(&body).unwrap();
                    if let Some(changes) = seed["changes"].as_object() {
                        value.as_object_mut().unwrap().extend(changes.clone());
                    }
                    if let Some(remove) = seed["remove"].as_array() {
                        for key in remove {
                            value.as_object_mut().unwrap().remove(key.as_str().unwrap());
                        }
                    }
                    store
                        .db()
                        .execute(
                            &format!("UPDATE {table} SET body=? WHERE id=?"),
                            params![value.to_string(), id],
                        )
                        .unwrap();
                }
            }
            if let Some(discoveries) = seed["discoveries"].as_array() {
                for discovery in discoveries {
                    store.db().execute("INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES(?,?,?,?)",params![discovery["entryId"].as_str(),discovery["collectionId"].as_str(),discovery["actor"].to_string(),"2026-12-13T01:00:00.000Z"]).unwrap();
                }
            }
            continue;
        }
        let cmd = map_values(&step["command"], &aliases, false);
        let reply = if cmd["type"] == "delete_feed_collection" {
            can_delete(store.db(), &cmd)
                .and_then(|_| {
                    store.transaction(|db| command(db, &rust, &cmd, "2026-12-13T01:00:00.000Z"))
                })
                .and_then(|value| {
                    finish_cleanup(store.db(), &rust)?;
                    Ok(value)
                })
        } else if matches!(
            cmd["type"].as_str(),
            Some("get_feed_collection" | "get_feed_entry" | "list_feed_runs")
        ) {
            crate::feed_reads::command(store.db(), &cmd).map(|mut value| {
                value.as_object_mut().unwrap().remove("snapshot");
                value
            })
        } else {
            store.transaction(|db| command(db, &rust, &cmd, "2026-12-13T01:00:00.000Z"))
        };
        results.push(match reply {
            Ok(value) => {
                if let Some(alias) = step["collectionAlias"].as_str() {
                    aliases.push((
                        alias.into(),
                        value["admission"]["collectionId"].as_str().unwrap().into(),
                    ));
                }
                if let Some(alias) = step["runAlias"].as_str() {
                    aliases.push((
                        alias.into(),
                        value["admission"]["runId"].as_str().unwrap().into(),
                    ));
                }
                json!({"ok":true,"value":map_values(&value, &aliases, true)})
            }
            Err(error) => {
                if step["schema"] == true {
                    json!({"ok":false})
                } else {
                    json!({"ok":false,"error":error})
                }
            }
        });
    }
    assert_eq!(json!(results), expected["results"], "command results");
    drop(store);
    let store = FeedStore::open(&rust).unwrap();
    let snapshot = crate::feed_reads::snapshot(store.db()).unwrap();
    let mut saved = Vec::new();
    for collection in snapshot["collections"].as_array().unwrap().iter().rev() {
        let id = collection["id"].as_str().unwrap();
        let detail = crate::feed_reads::detail(store.db(), id).unwrap();
        let runs = crate::feed_reads::command(
            store.db(),
            &json!({"type":"list_feed_runs","collectionId":id}),
        )
        .unwrap()["runs"]["items"]
            .clone();
        let history = crate::feed_reads::command(
            store.db(),
            &json!({"type":"read_feed_history","collectionId":id}),
        )
        .unwrap()["history"]["items"]
            .clone();
        saved.push(map_values(
            &json!({"detail":detail,"runs":runs,"history":history}),
            &aliases,
            true,
        ));
    }
    assert_eq!(
        json!({"results":results,"saved":saved,"revision":store.revision().unwrap()}),
        expected,
        "persisted trace"
    );
    expected
}

fn material(id: &str) -> Value {
    json!({"id":id,"title":"Saved material","body":"Exact source text","aiSummary":null,"sourceUrl":null,"publishedAt":null,"coverage":"full","referenceEntryIds":[],"revision":3,"firstCollectedAt":"2026-12-13T01:00:00.000Z","updatedAt":"2026-12-13T01:00:00.000Z","readAt":null,"starred":false,"note":""})
}

#[test]
fn admissions_freeze_materials_and_capabilities_while_only_equivalent_collections_coalesce() {
    let a = json!({"model":"model-a","reasoningEffort":"high","skills":[{"name":"collect","path":"fixture/skill"}],"plugins":[{"id":"fixture@official","name":"Fixture"}]});
    let b = json!({"model":"model-b","reasoningEffort":null,"skills":[],"plugins":[]});
    let create = json!({"type":"create_feed_collection","requestId":"create-input","name":"Collection","instruction":"Long-term goal","sourcePreferences":"Official sources","capabilities":b,"trigger":"research","input":{"text":"Research this","materialEntryIds":["material"],"capabilities":a}});
    let collect = json!({"type":"run_feed_collection","collectionId":"$c","requestId":"collect-a","input":{"text":"Collect","materialEntryIds":["material"],"capabilities":a}});
    let mut repeated = collect.clone();
    repeated["requestId"] = json!("collect-b");
    let mut conflict = collect.clone();
    conflict["input"]["text"] = json!("Conflicting text");
    let edit = json!({"type":"edit_feed_collection","collectionId":"$c","requestId":"edit-input","expectedRevision":2,"changes":{"name":" Renamed ","sourcePreferences":"Primary sources"}});
    compare_trace(
        "missing",
        json!([
            {"seed":{"entry":material("material")}},
            {"command":create,"collectionAlias":"$c","runAlias":"$research"},
            {"command":collect,"runAlias":"$collect"},
            {"command":repeated},
            {"command":{"type":"send_feed_message","collectionId":"$c","requestId":"message","input":{"text":"Collect","materialEntryIds":["material"],"capabilities":a}},"runAlias":"$message"},
            {"command":collect},
            {"command":conflict},
            {"command":edit},
            {"command":edit},
            {"command":create},
            {"command":{"type":"send_feed_message","collectionId":"$c","requestId":"choose-b","input":{"text":"Next","capabilities":b}},"runAlias":"$b"},
            {"command":{"type":"run_feed_collection","collectionId":"$c","requestId":"missing","input":{"text":"Missing","materialEntryIds":["missing"]}}}
        ]),
    );
}

#[test]
fn queued_inputs_cancel_once_and_held_queues_wait_for_reconciliation_before_continuing() {
    let cancel = json!({"type":"cancel_feed_run","runId":"$first","requestId":"cancel-first"});
    let resume = json!({"type":"continue_feed_queue","collectionId":"$c","requestId":"continue"});
    compare_trace(
        "cancel-first",
        json!([
            {"command":{"type":"create_feed_collection","requestId":"queue-create","name":"Queue","instruction":"Goal","input":{"text":"First"}},"collectionAlias":"$c","runAlias":"$first"},
            {"seed":{"collectionId":"$c","changes":{"queueHeld":true},"remove":["sourcePreferences","schedule","scheduleRevision","scheduleCoverageStart","nextDueAt"]}},
            {"seed":{"runId":"$first","changes":{"status":"waiting_account"},"remove":["dispatchState","sourcePreferencesSnapshot"]}},
            {"command":cancel},
            {"command":cancel},
            {"command":{"type":"send_feed_message","collectionId":"$c","requestId":"second","input":{"text":"Second"}},"runAlias":"$second"},
            {"seed":{"runId":"$second","changes":{"dispatchState":"unknown"}}},
            {"command":{"type":"cancel_feed_run","runId":"$second","requestId":"cancel-unknown"}},
            {"seed":{"runId":"$second","changes":{"dispatchState":"not_sent","turnId":"turn-started"}}},
            {"command":{"type":"cancel_feed_run","runId":"$second","requestId":"cancel-turn"}},
            {"seed":{"runId":"$second","changes":{"status":"needs_reconciliation","turnId":null}}},
            {"command":{"type":"continue_feed_queue","collectionId":"$c","requestId":"continue-unknown"}},
            {"seed":{"runId":"$second","changes":{"status":"stopping"}}},
            {"command":{"type":"continue_feed_queue","collectionId":"$c","requestId":"continue-stopping"}},
            {"seed":{"runId":"$second","changes":{"status":"failed"}}},
            {"command":resume},
            {"seed":{"collectionId":"$c","changes":{"queueHeld":true}}},
            {"command":resume},
            {"command":{"type":"cancel_feed_run","runId":"$first","requestId":"already-cancelled"}},
            {"command":{"type":"cancel_feed_run","runId":"$second","requestId":"cancel-first"}}
        ]),
    );
}

#[test]
fn schedule_changes_preserve_manual_or_dispatched_work_and_match_existing_revision_rules() {
    let daily =
        json!({"frequency":"daily","enabled":true,"time":"09:00","timeZone":"Asia/Shanghai"});
    let set = json!({"type":"set_feed_schedule","collectionId":"$c","requestId":"daily","expectedRevision":1,"schedule":daily});
    let mut steps = vec![
        json!({"command":{"type":"create_feed_collection","requestId":"schedule-create","name":"Scheduled","instruction":"Goal","input":{"text":"Initial"}},"collectionAlias":"$c","runAlias":"$initial"}),
        json!({"command":{"type":"pause_feed_schedule","collectionId":"$c","requestId":"pause-manual","expectedRevision":1}}),
        json!({"command":set}),
    ];
    for (alias, changes) in [
        (
            "$unsent",
            json!({"trigger":"schedule","status":"waiting_account","scheduleRevision":1}),
        ),
        (
            "$unknown",
            json!({"trigger":"catchup","dispatchState":"unknown","scheduleRevision":1}),
        ),
        (
            "$turn",
            json!({"trigger":"schedule","turnId":"already-started","scheduleRevision":1}),
        ),
        (
            "$running",
            json!({"trigger":"schedule","status":"running","scheduleRevision":1}),
        ),
    ] {
        steps.push(json!({"command":{"type":"send_feed_message","collectionId":"$c","requestId":alias.trim_start_matches('$'),"input":{"text":alias}},"runAlias":alias}));
        let mut seed = json!({"runId":alias,"changes":changes});
        if alias == "$unsent" {
            seed["remove"] = json!(["dispatchState"]);
        }
        steps.push(json!({"seed":seed}));
    }
    steps.extend([
        json!({"command":{"type":"pause_feed_schedule","collectionId":"$c","requestId":"pause","expectedRevision":2}}),
        json!({"command":{"type":"pause_feed_schedule","collectionId":"$c","requestId":"pause-again","expectedRevision":3}}),
        json!({"command":{"type":"resume_feed_schedule","collectionId":"$c","requestId":"resume","expectedRevision":4}}),
        json!({"command":{"type":"set_feed_schedule","collectionId":"$c","requestId":"weekly","expectedRevision":5,"schedule":{"frequency":"weekly","enabled":true,"time":"09:00","timeZone":"Asia/Shanghai","weekday":0}}}),
        json!({"command":{"type":"set_feed_schedule","collectionId":"$c","requestId":"manual","expectedRevision":6,"schedule":{"frequency":"manual"}}}),
        json!({"command":set}),
        json!({"command":{"type":"resume_feed_schedule","collectionId":"$c","requestId":"stale-schedule","expectedRevision":1}}),
    ]);
    let expected = compare_trace("stale-schedule", json!(steps));
    assert_eq!(
        expected["saved"][0]["detail"]["collection"]["scheduleRevision"],
        3
    );
    assert_eq!(expected["saved"][0]["runs"][3]["status"], "cancelled");
}

#[test]
fn permanent_collection_removal_retires_receipts_and_only_removes_its_exclusive_results() {
    let create = json!({"type":"create_feed_collection","requestId":"remove-create","name":"Remove","instruction":"Goal","input":{"text":"Initial"}});
    let queued = json!({"type":"send_feed_message","collectionId":"$c","requestId":"remove-queued","input":{"text":"Queued"}});
    let cancel = json!({"type":"cancel_feed_run","runId":"$queued","requestId":"remove-cancel"});
    let remove = json!({"type":"delete_feed_collection","collectionId":"$c","requestId":"remove","expectedRevision":1});
    let actor_a = json!({"kind":"agent","collectionId":"$c","runId":"$initial","threadId":"thread-a","turnId":"turn-a","callId":"save"});
    let actor_b = json!({"kind":"agent","collectionId":"$other","runId":"$other-run","threadId":"thread-b","turnId":"turn-b","callId":"save"});
    let mut shared = material("shared");
    shared["answerOrigin"] = json!({"collectionId":"$c","runId":"$initial","threadId":"thread-a","turnId":"turn-a","conversationEntryId":"answer"});
    let expected = compare_trace(
        "permanent-delete",
        json!([
            {"command":create,"collectionAlias":"$c","runAlias":"$initial"},
            {"command":queued,"runAlias":"$queued"},
            {"command":cancel},
            {"command":{"type":"create_feed_collection","requestId":"other-create","name":"Other","instruction":"Other goal","input":{"text":"Other"}},"collectionAlias":"$other","runAlias":"$other-run"},
            {"seed":{"entry":material("owned")}},
            {"seed":{"entry":shared}},
            {"seed":{"entry":material("manual")}},
            {"seed":{"discoveries":[
                {"entryId":"owned","collectionId":"$c","actor":actor_a},
                {"entryId":"shared","collectionId":"$c","actor":actor_a},
                {"entryId":"shared","collectionId":"$other","actor":actor_b},
                {"entryId":"manual","collectionId":"$c","actor":actor_a},
                {"entryId":"manual","collectionId":null,"actor":{"kind":"user"}}
            ]}},
            {"command":{"type":"delete_feed_collection","collectionId":"$c","requestId":"stale-remove","expectedRevision":99}},
            {"seed":{"runId":"$initial","changes":{"status":"running"}}},
            {"command":{"type":"delete_feed_collection","collectionId":"$c","requestId":"active-remove","expectedRevision":1}},
            {"seed":{"runId":"$initial","changes":{"status":"steered","dispatchState":"unknown"}}},
            {"command":{"type":"delete_feed_collection","collectionId":"$c","requestId":"unknown-remove","expectedRevision":1}},
            {"seed":{"runId":"$initial","changes":{"status":"stopped","dispatchState":"acknowledged"}}},
            {"command":remove},
            {"command":remove},
            {"command":create},
            {"command":queued},
            {"command":cancel},
            {"command":{"type":"get_feed_collection","collectionId":"$c"}},
            {"command":{"type":"list_feed_runs","collectionId":"$c"}},
            {"command":{"type":"get_feed_entry","entryId":"owned"}},
            {"command":{"type":"get_feed_entry","entryId":"shared"}},
            {"command":{"type":"get_feed_entry","entryId":"manual"}}
        ]),
    );
    assert_eq!(expected["saved"].as_array().unwrap().len(), 1);
}

#[test]
fn strict_command_validation_rejects_bad_fields_and_limits_before_consuming_receipts() {
    let create = json!({"type":"create_feed_collection","requestId":"validate-create","name":"🐈".repeat(512),"instruction":"","input":{"text":""}});
    let mut steps = vec![json!({"command":create,"collectionAlias":"$c","runAlias":"$r"})];
    let mut invalid_creates = Vec::new();
    for (key, value) in [
        ("name", json!(" ")),
        ("name", json!("a".repeat(513))),
        ("name", json!("🐈".repeat(513))),
        ("requestId", json!("../outside")),
        ("instruction", Value::Null),
        ("sourcePreferences", json!("文".repeat(21846))),
        ("extra", json!(true)),
    ] {
        let mut value_create = create.clone();
        value_create[key] = value;
        invalid_creates.push(value_create);
    }
    let base = json!({"type":"run_feed_collection","collectionId":"$c","requestId":"bad-input","input":{"text":""}});
    let mut invalid = vec![
        json!({"type":"edit_feed_collection","collectionId":"$c","requestId":"bad-edit","expectedRevision":1,"changes":{"directory":"fixture"}}),
        json!({"type":"edit_feed_collection","collectionId":"$c","requestId":"bad-edit","expectedRevision":1,"changes":null}),
        json!({"type":"continue_feed_queue","collectionId":"$c","requestId":"bad-continue","extra":true}),
        json!({"type":"cancel_feed_run","runId":"../run","requestId":"bad-cancel"}),
        json!({"type":"delete_feed_collection","collectionId":"$c","requestId":"bad-delete","expectedRevision":0}),
    ];
    invalid.extend(invalid_creates);
    for input in [
        json!({"text":"文".repeat(87382)}),
        json!({"text":"","materialEntryIds":["same","same"]}),
        json!({"text":"","materialEntryIds":(0..51).map(|i|format!("material-{i}")).collect::<Vec<_>>()}),
        json!({"text":"","capabilities":{"skills":[],"plugins":[]}}),
        json!({"text":"","capabilities":{"model":null,"skills":[],"plugins":[],"extra":true}}),
        json!({"text":"","capabilities":{"model":"","skills":[],"plugins":[]}}),
        json!({"text":"","capabilities":{"model":null,"reasoningEffort":"","skills":[],"plugins":[]}}),
        json!({"text":"","capabilities":{"model":null,"skills":[],"plugins":[{"id":"p","name":"n","extra":true}]}}),
        json!({"text":"","extra":true}),
    ] {
        let mut cmd = base.clone();
        cmd["input"] = input;
        invalid.push(cmd);
    }
    for revision in [json!(0), json!(1.25), json!(9_007_199_254_740_992_u64)] {
        invalid.push(json!({"type":"edit_feed_collection","collectionId":"$c","requestId":"bad-revision","expectedRevision":revision,"changes":{}}));
    }
    for schedule in [
        json!({"frequency":"manual","enabled":false}),
        json!({"frequency":"daily","enabled":true,"time":"9:00","timeZone":"UTC"}),
        json!({"frequency":"daily","enabled":false,"time":"09:00","timeZone":"Mars/Olympus"}),
        json!({"frequency":"weekly","enabled":true,"time":"09:00","timeZone":"UTC","weekday":7}),
    ] {
        invalid.push(json!({"type":"set_feed_schedule","collectionId":"$c","requestId":"bad-schedule","expectedRevision":1,"schedule":schedule}));
    }
    for command in invalid {
        steps.push(json!({"command":command,"schema":true}));
    }
    steps.push(json!({"command":{"type":"edit_feed_collection","collectionId":"$c","requestId":"bad-edit","expectedRevision":1,"changes":{"name":"Validated"}}}));
    let expected = compare_trace("bad-edit", json!(steps));
    assert_eq!(expected["revision"], 4);
}

#[test]
fn oversized_material_snapshots_roll_back_creation_and_leave_the_request_available_to_retry() {
    let mut steps = Vec::new();
    for i in 0..4 {
        let mut entry = material(&format!("material-{i}"));
        entry["body"] = json!("x".repeat(256 * 1024));
        steps.push(json!({"seed":{"entry":entry}}));
    }
    steps.push(json!({"command":{"type":"create_feed_collection","requestId":"large","name":"Large","instruction":"Goal","input":{"text":"","materialEntryIds":["material-0","material-1","material-2","material-3"]}}}));
    steps.push(json!({"command":{"type":"create_feed_collection","requestId":"large","name":"Large","instruction":"Goal","input":{"text":"Retry"}},"collectionAlias":"$c","runAlias":"$r"}));
    let expected = compare_trace("large", json!(steps));
    assert_eq!(expected["results"][0]["error"], "输入素材总量超过 1 MiB。");
    assert_eq!(expected["revision"], 3);
}

#[test]
fn original_receipts_remain_replayable_across_writes_and_reopening() {
    let fixture = Fixture::new();
    let root = fixture.0.join("shared");
    fs::create_dir(&root).unwrap();
    let create = json!({"type":"create_feed_collection","requestId":"legacy-create","name":" Legacy ","instruction":"Original goal","input":{"text":"Original input"}});
    let expected = crate::test_records::run("collections", "legacy-create", &root);
    let admission = &expected["results"][0]["value"]["admission"];
    let id = admission["collectionId"].as_str().unwrap();
    let schedule = json!({"type":"set_feed_schedule","collectionId":id,"requestId":"legacy-schedule","expectedRevision":1.0,"schedule":{"frequency":"weekly","enabled":true,"time":"09:00","timeZone":"UTC","weekday":1.0}});
    let scheduled = crate::test_records::run("collections", "legacy-schedule", &root);
    let store = FeedStore::open(&root).unwrap();
    let replay = store
        .transaction(|db| command(db, &root, &create, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    assert_eq!(replay["admission"], *admission);
    let replay_schedule = store
        .transaction(|db| command(db, &root, &schedule, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    assert_eq!(replay_schedule, scheduled["results"][0]["value"]);
    let edit = json!({"type":"edit_feed_collection","collectionId":id,"requestId":"rust-edit","expectedRevision":2,"changes":{"instruction":"Updated from Rust","sourcePreferences":"Primary sources"}});
    let edited = store
        .transaction(|db| command(db, &root, &edit, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    drop(store);
    let store = FeedStore::open(&root).unwrap();
    let first = store
        .transaction(|db| command(db, &root, &create, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    let second = store
        .transaction(|db| command(db, &root, &edit, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    assert_eq!(first["admission"], *admission);
    assert_eq!(first["collection"], edited["collection"]);
    assert_eq!(second, edited);
}

#[test]
fn custom_workspaces_are_normalized_and_confirmed_cleanup_survives_a_writer_handoff() {
    let fixture = Fixture::new();
    let root = fixture.0.join("workbench");
    fs::create_dir(&root).unwrap();
    let workspace = fixture.0.join("workspace");
    fs::create_dir(&workspace).unwrap();
    fs::create_dir(workspace.join("child")).unwrap();
    let create = json!({"type":"create_feed_collection","requestId":"node-directory","name":"Directory","instruction":"Goal","directory":workspace.join("child/.."),"input":{"text":"First"}});
    let expected_directory = json!(workspace
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .trim_start_matches(r"\\?\"));
    let store = FeedStore::open(&root).unwrap();
    store
        .transaction(|db| command(db, &root, &create, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    let mut rust_create = create.clone();
    rust_create["requestId"] = json!("rust-directory");
    let created = store
        .transaction(|db| command(db, &root, &rust_create, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    assert_eq!(
        created["collection"]["collection"]["directory"],
        expected_directory
    );
    let id = created["admission"]["collectionId"].as_str().unwrap();
    let owned = Path::new(expected_directory.as_str().unwrap())
        .join(".mixcat/feed")
        .join(id);
    crate::paths::check_root(&owned).unwrap();
    fs::create_dir_all(&owned).unwrap();
    fs::write(owned.join("session.txt"), "private session").unwrap();
    fs::write(workspace.join("keep.txt"), "user file").unwrap();
    let remove = json!({"type":"delete_feed_collection","collectionId":id,"requestId":"directory-delete","expectedRevision":1});
    can_delete(store.db(), &remove).unwrap();
    let rollback: Result<(), String> = store.transaction(|db| {
        command(db, &root, &remove, "2026-12-13T01:00:00.000Z")?;
        Err("fixture rollback".into())
    });
    assert_eq!(rollback.unwrap_err(), "fixture rollback");
    finish_cleanup(store.db(), &root).unwrap();
    assert!(owned.join("session.txt").exists());
    assert!(feed_reads::detail(store.db(), id).is_ok());
    store
        .transaction(|db| command(db, &root, &remove, "2026-12-13T01:00:00.000Z"))
        .unwrap();
    assert!(owned.exists());
    drop(store);
    let store = FeedStore::open(&root).unwrap();
    finish_cleanup(store.db(), &root).unwrap();
    assert_eq!(
        store
            .db()
            .query_row("SELECT count(*) FROM feed_collections", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(!owned.exists());
    assert_eq!(
        fs::read_to_string(workspace.join("keep.txt")).unwrap(),
        "user file"
    );
}

#[test]
fn directory_admission_rejects_relative_missing_c_drive_and_confirmed_deletion_roots() {
    let fixture = Fixture::new();
    let fenced = fixture.0.join("fenced");
    fs::create_dir(&fenced).unwrap();
    fs::create_dir_all(fenced.join(".mixcat/state")).unwrap();
    fs::write(
        fenced.join(".mixcat/state/project-deletion.lock"),
        "confirmed",
    )
    .unwrap();
    let mut steps = Vec::new();
    for directory in [
        json!("relative/workspace"),
        json!(r"C:\fixture"),
        json!(fixture.0.join("missing")),
        json!(fenced),
    ] {
        steps.push(json!({"command":{"type":"create_feed_collection","requestId":"invalid-directory","name":"Directory","instruction":"Goal","directory":directory,"input":{"text":"First"}},"schema":true}));
    }
    let expected = compare_trace("invalid-directory", json!(steps));
    assert_eq!(expected["revision"], 0);
    assert_eq!(expected["saved"], json!([]));
}

#[test]
fn creation_and_revision_conflict_match_the_existing_command_boundary() {
    let steps = json!([
        {"command":{"type":"create_feed_collection","requestId":"create","name":"  Collection  ","instruction":"Read facts","input":{"text":"First question"}},"collectionAlias":"$c","runAlias":"$r"},
        {"command":{"type":"edit_feed_collection","collectionId":"$c","requestId":"stale","expectedRevision":9,"changes":{"name":"Rejected"}}}
    ]);
    let expected = compare_trace("stale", steps);
    assert_eq!(expected["results"][1]["error"], "采集任务版本冲突。");
}

#[test]
fn reopening_finishes_the_directory_cleanup_confirmed_by_the_existing_workbench() {
    let fixture = Fixture::new();
    let root = fixture.0.join("workbench");
    fs::create_dir(&root).unwrap();
    let id = "11111111-1111-4111-8111-111111111111";
    queue_cleanup(&root, &[id]);
    fs::write(root.join("keep.txt"), "user data").unwrap();
    let store = FeedStore::open(&root).unwrap();
    finish_cleanup(store.db(), &root).unwrap();
    assert!(!root
        .join(".runtime/client/feed/collections")
        .join(id)
        .exists());
    assert_eq!(
        fs::read_to_string(root.join("keep.txt")).unwrap(),
        "user data"
    );
    finish_cleanup(store.db(), &root).unwrap();
}

#[test]
fn cleanup_preserves_a_replaced_directory_and_a_nested_collection_workspace() {
    let fixture = Fixture::new();
    let root = fixture.0.join("workbench");
    fs::create_dir(&root).unwrap();
    let id = "11111111-1111-4111-8111-111111111111";
    queue_cleanup(&root, &[id]);
    let owned = root.join(".runtime/client/feed/collections").join(id);
    let original = owned.with_extension("original");
    fs::rename(&owned, &original).unwrap();
    fs::create_dir(&owned).unwrap();
    fs::write(owned.join("replacement.txt"), "keep").unwrap();
    let store = FeedStore::open(&root).unwrap();
    assert_eq!(
        finish_cleanup(store.db(), &root).unwrap_err(),
        "采集数据目录已被替换，无法确认归属。"
    );
    assert_eq!(
        fs::read_to_string(owned.join("replacement.txt")).unwrap(),
        "keep"
    );
    fs::remove_dir_all(&owned).unwrap();
    fs::rename(&original, &owned).unwrap();
    let nested = owned.join("nested-workspace");
    fs::create_dir(&nested).unwrap();
    store
        .db()
        .execute(
            "INSERT INTO feed_collections(id,body) VALUES('other',?)",
            [json!({"id":"other","directory":nested}).to_string()],
        )
        .unwrap();
    assert_eq!(
        finish_cleanup(store.db(), &root).unwrap_err(),
        "另一个采集任务正使用该目录，不能永久删除。"
    );
    assert!(owned.join("private.txt").exists());
    store
        .db()
        .execute("DELETE FROM feed_collections WHERE id='other'", [])
        .unwrap();
    finish_cleanup(store.db(), &root).unwrap();
}

#[test]
fn a_blocked_cleanup_does_not_prevent_recovery_of_other_confirmed_deletions() {
    let fixture = Fixture::new();
    let root = fixture.0.join("workbench");
    fs::create_dir(&root).unwrap();
    let first = "11111111-1111-4111-8111-111111111111";
    let second = "22222222-2222-4222-8222-222222222222";
    queue_cleanup(&root, &[first, second]);
    let owned = root.join(".runtime/client/feed/collections").join(first);
    fs::rename(&owned, owned.with_extension("original")).unwrap();
    fs::create_dir(&owned).unwrap();
    fs::write(owned.join("replacement.txt"), "keep").unwrap();
    let store = FeedStore::open(&root).unwrap();
    assert_eq!(
        finish_cleanup(store.db(), &root).unwrap_err(),
        "采集数据目录已被替换，无法确认归属。"
    );
    assert_eq!(
        fs::read_to_string(owned.join("replacement.txt")).unwrap(),
        "keep"
    );
    assert!(!root
        .join(".runtime/client/feed/collections")
        .join(second)
        .exists());
    let pending = store
        .db()
        .query_row("SELECT count(*) FROM feed_collection_cleanup", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap();
    assert_eq!(pending, 1);
}
