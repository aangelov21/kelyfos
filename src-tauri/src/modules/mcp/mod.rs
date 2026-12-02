//! Agents talking to each other: an MCP server for Claude Code.
//!
//! Three parts:
//! - `kelyfos --mcp` (stdio.rs) is the server Claude Code starts, one per
//!   session. It speaks MCP over stdin/stdout and forwards each tool call here.
//! - The endpoint below (a named pipe, or a unix socket) is where the running
//!   app answers those calls: one JSON line in, one JSON line out.
//! - `mcp_connect` / `mcp_disconnect` register and remove that server in
//!   Claude Code's user config (~/.claude.json) with its own CLI
//!   (`claude mcp add`), only when the user presses the button.
//!
//! The calling agent is known by KELYFOS_TERMINAL_ID, which Claude Code fills
//! in from the session's environment (`${KELYFOS_TERMINAL_ID}` in the server's
//! env), and which must name a terminal that is open right now. An agent can
//! only see and message its teammates (agents in a team with it), messages
//! are capped per minute, and each one reaches the other agent through the
//! same queue as the Agents list: typed only when that agent is idle, and
//! marked as coming from another agent. A message is untrusted input, as any
//! text another program wrote.

pub mod stdio;

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::modules::agent::AgentManager;
use crate::modules::pty::PtyManager;
use crate::modules::storage::Db;

