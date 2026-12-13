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
mod history;
mod items;
mod mcp;
mod mcp_reads;
mod mcp_transport;
mod native_responses;
mod native_session;
mod notes;
mod paths;
mod prepare;
mod project;
mod registration;
mod reviews;
mod session_queries;
mod state;
mod storage;
mod templates;
#[cfg(test)]
mod test_oracle;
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
            "Usage: mixcat-engine --workbench <existing-workbench-root> [--background]".into(),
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
    if args.next().is_some() {
        return Err("Unexpected engine argument".into());
    }
    connection::serve(&root, background)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
