//! Local PTY session management built on portable-pty.
//! Each open terminal owns one process on a real PTY, driven by a reader thread
//! plus a command task. The frontend talks to it through Tauri commands; output
//! and status flow back to it:
//!   output                   raw bytes, over the `Channel` handed to `pty_open`
//!   pty:status:{terminalId}  { status, message, ended?, exitCode? }, an event
//!
//! Output is a channel rather than an event because an event is a JSON string:
//! every read used to be base64-encoded (a third larger), serialised, parsed and
//! decoded again. A channel delivers the bytes as an ArrayBuffer, in order, and
//! its pace is set by the frontend — see `Flow`.
//!
//! This is the primary session backend. A plain terminal runs the user's shell.
//! A saved connection runs OpenSSH's `ssh` client as the PTY's process, with the
//! connection as its arguments: there is no in-process SSH, and authentication
//! is still entirely OpenSSH's. It used to be a shell with an `ssh …` line typed
//! into it, which showed the local shell's banner and prompt before every
//! session, left a local shell behind when the connection ended, and made the
//! connection's fields a command line to be quoted for whichever shell it was.
//! As argv nothing is re-parsed, and the end of the process is the end of the
//! session, which the frontend offers to reconnect.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;
use tokio::time::MissedTickBehavior;

use crate::modules::models::{
    AuthMethod, Connection, ForwardKind, PortForward, SessionCmd, StartupTask,
};
use crate::modules::process;
use crate::modules::shell_integration::{
    self,
    marks::{self, Mark, MarkScanner},
};
use crate::modules::storage::{self, Db};
use crate::modules::variables;

/// Distinguishes successive sessions for the same terminal. A reconnect spawns
/// a new session while the old one is still tearing down asynchronously, so
/// teardown must not evict whatever is in the map — only its own entry.
static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(1);

/// Fallback busy poller interval, both platforms. Fast enough that the dot
/// tracks a command the user is watching; slow enough that the Windows tick,
/// which reads the whole process table rather than one ioctl, stays in the
/// noise — the numbers are in `docs/windows-process-detection.md` §6.
const POLL_MS: u64 = 350;

/// Bytes asked of the PTY per read. A read returns whatever is ready, so a
/// quiet terminal still gets each keystroke's echo on its own; only a flood
/// fills it, and then arrives in eight times fewer messages than at the old
/// 8 KiB for the webview to dispatch.
const READ_CHUNK: usize = 64 * 1024;

/// How often a session checks whether its process has exited on its own. Each
/// check is one non-blocking wait; a quarter second is quicker than anyone
/// looks back at a tab after typing `exit`.
const EXIT_POLL: Duration = Duration::from_millis(250);

/// Read-side flow control for one session, driven by the frontend.
///
/// xterm parses what it is handed asynchronously and buffers the rest without
/// limit. So a `cat` of a large log used to be read off the PTY as fast as the
/// program could write it and queued in the webview, until the UI stalled and
/// memory climbed, and Ctrl+C took effect only after everything already queued
/// had been drawn. The frontend now counts the bytes xterm has not parsed yet
/// and calls `pty_pause` above a high-water mark, `pty_resume` below a low one.
/// While paused the reader stops reading: the PTY's own buffer fills and the
/// program blocks on its next write, which is what a real terminal does to a
/// program that outruns it.
#[derive(Default)]
pub struct Flow {
    paused: Mutex<bool>,
    resumed: Condvar,
}

/// A pause that outlives this is taken for a lost `pty_resume` (a webview that
/// reloaded mid-burst, an IPC call that failed) and read through. At worst that
/// costs one unpaced burst; a terminal frozen until it is restarted would be
/// worse. Far above the time xterm needs to parse a high-water mark's worth.
const MAX_PAUSE: Duration = Duration::from_secs(10);

impl Flow {
    fn set_paused(&self, paused: bool) {
        *self.paused.lock().unwrap() = paused;
        if !paused {
            self.resumed.notify_all();
        }
    }

    /// Block the reader while paused, for at most `MAX_PAUSE`.
    fn wait_until_resumed(&self) {
        self.wait_at_most(MAX_PAUSE);
    }

    fn wait_at_most(&self, max: Duration) {
        let deadline = Instant::now() + max;
        let mut paused = self.paused.lock().unwrap();
        while *paused {
            let now = Instant::now();
            if now >= deadline {
                // Cleared, not just skipped: left set, the next read would
                // wait another full `MAX_PAUSE`, and the terminal would crawl.
                *paused = false;
                break;
            }
            paused = self.resumed.wait_timeout(paused, deadline - now).unwrap().0;
        }
    }
}

pub struct SessionHandle {
    pub tx: mpsc::UnboundedSender<SessionCmd>,
    /// Milliseconds (since session start) of the last received output byte.
    /// Used by the startup engine's wait_for_prompt.
    pub last_output_ms: Arc<AtomicU64>,
    /// Resizing goes straight to the PTY master rather than through the
    /// command channel, so it still works while the writer is busy.
    resize: Arc<dyn Fn(u32, u32) + Send + Sync>,
    /// Kept so the foreground process group can be inspected (busy indicator,
    /// and the working directory a new terminal inherits). Unread on Windows,
    /// where a ConPTY has no foreground group and both answers come from the
    /// process tree instead — see `modules::process`.
    #[cfg_attr(windows, allow(dead_code))]
    master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>,
    /// The shell's own pid, so agent detection can walk its descendants.
    pub shell_pid: Option<u32>,
    /// The session is `ssh` itself, not a local shell. Nothing local can run
    /// under it, so the Claude presence scan has nothing to look for there.
    pub is_ssh: bool,
    /// Whether the fallback busy poller should watch this session. Read by the
    /// Windows poller, which is app-global and so has to be told; the unix
    /// poller is per-session and captures the answer when it is spawned.
    #[cfg_attr(not(windows), allow(dead_code))]
    poll_busy: bool,
    instance: u64,
    /// Paused and resumed by `pty_pause` / `pty_resume`.
    flow: Arc<Flow>,
}