/// The name the server is registered under in Claude Code.
pub const SERVER_NAME: &str = "kelyfos-agents";
/// Longest message an agent may send, in characters.
const MAX_TEXT: usize = 8_000;
/// Messages an agent may send per minute.
const RATE_PER_MINUTE: usize = 20;
/// Largest request line read from a client.
const MAX_REQUEST: usize = 64 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub terminal_id: String,
    pub tool: String,
    #[serde(default)]
    pub args: Value,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Response {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Response {
    fn ok(result: Value) -> Self {
        Response { ok: true, result: Some(result), error: None }
    }
    fn err(text: impl Into<String>) -> Self {
        Response { ok: false, result: None, error: Some(text.into()) }
    }
}

// ---------- endpoint ----------

#[cfg(windows)]
pub fn endpoint() -> String {
    let user: String = std::env::var("USERNAME")
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if user.is_empty() {
        r"\\.\pipe\kelyfos-mcp".into()
    } else {
        format!(r"\\.\pipe\kelyfos-mcp-{user}")
    }
}

#[cfg(unix)]
pub fn endpoint() -> String {
    dirs::data_dir()
        .map(|d| d.join("kelyfos").join("mcp.sock"))
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

#[cfg(not(any(unix, windows)))]
pub fn endpoint() -> String {
    String::new()
}

/// One connection: read a request line, answer it, close.
async fn serve<S>(app: AppHandle, stream: S)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let (read, mut write) = tokio::io::split(stream);
    let mut reader = BufReader::new(read.take(MAX_REQUEST as u64));
    let mut line = String::new();
    let got = tokio::time::timeout(std::time::Duration::from_secs(5), reader.read_line(&mut line)).await;
    let response = match got {
        Ok(Ok(n)) if n > 0 => match serde_json::from_str::<Request>(line.trim()) {
            Ok(req) => handle(&app, req),
            Err(_) => Response::err("Not a Kelyfos request."),
        },
        _ => return,
    };
    let mut out = serde_json::to_string(&response).unwrap_or_default();
    out.push('\n');
    let _ = write.write_all(out.as_bytes()).await;
    let _ = write.flush().await;
}

#[cfg(windows)]
pub fn start(app: AppHandle) {
    use tokio::net::windows::named_pipe::ServerOptions;
    let name = endpoint();
    tauri::async_runtime::spawn(async move {
        // First instance only, as for the hooks: a second Kelyfos must not
        // quietly take half of the calls.
        let mut server = match ServerOptions::new().first_pipe_instance(true).create(&name) {
            Ok(s) => s,
            Err(_) => return,
        };
        loop {
            let connected = server.connect().await;
            let stream = match ServerOptions::new().create(&name) {
                Ok(next) => std::mem::replace(&mut server, next),
                Err(_) => break,
            };
            if connected.is_ok() {
                tauri::async_runtime::spawn(serve(app.clone(), stream));
            }
        }
    });
}

#[cfg(unix)]
pub fn start(app: AppHandle) {
    let path = endpoint();
    tauri::async_runtime::spawn(async move {
        let _ = std::fs::remove_file(&path);
        let Ok(listener) = tokio::net::UnixListener::bind(&path) else { return };
        // Only this user may connect.
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        while let Ok((stream, _)) = listener.accept().await {
            tauri::async_runtime::spawn(serve(app.clone(), stream));
        }
    });
}

#[cfg(not(any(unix, windows)))]
pub fn start(_app: AppHandle) {}

// ---------- the calls ----------

/// Agents that share a team with `terminal_id`, each with the role it was
/// given (the first one, if it is in several teams with the caller).
pub fn teammates(teams: &[crate::modules::models::Team], terminal_id: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for team in teams.iter().filter(|t| t.members.iter().any(|m| m.terminal_id == terminal_id)) {
        for m in &team.members {
            if m.terminal_id != terminal_id && !out.iter().any(|(id, _)| id == &m.terminal_id) {
                out.push((m.terminal_id.clone(), m.role.clone()));
            }
        }
    }
    out
}

static SENT: Mutex<Option<HashMap<String, Vec<Instant>>>> = Mutex::new(None);

fn under_rate(terminal_id: &str) -> bool {
    let mut guard = SENT.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    let now = Instant::now();
    let list = map.entry(terminal_id.to_string()).or_default();
    list.retain(|t| now.duration_since(*t).as_secs() < 60);
    if list.len() >= RATE_PER_MINUTE {
        return false;
    }
    list.push(now);
    true
}

fn handle(app: &AppHandle, req: Request) -> Response {
    let live = app.state::<PtyManager>().0.lock().unwrap().contains_key(&req.terminal_id);
    if !live {
        return Response::err("This Claude session is not running in an open Kelyfos terminal.");
    }
    let db = app.state::<Db>();
    let teams = crate::modules::storage::teams_list(db.clone()).unwrap_or_default();
    let mates = teammates(&teams, &req.terminal_id);
    if mates.is_empty() {
        return Response::err(
            "You are not in a Kelyfos team with any other agent. The user adds agents to a team in Kelyfos (Teams, in the sidebar).",
        );
    }
    match req.tool.as_str() {
        "list_agents" => {
            // One lock at a time, each copied out and released before the
            // next: holding the agent, PTY and database locks together would
            // set an order the rest of the app never agreed to.
            let open: Vec<bool> = {
                let sessions = app.state::<PtyManager>();
                let sessions = sessions.0.lock().unwrap();
                mates.iter().map(|(id, _)| sessions.contains_key(id)).collect()
            };
            let phases: Vec<Value> = {
                let states = app.state::<AgentManager>();
                let states = states.0.lock().unwrap();
                mates
                    .iter()
                    .map(|(id, _)| {
                        states.get(id).map_or(Value::Null, |s| serde_json::to_value(s.phase).unwrap_or(Value::Null))
                    })
                    .collect()
            };
            let names: Vec<(String, String)> = {
                let conn = db.0.lock().unwrap();
                mates
                    .iter()
                    .map(|(id, _)| {
                        conn.query_row(
                            "SELECT t.title, w.name FROM terminals t JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?1",
                            params![id],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .unwrap_or_default()
                    })
                    .collect()
            };
            let agents: Vec<Value> = mates
                .iter()
                .enumerate()
                .map(|(i, (id, role))| {
                    json!({
                        "id": id,
                        "role": role,
                        "title": names[i].0,
                        "space": names[i].1,
                        "open": open[i],
                        "phase": phases[i],
                    })
                })
                .collect();
            Response::ok(json!({ "agents": agents }))
        }
        "send_message" => {
            let to = req.args.get("to").and_then(Value::as_str).unwrap_or_default();
            let text = req.args.get("text").and_then(Value::as_str).unwrap_or_default().trim();
            if !mates.iter().any(|(id, _)| id == to) {
                return Response::err("That agent is not one of your teammates. Use list_agents for their ids.");
            }
            if text.is_empty() {
                return Response::err("The message is empty.");
            }
            if text.chars().count() > MAX_TEXT {
                return Response::err(format!("Messages are limited to {MAX_TEXT} characters."));
            }
            if !under_rate(&req.terminal_id) {
                return Response::err("Too many messages this minute. Wait before sending more.");
            }
            let _ = app.emit(
                "agent:mcp-message",
                json!({ "from": req.terminal_id, "to": to, "text": text }),
            );
            Response::ok(json!({
                "status": "queued",
                "note": "It is typed into that agent's prompt as soon as it is idle."
            }))
        }
        other => Response::err(format!("Unknown tool \"{other}\".")),
    }
}

// ---------- connecting Claude Code ----------

fn claude(args: &[&str]) -> Result<std::process::Output, String> {
    crate::modules::process::command("claude")
        .args(args)
        .output()
        .map_err(|_| "Claude Code's `claude` command was not found.".to_string())
}

/// Whether Claude Code has the server registered.
#[tauri::command(async)]
pub fn mcp_status() -> bool {
    claude(&["mcp", "get", SERVER_NAME]).map(|o| o.status.success()).unwrap_or(false)
}

/// Register `kelyfos --mcp` in Claude Code's user config, through its own
/// CLI. `${KELYFOS_TERMINAL_ID}` is stored as written and filled in by Claude
/// Code from each session's environment, which is how a call says which
/// terminal it comes from. Takes effect in sessions started afterwards.
#[tauri::command(async)]
pub fn mcp_connect() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy();
    let out = claude(&[
        "mcp", "add", "--scope", "user",
        "--env", "KELYFOS_TERMINAL_ID=${KELYFOS_TERMINAL_ID}",
        "--transport", "stdio",
        SERVER_NAME, "--", &exe, "--mcp",
    ])?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("claude mcp add failed: {}", String::from_utf8_lossy(&out.stderr).trim()))
    }
}

#[tauri::command(async)]
pub fn mcp_disconnect() -> Result<(), String> {
    let out = claude(&["mcp", "remove", SERVER_NAME, "--scope", "user"])?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("claude mcp remove failed: {}", String::from_utf8_lossy(&out.stderr).trim()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::models::{Team, TeamMember};

    fn team(members: &[(&str, &str)]) -> Team {
        Team {
            id: "t".into(),
            name: "t".into(),
            members: members.iter().map(|(id, role)| TeamMember { terminal_id: (*id).into(), role: (*role).into() }).collect(),
            rules: vec![],
            max_rounds: 6,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn only_teammates_are_visible() {
        let teams = vec![team(&[("a", "Porter A"), ("b", "Porter B")]), team(&[("c", "Other"), ("d", "Else")])];
        assert_eq!(teammates(&teams, "a"), vec![("b".to_string(), "Porter B".to_string())]);
        assert!(teammates(&teams, "z").is_empty());
    }

    #[test]
    fn sending_is_rate_limited() {
        let id = format!("rate-test-{}", std::process::id());
        for _ in 0..RATE_PER_MINUTE {
            assert!(under_rate(&id));
        }
        assert!(!under_rate(&id));
    }
}
