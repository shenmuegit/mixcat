mod agent_protocol;
mod attachments;
mod canvases;
mod capabilities;
mod comfy_artifacts;
mod comfy_broker;
mod comfy_host;
mod comfy_paths;
mod comfy_providers;
mod comfy_rpc;
mod comfy_runs;
mod comfy_runtime;
mod comfy_service;
mod comfy_store;
mod comfy_tools;
mod comfy_vault;
mod commands;
mod connection;
mod deletion;
mod delivery;
mod demo;
mod document_media;
mod documents;
mod feed;
mod files;
mod graph;
mod items;
mod legacy_cleanup;
mod mcp;
mod mcp_reads;
mod mcp_transport;
mod native_responses;
mod native_session;
mod notes;
mod paths;
mod personal_todos;
mod prepare;
mod project;
mod registration;
mod reviews;
mod session_queries;
mod state;
mod storage;
mod templates;
#[cfg(test)]
mod test_records;
mod workflow;
mod workflow_state;

use std::{env, path::PathBuf};

fn run() -> Result<(), String> {
    if let Some(result) = prepare::handle(&env::args_os().skip(1).collect::<Vec<_>>()) {
        println!("{}", result?);
        return Ok(());
    }
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--workbench")) {
        return Err(
            "Usage: mixcat-engine --workbench <existing-workbench-root> [--background [--codex <absolute-path>]]".into(),
        );
    }
    let root = args
        .next()
        .map(PathBuf::from)
        .ok_or("Workbench root is required")?;
    let background = match args.next() {
        None => false,
        Some(value) if value == "--background" => true,
        Some(_) => return Err("Unexpected engine argument".into()),
    };
    if let Some(option) = args.next() {
        if !background || option != "--codex" {
            return Err("Unexpected engine argument".into());
        }
        let cli = args
            .next()
            .map(PathBuf::from)
            .ok_or("Missing Codex executable")?;
        if !cli.is_absolute() || args.next().is_some() {
            return Err("Expected an absolute Codex executable path".into());
        }
        // Only the login process lacks the desktop's environment. Respect a
        // newer explicit override, and use normal discovery if the CLI moved.
        if env::var_os("MIXCAT_CODEX").is_none() && cli.is_file() {
            env::set_var("MIXCAT_CODEX", cli);
        }
    }
    connection::serve(&root, background)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