#[derive(Default)]
pub struct PtyManager(pub Mutex<HashMap<String, SessionHandle>>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusPayload {
    status: String,
    message: Option<String>,
    /// The session's process is gone. Separate from `status` because "error"
    /// also means a command failed in a session that is still alive, and only
    /// an ended one is offered a reconnect.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    ended: bool,
    /// How the process exited, when it exited on its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<u32>,
}

fn emit_status(app: &AppHandle, terminal_id: &str, status: &str, message: Option<String>) {
    app.emit(
        &format!("pty:status:{}", terminal_id),
        StatusPayload { status: status.into(), message, ended: false, exit_code: None },
    )
    .ok();
}

/// ssh's own failures (cannot resolve, refused, timed out, dropped, host key
/// rejected) all exit 255; any other code is the remote shell's last status,
/// passed through when the user typed `exit`.
const SSH_FAILURE: u32 = 255;

/// The session's process exited. A connection that ssh itself gave up on is an
/// error, so an unwatched tab shows that the server went away; anything else is
/// an ordinary end.
fn emit_ended(app: &AppHandle, terminal_id: &str, is_ssh: bool, exit_code: Option<u32>) {
    let failed = is_ssh && exit_code == Some(SSH_FAILURE);
    app.emit(
        &format!("pty:status:{}", terminal_id),
        StatusPayload {
            status: if failed { "error" } else { "disconnected" }.into(),
            message: failed.then(|| "ssh exited with code 255".to_string()),
            ended: true,
            exit_code,
        },
    )
    .ok();
}

/// The user's login shell, or a sane platform default.
pub fn default_shell() -> String {
    if cfg!(windows) {
        return std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into());
    }
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
}

/// What a terminal with no shell set will run, for the settings label. The user
/// should see the actual default (cmd.exe on most Windows machines) rather than
/// a description of how it is chosen, which named `$SHELL` on Windows too.
#[tauri::command]
pub fn shell_default() -> String {
    default_shell()
}

/// Shells available on this machine, for the settings dropdown. The login shell
/// is always first so the UI can present it as the default.
#[tauri::command]
pub fn shells_list() -> Vec<String> {
    if cfg!(windows) {
        return vec![
            "powershell.exe".into(),
            "pwsh.exe".into(),
            "cmd.exe".into(),
        ];
    }

    let login = default_shell();
    let mut shells = vec![login.clone()];

    // /etc/shells is the canonical list of valid login shells on unix.
    if let Ok(contents) = std::fs::read_to_string("/etc/shells") {
        for line in contents.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            // Only offer shells that actually exist, and never list one twice.
            if !shells.contains(&line.to_string()) && std::path::Path::new(line).exists() {
                shells.push(line.to_string());
            }
        }
    }
    shells
}

/// The client every connection runs, found on PATH (with PATHEXT on Windows,
/// so the built-in `C:\Windows\System32\OpenSSH\ssh.exe` qualifies). It is the
/// same lookup the shell used to do when the line was typed into it.
const SSH_PROGRAM: &str = "ssh";

/// A host terminal whose shell field says "sftp" runs OpenSSH's sftp instead
/// of ssh: same sign-in, keys and jump hosts, a file prompt instead of a shell.
/// The field is otherwise unused for a host, since ssh runs with no local
/// shell around it, so marking it there needs no schema change.
pub const SFTP_PROGRAM: &str = "sftp";

/// The arguments `ssh` is started with for a saved connection. Authenticating
/// is deliberately left to OpenSSH: it reads ~/.ssh/config, talks to
/// ssh-agent and verifies known_hosts, all of which this app would otherwise
/// have to reimplement worse.
///
/// Each value is one argv entry and no shell ever parses them, so a key path
/// with spaces or a `DOMAIN\user` needs no quoting on any platform.
/// `check_ssh_target` still runs before this: it is what keeps a username like
/// `-oProxyCommand=…` from being read as an option, which argv alone would not.
///
/// `jumps` are the hosts to go through, outermost first (`storage::jump_chain`),
/// passed as one `-J`. Each hop signs in the way ssh would on its own: agent,
/// ~/.ssh/config, default keys. A hop's own key file setting is not applied:
/// `-J` has no per-hop `-i`, and the alternative, a ProxyCommand, is a shell
/// command line, which is what moving to argv got rid of.
fn ssh_args(conn: &Connection, jumps: &[Connection]) -> Vec<String> {
    let mut args = Vec::new();
    if !jumps.is_empty() {
        args.push("-J".into());
        args.push(jumps.iter().map(jump_spec).collect::<Vec<_>>().join(","));
    }
    for f in &conn.forwards {
        let (flag, spec) = forward_spec(f);
        args.push(flag.into());
        args.push(spec);
    }
    if conn.port != 22 {
        args.push("-p".into());
        args.push(conn.port.to_string());
    }
    if conn.auth_method == AuthMethod::Key {
        if let Some(key_path) = conn.key_path.as_deref().filter(|p| !p.is_empty()) {
            args.push("-i".into());
            args.push(key_path.to_string());
        }
    }
    args.push(format!("{}@{}", conn.username, conn.host));
    args
}

/// sftp takes ssh's -J and -i, spells the port -P, and has no forwarding.
fn sftp_args(conn: &Connection, jumps: &[Connection]) -> Vec<String> {
    let mut args = Vec::new();
    if !jumps.is_empty() {
        args.push("-J".into());
        args.push(jumps.iter().map(jump_spec).collect::<Vec<_>>().join(","));
    }
    if conn.port != 22 {
        args.push("-P".into());
        args.push(conn.port.to_string());
    }
    if conn.auth_method == AuthMethod::Key {
        if let Some(key_path) = conn.key_path.as_deref().filter(|p| !p.is_empty()) {
            args.push("-i".into());
            args.push(key_path.to_string());
        }
    }
    args.push(format!("{}@{}", conn.username, conn.host));
    args
}

