fn main() {
    for source in [
        "../../scripts/build-comfy-guest.mjs",
        "../../src/shared",
        "../../package-lock.json",
        "frontend",
    ] {
        println!("cargo:rerun-if-changed={source}");
    }
    let bundle = std::process::Command::new("node")
        .arg("../../scripts/build-comfy-guest.mjs")
        .status()
        .expect("run Node to build the ComfyUI guest bridge");
    assert!(bundle.success(), "build the ComfyUI guest bridge");
    let commands = &[
        "verification_enabled",
        "verification_engine_phase",
        "verification_panel",
        "complete_verification",
        "engine_connected",
        "engine_command",
        "engine_inspect",
        "engine_subscribe",
        "engine_subscribe_feed",
        "engine_channel",
        "panel_command",
        "choose_panel_file",
        "choose_attachments",
        "preview_attachment",
        "desktop_external",
        "choose_directory",
        "engine_autostart",
        "desktop_theme",
        "desktop_unsaved",
        "desktop_feed_unsaved",
        "comfy_guest",
        "probe_hello",
        "probe_echo",
    ];
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(commands));
    tauri_build::try_build(attributes).expect("build Mixcat desktop");
}
