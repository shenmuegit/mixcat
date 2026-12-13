mod capabilities;
mod commands;
mod connection;
mod deletion;
mod delivery;
mod demo;
mod feed;
mod files;
mod graph;
mod history;
mod mcp;
mod mcp_reads;
mod mcp_transport;
mod native_responses;
mod native_session;
mod paths;
mod project;
mod registration;
mod reviews;
mod session_queries;
mod state;
mod storage;
mod templates;
mod workflow;
mod workflow_state;

use std::{env, path::PathBuf};

fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--workbench")) {
        return Err("Usage: mixcat-engine --workbench <existing-workbench-root>".into());
    }
    let root = args
        .next()
        .map(PathBuf::from)
        .ok_or("Workbench root is required")?;
    if args.next().is_some() {
        return Err("Unexpected engine argument".into());
    }
    connection::serve(commands::Dispatcher::open(&root)?)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