/// `ssh … -s user@host sftp`: the SFTP subsystem for the Files panel
/// (modules/remote_files), which speaks the file protocol itself over ssh's
/// stdin and stdout. Signs in exactly as ssh_args does. Left out: the host's
/// port forwards (its terminal holds those, and a second listener on the same
/// port would only fail), including any from ~/.ssh/config, and a terminal,
/// X11 and agent forwarding, none of which a file session needs.
pub(crate) fn sftp_subsystem_args(conn: &Connection, jumps: &[Connection]) -> Vec<String> {
    let bare = Connection { forwards: Vec::new(), ..conn.clone() };
    let mut base = ssh_args(&bare, jumps);
    let target = base.pop().unwrap_or_default();
    let mut args: Vec<String> = ["-T", "-x", "-a", "-o", "ClearAllForwardings=yes"].map(String::from).to_vec();
    args.extend(base);
    args.push("-s".into());
    args.push(target);
    args.push("sftp".into());
    args
}

/// One forwarding rule as ssh takes it. No bind address, so ssh binds the
/// listening side to loopback; an IPv6 target is bracketed, since the spec is
/// colon-separated.
fn forward_spec(f: &PortForward) -> (&'static str, String) {
    let host = if f.target_host.contains(':') {
        format!("[{}]", f.target_host)
    } else {
        f.target_host.clone()
    };
    match f.kind {
        ForwardKind::Local => ("-L", format!("{}:{host}:{}", f.listen_port, f.target_port)),
        ForwardKind::Remote => ("-R", format!("{}:{host}:{}", f.listen_port, f.target_port)),
        ForwardKind::Dynamic => ("-D", f.listen_port.to_string()),
    }
}

/// One hop of `-J`: `user@host[:port]`. An IPv6 address is bracketed, since
/// ProxyJump reads the last colon as the start of a port.
fn jump_spec(hop: &Connection) -> String {
    let host = if hop.host.contains(':') {
        format!("[{}]", hop.host)
    } else {
        hop.host.clone()
    };
    if hop.port == 22 {
        format!("{}@{}", hop.username, host)
    } else {
        format!("{}@{}:{}", hop.username, host, hop.port)
    }
}

