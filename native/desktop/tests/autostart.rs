#[path = "../src/autostart.rs"]
#[allow(dead_code)]
mod autostart;
use autostart::{Entry, Login, Registration};
use std::{cell::RefCell, path::PathBuf};

#[derive(Default)]
struct TestRegistry {
    command: RefCell<Option<Login>>,
    failure: bool,
    ignore: bool,
}
impl Registration for TestRegistry {
    fn entry(&self, login: &Login) -> Result<Entry, String> {
        Ok(match self.command.borrow().as_ref() {
            None => Entry::Absent,
            Some(value) if value == login => Entry::Enabled,
            Some(_) => Entry::Different,
        })
    }
    fn install(&self, login: &Login) -> Result<(), String> {
        if self.failure {
            return Err("没有写入权限".into());
        }
        if !self.ignore {
            *self.command.borrow_mut() = Some(login.clone());
        }
        Ok(())
    }
    fn remove(&self) -> Result<(), String> {
        if self.failure {
            return Err("没有注销权限".into());
        }
        *self.command.borrow_mut() = None;
        Ok(())
    }
}

fn installed() -> Login {
    let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("build folder");
    Login {
        engine: directory.join(if cfg!(windows) {
            "mixcat-engine.exe"
        } else {
            "mixcat-engine"
        }),
        workspace: directory.join("已有工作区"),
        codex: None,
    }
}
#[test]
fn enabling_registers_the_engine_with_the_workbenchs_workspace_and_reads_it_back() {
    let system = TestRegistry::default();
    let login = installed();
    assert!(!login.enabled(&system).unwrap());
    assert!(login.set(&system, true).unwrap());
    assert_eq!(system.command.borrow().as_ref(), Some(&login));
    assert_eq!(
        login.arguments(),
        vec![
            login.engine.to_str().unwrap(),
            "--workbench",
            login.workspace.to_str().unwrap(),
            "--background"
        ]
    );
    assert!(installed().enabled(&system).unwrap());
}
#[test]
fn disabling_removes_the_matching_login_entry_and_reports_its_actual_state() {
    let system = TestRegistry {
        command: RefCell::new(Some(installed())),
        ..Default::default()
    };
    assert!(!installed().set(&system, false).unwrap());
    assert!(system.command.borrow().is_none());
    let mut other = installed();
    other.workspace.push("other");
    system.command.replace(Some(other.clone()));
    assert!(installed().enabled(&system).is_err());
    assert!(installed().set(&system, false).is_err());
    assert_eq!(system.command.borrow().as_ref(), Some(&other));
}
#[test]
fn registration_errors_and_ignored_writes_do_not_report_success() {
    let denied = TestRegistry {
        failure: true,
        ..Default::default()
    };
    assert_eq!(installed().set(&denied, true).unwrap_err(), "没有写入权限");
    assert!(!installed().enabled(&denied).unwrap());
    denied.command.replace(Some(installed()));
    assert_eq!(installed().set(&denied, false).unwrap_err(), "没有注销权限");
    assert!(installed().enabled(&denied).unwrap());
    let ignored = TestRegistry {
        ignore: true,
        ..Default::default()
    };
    assert!(installed().set(&ignored, true).is_err());
    assert!(!installed().enabled(&ignored).unwrap());
}

