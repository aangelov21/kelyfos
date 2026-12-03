//! The Files tab for a host: this computer on one side, the host on the
//! other, and copies between them.
//!
//! Each tab is one session: OpenSSH's `ssh -s … sftp` for that host (the
//! same sign-in, keys, jump hosts and known_hosts as its terminal), with this
//! module speaking the SFTP file protocol over the process's stdin and stdout
//! (sftp.rs). Nothing about connecting is reimplemented. ssh's questions
//! (passwords, passphrases, host keys) come to the tab through askpass.rs.
//!
//! The local side names local paths, as any file manager does (local.rs,
//! copy.rs). That is no wider than what the web view could already do: it
//! types into local terminals. Files dropped from the system's file manager
//! still arrive as bytes (`remote_files_upload_*`), since a drop carries no
//! path.

pub mod askpass;
pub mod copy;
pub mod local;
pub mod sftp;

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::modules::storage::{self, Db};
use crate::modules::{host_secrets, process, pty};

/// Remote paths and names are short; anything longer is not a path.
const MAX_PATH: usize = 4_096;
/// Symlinks looked up to tell a folder link from a file link, per listing.
/// Each costs a round trip; past this they show as files.
const MAX_LINK_LOOKUPS: usize = 200;

struct Session {
    token: String,
    host: String,
    child: Mutex<Option<std::process::Child>>,
    sftp: OnceLock<sftp::Sftp>,
    /// ssh's last lines on stderr, for saying why a connection failed.
    errors: Arc<Mutex<Vec<String>>>,
}

impl Session {
    fn sftp(&self) -> Result<&sftp::Sftp, String> {
        match self.sftp.get() {
            Some(s) if s.is_alive() => Ok(s),
            Some(_) => Err(sftp::LOST.into()),
            None => Err("Not connected yet.".into()),
        }
    }
}

struct Upload {
    session: Arc<Session>,
    handle: Vec<u8>,
    path: String,
    offset: u64,
}