#[tauri::command]
pub async fn pty_open(
    app: AppHandle,
    terminal_id: String,
    // When set, the session is `ssh` to this connection instead of a shell.
    connection_id: Option<String>,
    workspace_id: Option<String>,
    // Per-terminal shell override; falls back to the user's login shell.
    // Ignored for a connection, which has no local shell.
    shell: Option<String>,
    // Directory to start the shell in; falls back to the user's home.
    cwd: Option<String>,
    cols: u32,
    rows: u32,
    // Where this session's output goes. One per `pty_open`, so a reconnect
    // never interleaves the old session's last bytes into the new stream.
    on_data: Channel<InvokeResponseBody>,
    // A command to type once this session is ready, for this open only: a
    // snippet run on a target host. Not stored with the terminal, so a
    // reconnect or the next launch does not run it again.
    run_once: Option<String>,
) -> Result<(), String> {
    let (conn, jumps, startup_tasks, vars, integration_enabled) = {
        let db = app.state::<Db>();
        let conn = match connection_id.as_deref() {
            Some(id) => Some(storage::get_connection(&db, id)?),
            None => None,
        };
        // The host's commands first (they set the session up), then the
        // terminal's own (what this tab is for).
        let mut startup_tasks: Vec<StartupTask> =
            conn.as_ref().map(|c| c.startup_tasks.clone()).unwrap_or_default();
        startup_tasks.extend(
            storage::get_terminal(&db, &terminal_id)
                .map(|t| t.startup_tasks)
                .unwrap_or_default(),
        );
        let vars = variables::resolve(&db, workspace_id.as_deref(), Some(&terminal_id));
        // Opt-out, not opt-in: the integration writes nothing the user owns, so
        // the only reason to refuse it is a shell setup it upsets.
        let integration_enabled = storage::get_setting(&db, "terminal")
            .and_then(|v| v.get("shellIntegration").and_then(|b| b.as_bool()))
            .unwrap_or(true);
        // Resolved here, while the database is at hand: the chain is read
        // fresh on every open, so editing a jump host applies to the next
        // connection through it.
        let jumps = match &conn {
            Some(c) => storage::jump_chain(&db, c)?,
            None => Vec::new(),
        };
        (conn, jumps, startup_tasks, vars, integration_enabled)
    };

    // `connections_save` checks every connection it stores, but rows saved
    // before that check existed, or edited in the database by hand, never went
    // through it. Refuse here too, before ssh is started with them.
    if let Some(c) = &conn {
        c.check_ssh_target()
            .and_then(|_| c.check_forwards())
            .map_err(|e| {
                format!("Connection \"{}\" was not opened. {e} Edit the connection to fix it.", c.name)
            })?;
    }
    // A jump host goes on the same command line, so it passes the same check.
    for hop in &jumps {
        hop.check_ssh_target().map_err(|e| {
            format!("Jump host \"{}\" was not used. {e} Edit that host to fix it.", hop.name)
        })?;
    }

    // Replace any existing session for this terminal (reconnect).
    close_session(&app, &terminal_id);
    emit_status(&app, &terminal_id, "connecting", None);

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(1) as u16,
            cols: cols.max(1) as u16,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Could not allocate a PTY: {}", e))?;

    let (mut cmd, program, integrated) = match &conn {
        // No shell integration: there is no local shell for it to hook, and
        // what it would report (one command, the whole session) the end of the
        // process now says directly.
        Some(c) => {
            let sftp = shell.as_deref() == Some(SFTP_PROGRAM);
            let program = if sftp { SFTP_PROGRAM } else { SSH_PROGRAM };
            let mut cmd = CommandBuilder::new(program);
            cmd.args(if sftp { sftp_args(c, &jumps) } else { ssh_args(c, &jumps) });
            (cmd, program.to_string(), false)
        }
        None => {
            let shell_path = shell.filter(|s| !s.is_empty()).unwrap_or_else(default_shell);
            let mut cmd = CommandBuilder::new(&shell_path);
            // Shell integration also owns the login-shell flag, since bash cannot
            // take both -l and --init-file. `integrated` false means the shell is
            // unsupported or the user turned it off, and the foreground-process
            // poll fills in.
            let integrated = shell_integration::apply(&mut cmd, &shell_path, integration_enabled);
            (cmd, shell_path, integrated)
        }
    };
    // Start where the caller asked (a new terminal inherits the previous one's
    // directory), falling back to home if that path is gone.
    let start_dir = cwd
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(dirs::home_dir);
    if let Some(dir) = start_dir {
        cmd.cwd(dir);
    }
    cmd.env("TERM", "xterm-256color");
    // Identity for anything running inside this terminal that wants to report
    // back — Claude Code's hooks above all. Hook commands are grandchildren of
    // this shell, so they inherit these and can name the exact tab they belong
    // to; guessing from the working directory would be ambiguous the moment two
    // tabs sit in the same repository.
    cmd.env("KELYFOS_TERMINAL_ID", &terminal_id);
    if let Some(ws) = workspace_id.as_deref() {
        cmd.env("KELYFOS_WORKSPACE_ID", ws);
    }
    if let Some(sock) = crate::modules::agent::socket_path() {
        cmd.env("KELYFOS_HOOK_SOCKET", sock);
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| {
        if conn.is_some() {
            format!(
                "Could not start ssh: {e}. Kelyfos connects with the OpenSSH client; \
                 on Windows it is \"OpenSSH Client\" under Settings > System > \
                 Optional features."
            )
        } else {
            format!("Could not start shell {program}: {e}")
        }
    })?;
    // The process's own pid: while the terminal's foreground process group
    // equals it, the shell sits at its prompt; anything else means a command is
    // running. For a connection it is ssh's, which agent detection walks too.
    let shell_pid = child.process_id();
    // The slave fd must be dropped or the reader never sees EOF on exit.
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Could not read from the PTY: {}", e))?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Could not write to the PTY: {}", e))?;

    let (tx, mut rx) = mpsc::unbounded_channel::<SessionCmd>();
    let last_output_ms = Arc::new(AtomicU64::new(0));
    // The end of what the session last printed, so the startup engine can tell
    // a prompt waiting for a command from one waiting for a password.
    let output_tail: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let started = std::time::Instant::now();

    let master = Arc::new(Mutex::new(pair.master));
    let resize_master = master.clone();
    let resize = Arc::new(move |c: u32, r: u32| {
        if let Ok(m) = resize_master.lock() {
            m.resize(PtySize {
                rows: r.max(1) as u16,
                cols: c.max(1) as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .ok();
        }
    });

    // Fallback busy indicator, for shells with no integration (fish, every
    // Windows shell, or a user who turned it off). Skipped for a connection:
    // the process is `ssh` for the whole session, so it would report busy
    // forever while telling us nothing about the remote side.
    let poll_busy = connection_id.is_none() && !integrated;

    let instance = NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed);
    let flow = Arc::new(Flow::default());
    {
        let manager = app.state::<PtyManager>();
        manager.0.lock().unwrap().insert(
            terminal_id.clone(),
            SessionHandle {
                tx: tx.clone(),
                last_output_ms: last_output_ms.clone(),
                resize: resize.clone(),
                master: master.clone(),
                shell_pid,
                is_ssh: connection_id.is_some(),
                poll_busy,
                instance,
                flow: flow.clone(),
            },
        );
    }

    emit_status(&app, &terminal_id, "connected", None);

    // On unix the poll is one ioctl against this session's own PTY, so it stays
    // a per-session task and needs nothing shared. Windows has no foreground
    // group to ask and every tick costs a reading of the whole process table,
    // so N terminals would mean N readings per tick; there the poller is
    // app-global and started once — see `start_busy_poller`.
    #[cfg(unix)]
    if poll_busy {
        if let Some(shell_pid) = shell_pid {
            let app_poll = app.clone();
            let tid_poll = terminal_id.clone();
            let poll_master = master.clone();
            tauri::async_runtime::spawn(async move {
                let mut busy = false;
                let mut last_fg: Option<i32> = None;
                let mut last_fg_interactive = false;
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(POLL_MS)).await;
                    // Stop once this session is no longer the installed one
                    // (closed, or replaced by a reconnect).
                    {
                        let manager = app_poll.state::<PtyManager>();
                        let map = manager.0.lock().unwrap();
                        match map.get(&tid_poll) {
                            Some(s) if s.instance == instance => {}
                            _ => break,
                        }
                    }
                    let fg = poll_master
                        .lock()
                        .ok()
                        .and_then(|m| m.process_group_leader());
                    // A foreground group other than the shell's means something
                    // is running — but a long-lived interactive program is not
                    // work in progress, and reporting claude or vim as "busy"
                    // for as long as they are open makes the indicator useless.
                    // The name lookup only runs when the pid changes, since it
                    // costs a process spawn.
                    let now_busy = match fg {
                        Some(pid) if pid as u32 != shell_pid => {
                            if last_fg != Some(pid) {
                                last_fg = Some(pid);
                                last_fg_interactive = process_name(pid)
                                    .is_some_and(|n| process::is_interactive_program(&n));
                            }
                            !last_fg_interactive
                        }
                        _ => {
                            last_fg = None;
                            last_fg_interactive = false;
                            false
                        }
                    };
                    if now_busy != busy {
                        busy = now_busy;
                        let status = if busy { "busy" } else { "connected" };
                        emit_status(&app_poll, &tid_poll, status, None);
                    }
                }
            });
        }
    }

    // Reader: blocking reads off the PTY, so it gets a dedicated OS thread.
    let app_reader = app.clone();
    let tid_reader = terminal_id.clone();
    let last_output_reader = last_output_ms.clone();
    let tail_reader = output_tail.clone();
    let tx_reader = tx.clone();
    // Marks are read from a connection too. There is no local shell to emit
    // them, so any that arrive come from a remote shell set up for OSC 133, and
    // mean exactly what they mean locally: one command each.
    let scan_marks = integrated || connection_id.is_some();
    let flow_reader = flow.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; READ_CHUNK];
        let mut scanner = MarkScanner::default();
        // A failed command holds the error status until the next command starts
        // or the user looks at the tab; without the latch the prompt mark that
        // follows immediately would clear the dot before it was ever seen.
        let mut failed = false;
        let mut saw_command = false;
        loop {
            flow_reader.wait_until_resumed();
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break, // shell exited or the PTY closed
                Ok(n) => {
                    last_output_reader
                        .store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                    if let Ok(mut tail) = tail_reader.lock() {
                        tail.extend_from_slice(&buf[..n]);
                        let excess = tail.len().saturating_sub(crate::modules::startup::TAIL_BYTES);
                        tail.drain(..excess);
                    }
                    // Fails only once the webview end of the channel is gone (a
                    // reload); the session is torn down from that side.
                    on_data.send(InvokeResponseBody::Raw(buf[..n].to_vec())).ok();

                    if !scan_marks {
                        continue;
                    }
                    for mark in scanner.feed(&buf[..n]) {
                        match mark {
                            Mark::CommandStart => {
                                saw_command = true;
                                failed = false;
                                emit_status(&app_reader, &tid_reader, "busy", None);
                            }
                            Mark::CommandEnd(code) => {
                                // The first prompt reports the status of nothing
                                // at all; acting on it would flash an error at
                                // startup for no reason.
                                if !saw_command {
                                    continue;
                                }
                                match code {
                                    Some(c) if marks::is_failure(c) => {
                                        failed = true;
                                        emit_status(
                                            &app_reader,
                                            &tid_reader,
                                            "error",
                                            Some(format!("Exited with code {}", c)),
                                        );
                                    }
                                    _ => {}
                                }
                            }
                            Mark::Prompt => {
                                if !failed {
                                    emit_status(&app_reader, &tid_reader, "connected", None);
                                }
                            }
                        }
                    }
                }
            }
        }
        // EOF means the user exited the shell. Nothing else would ever wake the
        // writer task, so tell it to run teardown.
        tx_reader.send(SessionCmd::Close).ok();
    });

    // Writer: input and resizes arrive on the command channel. It also owns the
    // child and watches for it to exit on its own. ConPTY gives the reader no
    // EOF when the process exits, only once the master is closed, so on Windows
    // nothing else notices a shell or an ssh that has ended: the tab used to sit
    // on a dead session. Polled here rather than waited on from a thread of its
    // own so that `child` stays in one place, where `kill()` keeps its
    // SIGHUP-then-SIGKILL escalation; a cloned killer only sends the SIGHUP.
    let app_writer = app.clone();
    let tid_writer = terminal_id.clone();
    let flow_writer = flow;
    let is_ssh = conn.is_some();
    tauri::async_runtime::spawn(async move {
        let mut exit_poll = tokio::time::interval(EXIT_POLL);
        exit_poll.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut exited = None;
        loop {
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(SessionCmd::Data(bytes)) => {
                        if writer.write_all(&bytes).is_err() {
                            break;
                        }
                        writer.flush().ok();
                    }
                    Some(SessionCmd::Resize(c, r)) => resize(c, r),
                    Some(SessionCmd::Close) | None => break,
                },
                _ = exit_poll.tick() => {
                    if let Ok(Some(status)) = child.try_wait() {
                        exited = Some(status);
                        break;
                    }
                }
            }
        }
        // Gone on its own (seen by the poll, or first reported as the reader's
        // EOF, which is how unix usually says it), or still running and being
        // closed from our side, whose exit status would mean nothing.
        let exit_code = match exited.or_else(|| child.try_wait().ok().flatten()) {
            Some(status) => Some(status.exit_code()),
            None => {
                child.kill().ok();
                child.wait().ok();
                None
            }
        };
        // A reader parked by a pause is not in `read` and would never see the
        // EOF; release it so the thread can exit.
        flow_writer.set_paused(false);
        // Silent when a reconnect or a close already replaced or removed us:
        // otherwise this stale teardown would end the live session's tab.
        if remove_session(&app_writer, &tid_writer, instance) {
            emit_ended(&app_writer, &tid_writer, is_ssh, exit_code);
        }
    });

    // Saved passwords, typed at OpenSSH's own prompt for each host, once each
    // (modules/host_secrets). Read from the keychain here and never sent to
    // the page. An sftp tab prints the same prompt, so it is answered too.
    if let Some(c) = &conn {
        let secrets = crate::modules::host_secrets::secrets_for(c, &jumps);
        if !secrets.is_empty() {
            crate::modules::host_secrets::autotype(
                secrets,
                tx.clone(),
                started,
                output_tail.clone(),
                last_output_ms.clone(),
            );
        }
    }

    // Startup tasks are bytes into the session, typed the way a user would; on
    // a connection they reach the remote shell.
    let mut queued = startup_tasks;
    if let Some(command) = run_once.filter(|c| !c.trim().is_empty()) {
        // One task per line, not one block: each line then waits for the one
        // before it to be answered, and for any question it asked (a `sudo`
        // password) to be answered by the person. Typed in one go, a snippet
        // of `sudo -v` and then `systemctl restart nginx` on the next line
        // hands that second line to sudo as the password.
        for line in command.split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            queued.push(StartupTask::Command { value: line.to_string() });
        }
    }
    if !queued.is_empty() {
        // Always wait for the prompt first. Typed earlier, a line is echoed by
        // the tty and then echoed again by the shell's line editor once it takes
        // over: the command appears twice. Quiet output alone also ends at a
        // password or host-key question; the engine checks for those before it
        // types anything (see `startup::waiting_on_human`).
        let mut tasks = vec![StartupTask::WaitForPrompt];
        tasks.extend(queued);
        crate::modules::startup::run(tasks, vars, tx, started, last_output_ms, output_tail);
    }

    Ok(())
}