#[test]
fn windows_arguments_keep_executable_and_workspace_paths_separate() {
    let mut item = Login {
        engine: PathBuf::from(r"G:\应用 目录\mixcat-engine.exe"),
        workspace: PathBuf::from(r"G:\会话 空间"),
        codex: None,
    };
    assert_eq!(
        item.windows_command().unwrap(),
        r#""G:\应用 目录\mixcat-engine.exe" --workbench "G:\会话 空间" --background"#
    );
    item.workspace = PathBuf::from(r"G:\");
    assert_eq!(
        item.windows_command().unwrap(),
        r#""G:\应用 目录\mixcat-engine.exe" --workbench "G:\\" --background"#
    );
    item.workspace = PathBuf::from("工".repeat(261));
    assert!(item.windows_command().is_err());
}

#[test]
#[cfg(windows)]
fn canonical_workspace_is_registered_in_the_format_the_engine_accepts() {
    let login = Login::for_desktop(
        PathBuf::from(r"\\?\G:\工作台"),
        std::path::Path::new(r"\\?\G:\安装目录\mixcat-desktop.exe"),
    )
    .unwrap();
    assert_eq!(login.workspace, PathBuf::from(r"G:\工作台"));
    assert_eq!(
        login.engine,
        PathBuf::from(r"G:\安装目录\mixcat-engine.exe")
    );
}

#[test]
fn desktop_resolves_the_explicit_codex_path_when_recording_login() {
    let exe = std::env::current_exe().unwrap();
    if std::env::var_os("MIXCAT_AUTOSTART_TEST_CHILD").is_none() {
        // Keep other tests' environment intact.
        let result = std::process::Command::new(&exe)
            .args([
                "--exact",
                "desktop_resolves_the_explicit_codex_path_when_recording_login",
            ])
            .env("MIXCAT_AUTOSTART_TEST_CHILD", "1")
            .env("MIXCAT_CODEX", &exe)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        return;
    }
    let login = Login::for_desktop(installed().workspace, &exe).unwrap();
    let args = login.arguments();
    assert_eq!(args[4], "--codex");
    assert_eq!(
        std::fs::canonicalize(args[5]).unwrap(),
        exe.canonicalize().unwrap()
    );
}

#[test]
fn desktop_registration_uses_its_sibling_engine_and_explicit_workspace() {
    let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("installed app");
    let desktop = directory.join(if cfg!(windows) {
        "mixcat-desktop.exe"
    } else {
        "mixcat-desktop"
    });
    let workspace = directory.join("existing workspace");
    let login = Login::for_desktop(workspace.clone(), &desktop).unwrap();
    assert_eq!(
        login.engine,
        directory.join(if cfg!(windows) {
            "mixcat-engine.exe"
        } else {
            "mixcat-engine"
        })
    );
    assert_eq!(login.workspace, workspace);
    assert!(Login::for_desktop(PathBuf::from("relative"), &desktop).is_err());
    assert!(Login::for_desktop(directory, std::path::Path::new("mixcat-desktop")).is_err());
}

#[cfg(windows)]
mod windows_registration {
    use super::*;
    use autostart::windows::{RunValue, WindowsRegistration};

    #[derive(Default)]
    struct FakeRun {
        value: RefCell<Option<String>>,
        denied: bool,
    }
    impl RunValue for FakeRun {
        fn read(&self) -> Result<Option<String>, String> {
            if self.denied {
                return Err("注册表读取失败".into());
            }
            Ok(self.value.borrow().clone())
        }
        fn write(&self, command: &str) -> Result<(), String> {
            *self.value.borrow_mut() = Some(command.into());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            self.value.replace(None);
            Ok(())
        }
    }
    #[test]
    fn login_command_records_the_cli_and_accepts_existing_registrations() {
        let store = FakeRun::default();
        let system = WindowsRegistration::new(&store);
        let mut command = login();
        command.codex = Some(PathBuf::from(r"G:\工具 目录\codex.exe"));
        assert!(command.set(&system, true).unwrap());
        assert_eq!(
            store.value.borrow().as_deref(),
            Some(
                r#""G:\应用 目录\mixcat-engine.exe" --workbench "G:\会话 空间" --background --codex "G:\工具 目录\codex.exe""#
            )
        );
        // A later launch may use a different environment.
        assert!(login().enabled(&system).unwrap());
        assert!(!login().set(&system, false).unwrap());
        assert!(login().set(&system, true).unwrap());
        assert!(command.enabled(&system).unwrap());
        assert!(!command.set(&system, false).unwrap());
        let bad = format!(
            "{} --codex \"relative.exe\"",
            login().windows_command().unwrap()
        );
        store.value.replace(Some(bad.clone()));
        assert!(command.set(&system, false).is_err());
        assert_eq!(store.value.borrow().as_ref(), Some(&bad));
    }
    fn login() -> Login {
        Login {
            engine: PathBuf::from(r"G:\应用 目录\mixcat-engine.exe"),
            workspace: PathBuf::from(r"G:\会话 空间"),
            codex: None,
        }
    }
    #[test]
    fn windows_run_registration_persists_the_quoted_engine_command_and_reads_back_changes() {
        let store = FakeRun::default();
        let system = WindowsRegistration::new(&store);
        assert!(login().set(&system, true).unwrap());
        assert_eq!(
            store.value.borrow().as_deref(),
            Some(r#""G:\应用 目录\mixcat-engine.exe" --workbench "G:\会话 空间" --background"#)
        );
        assert!(login().enabled(&WindowsRegistration::new(&store)).unwrap());
        store.value.replace(None);
        assert!(!login().enabled(&system).unwrap());
        assert!(login().set(&system, true).unwrap());
        assert!(!login().set(&system, false).unwrap());
        assert!(store.value.borrow().is_none());
    }
    #[test]
    fn windows_run_registration_rejects_read_errors_and_preserves_a_different_command() {
        let denied = FakeRun {
            denied: true,
            ..Default::default()
        };
        assert!(login().enabled(&WindowsRegistration::new(&denied)).is_err());
        let store = FakeRun {
            value: RefCell::new(Some("other application".into())),
            ..Default::default()
        };
        let system = WindowsRegistration::new(&store);
        assert!(login().enabled(&system).is_err());
        assert!(login().set(&system, true).is_err());
        assert!(login().set(&system, false).is_err());
        assert_eq!(store.value.borrow().as_deref(), Some("other application"));
    }
}

mod macos_registration {
    use super::*;
    use autostart::macos::LaunchAgent;
    use plist::Value;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn fixture(name: &str) -> PathBuf {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(".runtime/autostart-fixtures")
            .join(format!(
                "{name}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
        assert!(path.is_absolute());
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn launch_agent_registers_separate_arguments_and_disables_only_mixcats_file() {
        let directory = fixture("launch-agent");
        let other = directory.join("another.application.plist");
        fs::write(&other, b"another application").unwrap();
        let system = LaunchAgent::new(directory.clone()).unwrap();
        let login = installed();
        assert!(login.set(&system, true).unwrap());
        let entry = Value::from_file(directory.join("app.mixcat.engine.plist")).unwrap();
        let entry = entry.as_dictionary().unwrap();
        assert_eq!(
            entry.get("Label").and_then(Value::as_string),
            Some("app.mixcat.engine")
        );
        assert_eq!(
            entry.get("RunAtLoad").and_then(Value::as_boolean),
            Some(true)
        );
        let arguments = entry
            .get("ProgramArguments")
            .and_then(Value::as_array)
            .unwrap();
        assert_eq!(
            arguments
                .iter()
                .map(|value| value.as_string().unwrap())
                .collect::<Vec<_>>(),
            vec![
                login.engine.to_str().unwrap(),
                "--workbench",
                login.workspace.to_str().unwrap(),
                "--background"
            ]
        );
        assert!(login
            .enabled(&LaunchAgent::new(directory.clone()).unwrap())
            .unwrap());
        assert!(!login.set(&system, false).unwrap());
        assert!(!directory.join("app.mixcat.engine.plist").exists());
        assert_eq!(fs::read(&other).unwrap(), b"another application");
    }

    #[test]
    fn launch_agent_records_the_cli_and_can_be_removed_without_it_in_path() {
        let directory = fixture("cli");
        let system = LaunchAgent::new(directory.clone()).unwrap();
        let mut login = installed();
        let cli = directory.join("工具 目录").join("codex");
        login.codex = Some(cli.clone());
        assert!(login.set(&system, true).unwrap());
        let entry = Value::from_file(directory.join("app.mixcat.engine.plist")).unwrap();
        let args = entry.as_dictionary().unwrap()["ProgramArguments"]
            .as_array()
            .unwrap();
        assert_eq!(args.len(), 6);
        assert_eq!(args[4].as_string(), Some("--codex"));
        assert_eq!(args[5].as_string(), cli.to_str());
        assert!(installed().enabled(&system).unwrap());
        assert!(!installed().set(&system, false).unwrap());
        assert!(installed().set(&system, true).unwrap());
        assert!(login.enabled(&system).unwrap());
        assert!(!login.set(&system, false).unwrap());
    }

    #[test]
    fn launch_agent_preserves_a_different_entry_and_reports_unreadable_registration() {
        let directory = fixture("invalid-agent");
        let system = LaunchAgent::new(directory.clone()).unwrap();
        let mut other = installed();
        other.workspace.push("another workspace");
        assert!(other.set(&system, true).unwrap());
        assert!(installed().enabled(&system).is_err());
        assert!(installed().set(&system, true).is_err());
        assert!(installed().set(&system, false).is_err());
        assert!(other.enabled(&system).unwrap());
        fs::write(
            directory.join("app.mixcat.engine.plist"),
            b"not a property list",
        )
        .unwrap();
        assert!(installed().enabled(&system).is_err());
        assert!(installed().set(&system, false).is_err());
        assert_eq!(
            fs::read(directory.join("app.mixcat.engine.plist")).unwrap(),
            b"not a property list"
        );
    }
}