#[derive(Default)]
pub struct RemoteFiles {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    uploads: Mutex<HashMap<String, Upload>>,
    /// Copies running, by transfer id, each with its Cancel flag.
    copies: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

/// One row on either side of the Files tab.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    name: String,
    path: String,
    is_dir: bool,
    is_link: bool,
    /// Dot files, and on Windows files marked hidden: shown, but dimmed.
    hidden: bool,
    size: Option<u64>,
    /// Seconds since 1970.
    modified: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileListing {
    path: String,
    /// Where "up" goes; None at the top.
    parent: Option<String>,
    entries: Vec<FileEntry>,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResult {
    bytes: u64,
    files: u64,
    skipped: Vec<String>,
    skipped_count: usize,
}

/// Up one folder on the server; None at "/".
fn parent_of(path: &str) -> Option<String> {
    if path == "/" {
        return None;
    }
    let up = path.trim_end_matches('/').rsplit_once('/').map_or("", |(a, _)| a);
    Some(if up.is_empty() { "/".into() } else { up.into() })
}

fn check_path(p: &str) -> Result<(), String> {
    if p.is_empty() || p.len() > MAX_PATH || p.contains('\0') {
        Err("That is not a path on the server.".into())
    } else {
        Ok(())
    }
}

fn session(app: &AppHandle, id: &str) -> Result<Arc<Session>, String> {
    app.state::<RemoteFiles>()
        .sessions
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or_else(|| "This files session is closed. Reopen the tab.".to_string())
}

fn close_session(app: &AppHandle, id: &str) {
    let state = app.state::<RemoteFiles>();
    let Some(s) = state.sessions.lock().unwrap().remove(id) else { return };
    askpass::unregister(&s.token);
    state.uploads.lock().unwrap().retain(|_, u| !Arc::ptr_eq(&u.session, &s));
    let child = s.child.lock().unwrap().take();
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Why ssh gave up, in its own words: its last line on stderr that is not a
/// warning. ssh's messages are written for people already, and naming them
/// any other way loses the detail (which method was refused, which name did
/// not resolve).
fn reason(errors: &[String]) -> Option<String> {
    if errors.iter().any(|l| l.contains("subsystem request failed")) {
        return Some("This server does not offer file access (SFTP).".into());
    }
    let line = errors
        .iter()
        .rev()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && !l.starts_with("Warning:"))?;
    let clean: String = line.chars().filter(|c| !c.is_control()).take(300).collect();
    Some(clean)
}

/// Start the session and wait until it is signed in, which can include the
/// user answering ssh's questions in the panel. Returns the folder it starts
/// in (normally the user's home).
#[tauri::command(async)]
pub fn remote_files_open(app: AppHandle, session_id: String, connection_id: String) -> Result<String, String> {
    if session_id.is_empty() || session_id.len() > 64 {
        return Err("Bad session id.".into());
    }
    let (conn, jumps) = {
        let db = app.state::<Db>();
        let conn = storage::get_connection(&db, &connection_id)?;
        let jumps = storage::jump_chain(&db, &conn)?;
        (conn, jumps)
    };
    // The same checks as a terminal: these go on ssh's command line.
    conn.check_ssh_target()
        .map_err(|e| format!("\"{}\" was not opened. {e} Edit the host to fix it.", conn.name))?;
    for hop in &jumps {
        hop.check_ssh_target()
            .map_err(|e| format!("Jump host \"{}\" was not used. {e} Edit that host to fix it.", hop.name))?;
    }

    close_session(&app, &session_id);
    let token = uuid::Uuid::new_v4().to_string();
    askpass::register(&token, &session_id, host_secrets::secrets_for(&conn, &jumps));

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = process::command("ssh");
    cmd.args(pty::sftp_subsystem_args(&conn, &jumps))
        .env("SSH_ASKPASS", &exe)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env(askpass::ENV, &token)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // OpenSSH before 8.4 ignores SSH_ASKPASS_REQUIRE and uses askpass only
    // when DISPLAY is set. Harmless otherwise: -x keeps X11 off.
    #[cfg(unix)]
    if std::env::var_os("DISPLAY").is_none() {
        cmd.env("DISPLAY", ":0");
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            askpass::unregister(&token);
            return Err("OpenSSH's ssh was not found. Kelyfos uses the one installed on this computer.".into());
        }
    };
    let stdout = child.stdout.take().ok_or("ssh has no output")?;
    let stdin = child.stdin.take().ok_or("ssh has no input")?;
    let errors: Arc<Mutex<Vec<String>>> = Arc::default();
    if let Some(mut stderr) = child.stderr.take() {
        let errors = errors.clone();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf);
            let text = String::from_utf8_lossy(&buf);
            let mut e = errors.lock().unwrap();
            e.extend(text.lines().map(str::to_string));
            let len = e.len();
            if len > 30 {
                e.drain(..len - 30);
            }
        });
    }

    let s = Arc::new(Session {
        token,
        host: conn.name.clone(),
        child: Mutex::new(Some(child)),
        sftp: OnceLock::new(),
        errors,
    });
    app.state::<RemoteFiles>().sessions.lock().unwrap().insert(session_id.clone(), s.clone());

    match sftp::Sftp::connect(Box::new(stdout), Box::new(stdin)) {
        Ok(client) => {
            let _ = s.sftp.set(client);
        }
        Err(e) => {
            // ssh exited: give its stderr a moment to arrive, then say why.
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                let exited = s.child.lock().unwrap().as_mut().map_or(true, |c| c.try_wait().ok().flatten().is_some());
                if exited || Instant::now() > deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            std::thread::sleep(Duration::from_millis(100));
            let why = reason(&s.errors.lock().unwrap()).unwrap_or(e);
            close_session(&app, &session_id);
            return Err(format!("Could not open files on \"{}\". {why}", s.host));
        }
    }
    s.sftp()?.realpath(".")
}

