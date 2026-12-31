use mixcat_engine::{
    state::initial_project_state,
    store::{javascript_json, ProjectStore},
};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn fixture() -> PathBuf {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).unwrap();
    let directory = repo().join(".runtime/project-artifact-tests").join(
        random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>(),
    );
    let project_root = directory.join("项目 空间");
    fs::create_dir_all(&project_root).unwrap();
    let project_root = fs::canonicalize(&project_root).unwrap();
    #[cfg(windows)]
    let project_root = PathBuf::from(project_root.to_string_lossy().trim_start_matches(r"\\?\"));
    let (store, _) = ProjectStore::register(&project_root, || {
        Ok(initial_project_state(
            &project_root,
            "project-artifact-fixture".into(),
            "已有项目".into(),
            "codex",
            false,
            "2026-12-11T00:00:00.000Z",
        ))
    })
    .unwrap();
    drop(store);
    project_root
}

#[test]
fn completion_artifacts_are_durable_immutable_and_replayable() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    let result = json!({"text":"  原始成果\n","evidence":[false,null,0,""]});
    store.artifact("task-result", &result).unwrap();
    let path = root.join(".mixcat/artifacts/task-result.json");
    let body = fs::read_to_string(&path).unwrap();
    assert_eq!(body,"{\n  \"text\": \"  原始成果\\n\",\n  \"evidence\": [\n    false,\n    null,\n    0,\n    \"\"\n  ]\n}");
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), result);
    store.artifact("task-result", &result).unwrap();
    assert!(store
        .artifact("task-result", &json!("different result"))
        .is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), body);
    drop(store);
    let reopened = ProjectStore::open(&root).unwrap();
    reopened.artifact("task-result", &result).unwrap();
    assert_eq!(
        fs::read_dir(root.join(".mixcat/artifacts"))
            .unwrap()
            .count(),
        1
    );
}

#[test]
fn invalid_artifact_ids_cannot_escape_the_project_or_create_other_paths() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    for task in [
        "",
        "../escape",
        "..\\escape",
        "nested/file",
        "nested\\file",
        "task:stream",
        "task_name",
        "含中文",
        "C:\\outside",
    ] {
        assert!(store.artifact(task, &json!("invalid")).is_err(), "{task}");
    }
    assert!(!root.join(".mixcat/artifacts").exists());
    assert!(!root.parent().unwrap().join("escape.json").exists());
}

#[test]
fn linked_existing_files_and_nonfiles_are_rejected_without_overwriting() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    let outside = root.parent().unwrap().join("owned-outside-artifacts.json");
    fs::write(&outside, "\"original\"").unwrap();
    let artifact = root.join(".mixcat/artifacts/task-linked.json");
    fs::create_dir(root.join(".mixcat/artifacts")).unwrap();
    fs::hard_link(&outside, &artifact).unwrap();
    assert!(store.artifact("task-linked", &json!("original")).is_err());
    assert_eq!(fs::read_to_string(&outside).unwrap(), "\"original\"");
    fs::create_dir(root.join(".mixcat/artifacts/task-directory.json")).unwrap();
    assert!(store.artifact("task-directory", &json!("new")).is_err());
    assert!(root.join(".mixcat/artifacts/task-directory.json").is_dir());
}

#[test]
fn linked_artifact_directories_cannot_redirect_completion_writes() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    let directory = root.join(".mixcat/artifacts");
    let target = root.parent().unwrap().join("owned-link-target");
    fs::create_dir(&target).unwrap();
    #[cfg(windows)]
    {
        let output = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(directory.to_string_lossy().replace('/', "\\"))
            .arg(target.to_string_lossy().replace('/', "\\"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &directory).unwrap();
    assert!(store
        .artifact("task-linked-directory", &json!({"result":true}))
        .is_err());
    assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
}

#[test]
fn pending_project_deletion_prevents_artifact_creation() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    fs::write(root.join(".mixcat/state/project-deletion.lock"), "pending").unwrap();
    assert!(store.artifact("task-deleting", &json!(null)).is_err());
    assert!(!root.join(".mixcat/artifacts/task-deleting.json").exists());
}

