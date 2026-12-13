#[path = "../src/launch.rs"]
mod launch;
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

#[test]
fn startup_honors_the_explicit_workspace_even_when_shell_environment_differs() {
    let expected = root().join("workspace with spaces");
    let mut args = vec![
        OsString::from(format!("--workbench-root={}", expected.display())),
        "--comfy-maintenance".into(),
        "project".into(),
    ];
    let actual = launch::take_root(&mut args, Some(root().into_os_string())).unwrap();
    assert_eq!(actual, Some(expected));
    assert_eq!(args[0], "--comfy-maintenance");
    assert_eq!(args[1], "project");
}

#[test]
fn manual_install_launch_asks_for_a_workspace_instead_of_using_the_build_directory() {
    assert_eq!(launch::take_root(&mut Vec::new(), None).unwrap(), None);
    let mut args = vec!["--boardui-review".into(), "build".into()];
    assert_eq!(
        launch::take_root(&mut args, Some(root().into_os_string())).unwrap(),
        Some(root())
    );
    assert_eq!(args[0], "--boardui-review");
}

#[test]
fn invalid_or_ambiguous_locations_are_rejected_before_startup() {
    for path in [
        Path::new("."),
        Path::new("C:\\workbench"),
        Path::new("\\\\server\\share"),
        &root().join("folder").join(".."),
    ] {
        assert!(launch::take_root(&mut Vec::new(), Some(path.as_os_str().to_owned())).is_err());
    }
    let flag = OsString::from(format!("--workbench-root={}", root().display()));
    assert!(launch::take_root(&mut vec![flag.clone(), flag], None).is_err());
}