fn close_session(app: &AppHandle, terminal_id: &str) {
    let manager = app.state::<PtyManager>();
    let existing = manager.0.lock().unwrap().remove(terminal_id);
    if let Some(s) = existing {
        s.tx.send(SessionCmd::Close).ok();
    }
}

/// Remove the map entry only if it is still the one this session installed;
/// a reconnect may already have replaced it. Returns whether it was still ours.
fn remove_session(app: &AppHandle, terminal_id: &str, instance: u64) -> bool {
    let manager = app.state::<PtyManager>();
    let mut map = manager.0.lock().unwrap();
    if map.get(terminal_id).is_some_and(|s| s.instance == instance) {
        map.remove(terminal_id);
        return true;
    }
    false
}

#[tauri::command]
pub fn pty_write(app: AppHandle, terminal_id: String, data: String) -> Result<(), String> {
    let manager = app.state::<PtyManager>();
    let map = manager.0.lock().unwrap();
    let session = map.get(&terminal_id).ok_or("no session")?;
    session
        .tx
        .send(SessionCmd::Data(data.into_bytes()))
        .map_err(|_| "session closed".to_string())
}

#[tauri::command]
pub fn pty_resize(app: AppHandle, terminal_id: String, cols: u32, rows: u32) -> Result<(), String> {
    let manager = app.state::<PtyManager>();
    let map = manager.0.lock().unwrap();
    let session = map.get(&terminal_id).ok_or("no session")?;
    (session.resize)(cols, rows);
    Ok(())
}