fn legacy_artifact(root: &Path, task: &str, value: &Value) -> std::process::Output {
    let code = r#"
        import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
        import { join } from 'node:path';
        const [root,task,input] = process.argv.slice(1);
        const dir=join(root,'.mixcat/artifacts');
        mkdirSync(dir,{recursive:true});
        const file=join(dir,task+'.json');
        const body=JSON.stringify(JSON.parse(input),null,2);
        if (existsSync(file)) {
          if(readFileSync(file,'utf8')!==body) throw Error('Unexpected artifact bytes');
        } else writeFileSync(file,body,{flag:'wx'});
    "#;
    Command::new("node")
        .args(["--import", "tsx", "--input-type=module", "-e", code])
        .arg(root)
        .arg(task)
        .arg(value.to_string())
        .current_dir(repo())
        .env("TSX_DISABLE_CACHE", "1")
        .env("NODE_DISABLE_COMPILE_CACHE", "1")
        .output()
        .unwrap()
}

#[test]
fn native_and_existing_typescript_artifacts_replay_each_others_original_bytes() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    let result = json!({"text":"原始成果","items":[null,false,0,""]});
    let legacy = legacy_artifact(&root, "legacy-artifact", &result);
    assert!(
        legacy.status.success(),
        "{}",
        String::from_utf8_lossy(&legacy.stderr)
    );
    store.artifact("legacy-artifact", &result).unwrap();
    store.artifact("native-artifact", &result).unwrap();
    let native = legacy_artifact(&root, "native-artifact", &result);
    assert!(
        native.status.success(),
        "{}",
        String::from_utf8_lossy(&native.stderr)
    );
}

#[test]
fn legacy_replay_preserves_javascript_integer_keys_and_number_serialization() {
    let root = fixture();
    let store = ProjectStore::open(&root).unwrap();
    let result: Value = serde_json::from_str(r#"{"10":"ten","2":"two","01":"not an index","4294967295":"not an index either","0":"zero","nested":{"3":1.0,"1":-0.0,"values":[1e-7,1e-6,1e20,1e21,-1.25e-7,1.2345678901234567,1e308,5e-324]}}"#).unwrap();
    let legacy = legacy_artifact(&root, "legacy-numeric", &result);
    assert!(
        legacy.status.success(),
        "{}",
        String::from_utf8_lossy(&legacy.stderr)
    );
    store.artifact("legacy-numeric", &result).unwrap();
    store.artifact("native-numeric", &result).unwrap();
    let native = legacy_artifact(&root, "native-numeric", &result);
    assert!(
        native.status.success(),
        "{}",
        String::from_utf8_lossy(&native.stderr)
    );
    assert_eq!(
        fs::read(root.join(".mixcat/artifacts/legacy-numeric.json")).unwrap(),
        fs::read(root.join(".mixcat/artifacts/native-numeric.json")).unwrap()
    );
}

#[test]
fn javascript_formatter_matches_node_for_compact_and_pretty_json_values() {
    let mut values = vec![
        json!(1.0),
        json!(-0.0),
        json!(1e-7),
        json!(1e-6),
        json!(1e20),
        json!(1e21),
        json!(f64::MAX),
        json!(f64::MIN_POSITIVE),
        json!(5e-324),
        json!(u64::MAX),
        json!(i64::MIN),
        json!(9007199254740993u64),
        json!(1000000000000000128u64),
        json!(null),
        json!(false),
        json!([]),
        json!({}),
        json!("\0\t\r\n\"\\中文\u{2028}"),
    ];
    let mut bits = 0x4d595df4d0f33173u64;
    for _ in 0..512 {
        bits ^= bits << 13;
        bits ^= bits >> 7;
        bits ^= bits << 17;
        let number = f64::from_bits(bits);
        if number.is_finite() {
            values.push(json!(number));
        }
    }
    let mut value: Value = serde_json::from_str(r#"{"10":"ten","2":"two","01":"string","4294967295":"string","4294967294":"last index","0":"zero","-0":"string","+1":"string"}"#).unwrap();
    value["numbers"] = json!(values);
    let code = "import {readFileSync} from 'node:fs'; const value=JSON.parse(readFileSync(0,'utf8')); process.stdout.write(JSON.stringify(value,null,process.argv[1]==='pretty'?2:undefined));";
    for pretty in [false, true] {
        let mut child = Command::new("node")
            .args([
                "--input-type=module",
                "-e",
                code,
                if pretty { "pretty" } else { "compact" },
            ])
            .current_dir(repo())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(value.to_string().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            javascript_json(&value, pretty),
            String::from_utf8(output.stdout).unwrap(),
            "pretty={pretty}"
        );
    }
}