#[tauri::command(async)]
pub fn remote_files_list(app: AppHandle, session_id: String, path: String) -> Result<FileListing, String> {
    check_path(&path)?;
    let s = session(&app, &session_id)?;
    let sftp = s.sftp()?;
    let path = sftp.realpath(&path)?;
    let (entries, truncated) = sftp.read_dir(&path)?;
    let mut lookups = 0;
    let mut out: Vec<FileEntry> = entries
        .into_iter()
        .map(|e| {
            let full = sftp::join(&path, &e.name);
            let is_link = e.attrs.is_link();
            let mut is_dir = e.attrs.is_dir();
            if is_link && lookups < MAX_LINK_LOOKUPS {
                lookups += 1;
                is_dir = sftp.stat(&full).map(|a| a.is_dir()).unwrap_or(false);
            }
            FileEntry {
                hidden: e.name.starts_with('.'),
                name: e.name,
                path: full,
                is_dir,
                is_link,
                size: if is_dir { None } else { e.attrs.size },
                modified: e.attrs.mtime,
            }
        })
        .collect();
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(FileListing { parent: parent_of(&path), path, entries: out, truncated })
}

#[tauri::command(async)]
pub fn remote_files_mkdir(app: AppHandle, session_id: String, path: String) -> Result<(), String> {
    check_path(&path)?;
    session(&app, &session_id)?.sftp()?.mkdir(&path)
}

#[tauri::command(async)]
pub fn remote_files_rename(app: AppHandle, session_id: String, from: String, to: String) -> Result<(), String> {
    check_path(&from)?;
    check_path(&to)?;
    session(&app, &session_id)?.sftp()?.rename(&from, &to)
}

/// A file, or an empty folder. Nothing here deletes a folder's contents: a
/// recursive delete over the network is one misclick from a disaster, and the
/// terminal beside the panel does it with the user's own command.
#[tauri::command(async)]
pub fn remote_files_delete(app: AppHandle, session_id: String, path: String, is_dir: bool) -> Result<(), String> {
    check_path(&path)?;
    let s = session(&app, &session_id)?;
    let sftp = s.sftp()?;
    if !is_dir {
        return sftp.remove(&path);
    }
    sftp.rmdir(&path).map_err(|e| {
        if e.starts_with("The server refused") {
            "Only an empty folder can be deleted here. Empty it first, or use the terminal.".into()
        } else {
            e
        }
    })
}

/// Run one copy under `transfer_id`, so Cancel can reach it, sending
/// `files:progress` at most ten times a second.
fn run_copy(
    app: &AppHandle,
    transfer_id: &str,
    copy: impl FnOnce(&AtomicBool, &mut dyn FnMut(u64, u64)) -> Result<copy::Outcome, String>,
) -> Result<CopyResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let state = app.state::<RemoteFiles>();
    state.copies.lock().unwrap().insert(transfer_id.to_string(), cancel.clone());
    let mut last = Instant::now();
    let result = copy(&cancel, &mut |done, total| {
        if last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            let _ = app.emit("files:progress", json!({ "transferId": transfer_id, "done": done, "total": total }));
        }
    });
    state.copies.lock().unwrap().remove(transfer_id);
    result.map(|o| CopyResult { bytes: o.bytes, files: o.files, skipped: o.skipped, skipped_count: o.skipped_count })
}

/// Copy a file or folder on this computer into a folder on the host.
#[tauri::command(async)]
pub fn remote_files_put(
    app: AppHandle,
    session_id: String,
    transfer_id: String,
    local_path: String,
    remote_dir: String,
) -> Result<CopyResult, String> {
    check_path(&remote_dir)?;
    let local = std::path::PathBuf::from(&local_path);
    if !local.is_absolute() {
        return Err("That is not a file on this computer.".into());
    }
    let s = session(&app, &session_id)?;
    let sftp = s.sftp()?;
    run_copy(&app, &transfer_id, |cancel, progress| copy::upload(sftp, &local, &remote_dir, cancel, progress))
}