#[tauri::command]
pub fn pty_close(app: AppHandle, terminal_id: String) {
    close_session(&app, &terminal_id);
}

/// Flow control from the frontend; see `Flow`. A terminal with no session
/// (closed, or not open yet) has nothing to pace, so neither is an error.
#[tauri::command]
pub fn pty_pause(app: AppHandle, terminal_id: String) {
    set_paused(&app, &terminal_id, true);
}

#[tauri::command]
pub fn pty_resume(app: AppHandle, terminal_id: String) {
    set_paused(&app, &terminal_id, false);
}

fn set_paused(app: &AppHandle, terminal_id: &str, paused: bool) {
    // Clone the handle out first: the reader holds the flow's own lock while it
    // waits, and the session map is not something to hold across that.
    let flow = {
        let manager = app.state::<PtyManager>();
        let map = manager.0.lock().unwrap();
        map.get(terminal_id).map(|s| s.flow.clone())
    };
    if let Some(flow) = flow {
        flow.set_paused(paused);
    }
}

/// Start the Windows fallback busy poller. One task for the whole app rather
/// than one per session: every tick needs a reading of the process table, and
/// per-session tasks would each want their own even with the short-TTL cache
/// absorbing most of the cost. It iterates the open sessions the way
/// `agent::poll_once` does — take the list under the `PtyManager` lock, release
/// it, then evaluate.
///
/// This is the *only* busy signal Windows will ever have: `shell_integration`
/// maps every Windows shell to `Unsupported`, so there is no OSC 133 underneath
/// it. Its accuracy is user-facing, not a fallback nobody sees.
#[cfg(windows)]
pub fn start_busy_poller(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut seen: HashMap<String, BusyState> = HashMap::new();
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(POLL_MS)).await;
            busy_tick(&app, &mut seen);
        }
    });
}

/// What the Windows poller remembers about one terminal between ticks.
#[cfg(windows)]
#[derive(Default)]
struct BusyState {
    /// Which session this belongs to; a reconnect resets the rest.
    instance: u64,
    /// The dot currently being shown.
    busy: bool,
    /// A command was seen last tick. The dot waits for two in a row.
    candidate: bool,
    /// `last_output_ms` when this terminal was last looked at.
    output_at: u64,
}

