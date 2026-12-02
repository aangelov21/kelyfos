// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Claude Code starts this binary as its MCP server for agents talking to
    // each other (modules/mcp): no window, just stdin and stdout.
    // ssh runs this binary as its askpass during a Files session, with the
    // session token in the environment (modules/remote_files/askpass.rs).
    if let Ok(token) = std::env::var("KELYFOS_ASKPASS") {
        std::process::exit(kelyfos_lib::run_askpass(token));
    }
    if std::env::args().nth(1).as_deref() == Some("--mcp") {
        kelyfos_lib::run_mcp_stdio();
        return;
    }
    kelyfos_lib::run()
}