/// Copy a file or folder on the host into a folder on this computer.
#[tauri::command(async)]
pub fn remote_files_get(
    app: AppHandle,
    session_id: String,
    transfer_id: String,
    remote_path: String,
    local_dir: String,
) -> Result<CopyResult, String> {
    check_path(&remote_path)?;
    let dir = std::path::PathBuf::from(&local_dir);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("Pick a folder on this computer to copy into.".into());
    }
    let s = session(&app, &session_id)?;
    let sftp = s.sftp()?;
    run_copy(&app, &transfer_id, |cancel, progress| copy::download(sftp, &remote_path, &dir, cancel, progress))
}

/// Open a remote file for an upload; the bytes follow in chunks.
#[tauri::command(async)]
pub fn remote_files_upload_begin(
    app: AppHandle,
    session_id: String,
    transfer_id: String,
    remote_path: String,
) -> Result<(), String> {
    check_path(&remote_path)?;
    let s = session(&app, &session_id)?;
    let handle = s.sftp()?.create(&remote_path)?;
    app.state::<RemoteFiles>()
        .uploads
        .lock()
        .unwrap()
        .insert(transfer_id, Upload { session: s, handle, path: remote_path, offset: 0 });
    Ok(())
}

/// The next piece of an upload, as the raw request body (no JSON, no base64)
/// with the transfer id in a header. Returns once the server has it, which is
/// what paces the page's reads of the file.
#[tauri::command]
pub async fn remote_files_upload_chunk(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected file data.".into());
    };
    let id = request
        .headers()
        .get("transfer-id")
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing transfer id.")?
        .to_string();
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RemoteFiles>();
        let (s, handle, offset) = {
            let uploads = state.uploads.lock().unwrap();
            let u = uploads.get(&id).ok_or("This upload is no longer open.")?;
            (u.session.clone(), u.handle.clone(), u.offset)
        };
        s.sftp()?.write_at(&handle, offset, &bytes)?;
        if let Some(u) = state.uploads.lock().unwrap().get_mut(&id) {
            u.offset += bytes.len() as u64;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn remote_files_upload_end(app: AppHandle, transfer_id: String) -> Result<(), String> {
    let u = app
        .state::<RemoteFiles>()
        .uploads
        .lock()
        .unwrap()
        .remove(&transfer_id)
        .ok_or("This upload is no longer open.")?;
    u.session.sftp()?.close(&u.handle)
}

/// Stop a transfer. A copy stops at its next chunk and the file it was
/// writing is removed (what it finished stays); a dropped file's partial
/// upload is removed too.
#[tauri::command(async)]
pub fn remote_files_cancel(app: AppHandle, transfer_id: String) {
    let state = app.state::<RemoteFiles>();
    if let Some(flag) = state.copies.lock().unwrap().get(&transfer_id) {
        flag.store(true, Ordering::Relaxed);
    }
    let upload = state.uploads.lock().unwrap().remove(&transfer_id);
    if let Some(u) = upload {
        if let Ok(sftp) = u.session.sftp() {
            let _ = sftp.close(&u.handle);
            let _ = sftp.remove(&u.path);
        }
    }
}

#[tauri::command(async)]
pub fn remote_files_close(app: AppHandle, session_id: String) {
    close_session(&app, &session_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reason_is_ssh_s_last_real_line() {
        let lines = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            reason(&lines(&["Warning: Permanently added 'x' to the list of known hosts.", "deploy@x: Permission denied (publickey,password).", ""])),
            Some("deploy@x: Permission denied (publickey,password).".into())
        );
        assert_eq!(
            reason(&lines(&["subsystem request failed on channel 0", "Connection closed"])),
            Some("This server does not offer file access (SFTP).".into())
        );
        assert_eq!(reason(&lines(&["Warning: only a warning"])), None);
    }

    #[test]
    fn up_from_a_server_path() {
        assert_eq!(parent_of("/"), None);
        assert_eq!(parent_of("/srv").as_deref(), Some("/"));
        assert_eq!(parent_of("/srv/www/").as_deref(), Some("/srv"));
        assert_eq!(parent_of("/C:/Users").as_deref(), Some("/C:"));
    }

    #[test]
    fn paths_are_checked() {
        assert!(check_path("/home/deploy").is_ok());
        assert!(check_path("").is_err());
        assert!(check_path("a\0b").is_err());
    }
}