#[cfg(windows)]
fn busy_tick(app: &AppHandle, seen: &mut HashMap<String, BusyState>) {
    // (terminal id, instance, shell pid, ms of the last byte received)
    let sessions: Vec<(String, u64, u32, u64)> = {
        let manager = app.state::<PtyManager>();
        let map = manager.0.lock().unwrap();
        map.iter()
            .filter(|(_, s)| s.poll_busy)
            .filter_map(|(id, s)| {
                s.shell_pid.map(|pid| {
                    (
                        id.clone(),
                        s.instance,
                        pid,
                        s.last_output_ms.load(Ordering::Relaxed),
                    )
                })
            })
            .collect()
    };
    // Forget terminals the user closed.
    seen.retain(|id, _| sessions.iter().any(|(open, _, _, _)| open == id));

    // Reading the process table is by far the most expensive thing this app does
    // on a timer — about 7 ms on a machine with 500 processes, and no documented
    // Windows API is cheaper (see modules::process). At 350 ms that would be
    // ~2% of a core burned forever by an app with a terminal sitting at an idle
    // prompt, which is not a price a status dot is worth.
    //
    // So the table is only read when something could actually have changed:
    //
    //   * the terminal produced output since the last look. A command cannot
    //     start without the shell at least echoing the line that started it, and
    //     it cannot end without a prompt being drawn.
    //   * or a command was already running last tick. `Start-Sleep 5` is silent
    //     for its whole run, so output alone would never see it finish — and
    //     without this the two-tick settle below could never reach its second
    //     tick either.
    //   * or the terminal is new and has never been looked at.
    //
    // An idle terminal therefore costs one atomic load per tick, and the poll
    // wakes up properly the moment the user does anything.
    let worth_reading = sessions.iter().any(|(id, instance, _, output_at)| {
        match seen.get(id) {
            Some(state) if state.instance == *instance => {
                state.candidate || state.output_at != *output_at
            }
            _ => true,
        }
    });
    if !worth_reading {
        return;
    }

    let Some(tree) = process::ProcessTree::snapshot() else {
        return;
    };
    // Enumerating windows is cheap (tens of microseconds) but can only ever take
    // candidates away, so it waits until something looks busy.
    let mut windowed: Option<std::collections::HashSet<u32>> = None;

    for (terminal_id, instance, shell_pid, output_at) in sessions {
        let candidate = process::running_command_pid(&tree, shell_pid, &|_| false).is_some() && {
            let w = windowed.get_or_insert_with(process::windowed_pids);
            process::running_command_pid(&tree, shell_pid, &|pid| w.contains(&pid)).is_some()
        };

        let state = seen.entry(terminal_id.clone()).or_default();
        // A reconnect replaces a session while the old one is still tearing
        // down. The new one starts from a clean slate rather than inheriting a
        // dot that belonged to its predecessor.
        if state.instance != instance {
            *state = BusyState { instance, ..Default::default() };
        }
        state.output_at = output_at;

        // Report busy only once a command has survived two consecutive ticks.
        // That hides the short-lived helpers a shell spawns for its own prompt,
        // and gives a GUI app the moment it needs to put a window on screen
        // before the filter above can recognise it as detached. Clearing is
        // immediate: the stale busy dot is the one that annoys.
        let busy = candidate && state.candidate;
        state.candidate = candidate;
        if busy != state.busy {
            state.busy = busy;
            let status = if busy { "busy" } else { "connected" };
            emit_status(app, &terminal_id, status, None);
        }
    }
}

/// Working directory of a terminal's foreground process, so a new terminal can
/// open where the user currently is. None when it cannot be determined (no
/// session, or an unsupported platform); the caller then falls back to home.
/// For an SSH terminal this is the local `ssh` client's directory — the remote
/// one is not visible from here.
#[tauri::command]
pub async fn pty_cwd(app: AppHandle, terminal_id: String) -> Option<String> {
    // Scoped so the (non-Send) lock guard never crosses an await point.
    let pid = {
        let manager = app.state::<PtyManager>();
        let map = manager.0.lock().unwrap();
        foreground_pid(map.get(&terminal_id)?)?
    };
    // On macOS this spawns lsof, polled every five seconds by the stats bar.
    crate::modules::blocking(move || cwd_of_pid(pid)).await.flatten()
}

/// The process whose directory a new terminal should inherit.
///
/// The terminal knows this exactly on unix: the foreground process group leader
/// is whatever the user is looking at, and the shell itself when they are at the
/// prompt.
#[cfg(unix)]
fn foreground_pid(session: &SessionHandle) -> Option<i32> {
    session.master.lock().ok()?.process_group_leader()
}

/// Windows has no foreground group, so the nearest honest answer is the deepest
/// command running under the shell — and the shell itself when nothing is, which
/// is the common case here: the user presses "new terminal" at a prompt, not in
/// the middle of a build.
#[cfg(windows)]
fn foreground_pid(session: &SessionHandle) -> Option<i32> {
    let shell_pid = session.shell_pid?;
    let running = process::ProcessTree::snapshot().and_then(|tree| {
        let windowed = process::windowed_pids();
        process::running_command_pid(&tree, shell_pid, &|pid| windowed.contains(&pid))
    });
    Some(running.unwrap_or(shell_pid) as i32)
}

/// Executable name of a process, normalised, or None where it cannot be read.
/// Only the unix poller asks: Windows classifies from the process tree, which
/// carries names already.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn process_name(pid: i32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "comm=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let raw = String::from_utf8_lossy(&out.stdout);
    let name = raw.trim();
    if name.is_empty() {
        return None;
    }
    // The same normaliser the process tree uses, so the one interactive-program
    // list cannot mean two different things depending on who asked.
    Some(process::normalize_name(name))
}

#[cfg(target_os = "linux")]
fn cwd_of_pid(pid: i32) -> Option<String> {
    std::fs::read_link(format!("/proc/{}/cwd", pid))
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

/// macOS has no /proc; `lsof` is the standard way to read a process's cwd.
/// `-Fn` prints one field per line, the path prefixed with `n`.
#[cfg(target_os = "macos")]
fn cwd_of_pid(pid: i32) -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-d", "cwd", "-Fn", "-p", &pid.to_string()])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('n'))
        .map(str::to_string)
}

#[cfg(windows)]
fn cwd_of_pid(pid: i32) -> Option<String> {
    process::cwd_of_pid(pid as u32)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn cwd_of_pid(_pid: i32) -> Option<String> {
    None
}

/// Nothing to inherit on a platform with no way to read a process's directory.
#[cfg(not(any(unix, windows)))]
fn foreground_pid(_session: &SessionHandle) -> Option<i32> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flow_does_not_block_when_not_paused() {
        let flow = Flow::default();
        let start = Instant::now();
        flow.wait_at_most(Duration::from_secs(5));
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn flow_resume_releases_a_waiting_reader() {
        let flow = Arc::new(Flow::default());
        flow.set_paused(true);
        let resumer = flow.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            resumer.set_paused(false);
        });
        let start = Instant::now();
        flow.wait_at_most(Duration::from_secs(5));
        let waited = start.elapsed();
        handle.join().unwrap();
        assert!(waited >= Duration::from_millis(40), "returned early: {waited:?}");
        assert!(waited < Duration::from_secs(2), "missed the resume: {waited:?}");
    }

    /// A lost resume must not freeze the terminal: the wait ends on its own and
    /// clears the flag, so the next read does not wait all over again.
    #[test]
    fn flow_reads_through_a_pause_nobody_resumes() {
        let flow = Flow::default();
        flow.set_paused(true);
        flow.wait_at_most(Duration::from_millis(30));
        let start = Instant::now();
        flow.wait_at_most(Duration::from_secs(5));
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    fn conn(auth: AuthMethod, port: u16, key_path: Option<&str>) -> Connection {
        Connection {
            id: "c1".into(),
            name: "test".into(),
            host: "example.com".into(),
            port,
            username: "root".into(),
            description: String::new(),
            icon: String::new(),
            color: String::new(),
            tags: vec![],
            folder: String::new(),
            auth_method: auth,
            key_path: key_path.map(String::from),
            jump_host_id: None,
            forwards: vec![],
            startup_tasks: vec![],
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    fn args(c: &Connection) -> Vec<String> {
        ssh_args(c, &[])
    }

    #[test]
    fn omits_default_port() {
        let c = conn(AuthMethod::Password, 22, None);
        assert_eq!(args(&c), ["root@example.com"]);
    }

    #[test]
    fn includes_non_default_port() {
        let c = conn(AuthMethod::Password, 2222, None);
        assert_eq!(args(&c), ["-p", "2222", "root@example.com"]);
    }

    #[test]
    fn includes_identity_file_for_key_auth() {
        let c = conn(AuthMethod::Key, 22, Some("/home/u/.ssh/id_ed25519"));
        assert_eq!(args(&c), ["-i", "/home/u/.ssh/id_ed25519", "root@example.com"]);
    }

    /// sftp: the port as -P, the key and jump hosts as for ssh, no forwards.
    #[test]
    fn sftp_spells_the_port_its_own_way_and_drops_forwards() {
        let mut c = conn(AuthMethod::Key, 2222, Some("/k/id"));
        c.forwards = vec![PortForward {
            kind: ForwardKind::Dynamic,
            listen_port: 1080,
            target_host: String::new(),
            target_port: 0,
        }];
        assert_eq!(super::sftp_args(&c, &[]), ["-P", "2222", "-i", "/k/id", "root@example.com"]);
        assert!(args(&c).contains(&"-D".to_string()), "ssh keeps its forwards");
    }

    /// The Files panel: the sftp subsystem, same sign-in, nothing forwarded.
    #[test]
    fn the_files_session_asks_for_the_subsystem_and_forwards_nothing() {
        let mut c = conn(AuthMethod::Key, 2222, Some("/k/id"));
        c.forwards = vec![PortForward {
            kind: ForwardKind::Local,
            listen_port: 8080,
            target_host: "localhost".into(),
            target_port: 80,
        }];
        assert_eq!(
            super::sftp_subsystem_args(&c, &[]),
            ["-T", "-x", "-a", "-o", "ClearAllForwardings=yes", "-p", "2222", "-i", "/k/id", "-s", "root@example.com", "sftp"]
        );
    }

    #[test]
    fn ignores_key_path_when_auth_is_password() {
        let c = conn(AuthMethod::Password, 22, Some("/home/u/.ssh/id_ed25519"));
        assert_eq!(args(&c), ["root@example.com"]);
    }

    #[test]
    fn treats_empty_key_path_as_absent() {
        let c = conn(AuthMethod::Key, 22, Some(""));
        assert_eq!(args(&c), ["root@example.com"]);
    }

    /// The cases that needed per-shell quoting while the line was typed into a
    /// shell (a space, a Windows path, `DOMAIN\user`) are now single argv
    /// entries, byte for byte as saved, on every platform.
    #[test]
    fn passes_paths_and_usernames_through_unquoted() {
        let c = conn(AuthMethod::Key, 2222, Some(r"C:\my keys\id_rsa"));
        assert_eq!(
            args(&c),
            ["-p", "2222", "-i", r"C:\my keys\id_rsa", "root@example.com"]
        );

        let mut c = conn(AuthMethod::Password, 22, None);
        c.username = r"CORP\alice".into();
        assert_eq!(args(&c), [r"CORP\alice@example.com"]);
    }
    /// The chain goes in as one `-J`, outermost hop first, each with its own
    /// user and port. A hop's key file is not passed (`-J` has no per-hop
    /// `-i`), and an IPv6 hop is bracketed so its colons are not read as a port.
    #[test]
    fn jumps_become_one_dash_j_outermost_first() {
        let target = conn(AuthMethod::Password, 22, None);
        let mut outer = conn(AuthMethod::Password, 2222, None);
        outer.username = "alice".into();
        outer.host = "bastion.example".into();
        let mut inner = conn(AuthMethod::Key, 22, Some("/home/u/.ssh/inner"));
        inner.username = "bob".into();
        inner.host = "fe80::1".into();
        assert_eq!(
            ssh_args(&target, &[outer, inner]),
            ["-J", "alice@bastion.example:2222,bob@[fe80::1]", "root@example.com"]
        );
    }

    #[test]
    fn a_host_with_no_jumps_gets_no_dash_j() {
        let target = conn(AuthMethod::Password, 22, None);
        assert!(!ssh_args(&target, &[]).contains(&"-J".to_string()));
    }

    /// Each rule is a flag and a spec of its own, binding to loopback (no bind
    /// address), with an IPv6 target bracketed.
    #[test]
    fn forwards_become_their_own_flags() {
        let mut c = conn(AuthMethod::Password, 22, None);
        c.forwards = vec![
            PortForward { kind: ForwardKind::Local, listen_port: 5432, target_host: "db.internal".into(), target_port: 5432 },
            PortForward { kind: ForwardKind::Remote, listen_port: 8080, target_host: "::1".into(), target_port: 3000 },
            PortForward { kind: ForwardKind::Dynamic, listen_port: 1080, target_host: String::new(), target_port: 0 },
        ];
        assert_eq!(
            ssh_args(&c, &[]),
            [
                "-L", "5432:db.internal:5432",
                "-R", "8080:[::1]:3000",
                "-D", "1080",
                "root@example.com",
            ]
        );
    }
}
