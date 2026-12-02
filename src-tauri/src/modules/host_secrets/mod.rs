//! Saved host passwords: kept in the system keychain (Windows Credential
//! Manager, macOS Keychain) under the host's id, and typed for the user at
//! OpenSSH's own password prompt for that host.
//!
//! The password never reaches the web view: the page can save one, forget one
//! and ask which hosts have one, and that is all. It is read from the keychain
//! here, when a session opens, and written into that session's PTY only when
//! the last line on screen is exactly the prompt OpenSSH prints for that user
//! and host, and only once per host per session, so a wrong password falls
//! back to the user and is never retried in a loop. Nothing else on screen can
//! make Kelyfos type it.
//!
//! A terminal session does not use SSH_ASKPASS: its prompts are on screen,
//! where the user sees them. The Files panel, whose ssh has no screen, does
//! (remote_files/askpass.rs), and gets the same rule through answer_prompt:
//! only the exact password prompt, once per host. The host key question still
//! goes to the user there.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::modules::models::{Connection, SessionCmd};

const SERVICE: &str = "io.github.aangelov21.kelyfos.host";
/// How long after the session opens a prompt is still answered. Logging in
/// happens in the first seconds; later output is the server's.
const WINDOW_MS: u64 = 120_000;
const POLL_MS: u64 = 150;

fn entry(connection_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, connection_id).map_err(|e| e.to_string())
}

fn saved(connection_id: &str) -> Option<String> {
    entry(connection_id).ok()?.get_password().ok().filter(|p| !p.is_empty())
}

#[tauri::command(async)]
pub fn host_password_set(connection_id: String, password: String) -> Result<(), String> {
    if connection_id.is_empty() || password.is_empty() {
        return Err("Nothing to save.".into());
    }
    entry(&connection_id)?.set_password(&password).map_err(|e| e.to_string())
}

pub fn forget(connection_id: &str) -> Result<(), String> {
    match entry(connection_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn host_password_forget(connection_id: String) -> Result<(), String> {
    forget(&connection_id)
}

/// Which of these hosts have a saved password. The passwords stay put.
#[tauri::command(async)]
pub fn host_password_saved(connection_ids: Vec<String>) -> Vec<String> {
    connection_ids.into_iter().filter(|id| saved(id).is_some()).collect()
}

/// The prompts OpenSSH prints for a password on this user and host, as it
/// prints them: the "password" method (`%.30s@%.128s's password: `) and
/// keyboard-interactive on current versions (`(%s@%s) Password: `). Compared
/// with their trailing space trimmed.
pub fn prompts(user: &str, host: &str) -> Vec<String> {
    vec![
        format!("{:.30}@{:.128}'s password:", user, host),
        format!("({user}@{host}) Password:"),
    ]
}

pub struct Secret {
    prompts: Vec<String>,
    password: String,
}

impl Secret {
    #[cfg(test)]
    pub fn new(prompts: Vec<String>, password: String) -> Self {
        Secret { prompts, password }
    }
}

/// For an askpass question: the saved password if the question is exactly
/// one of these hosts' password prompts and that host has not been answered
/// yet in this session. Marks it answered.
pub fn answer_prompt(prompt: &str, secrets: &[Secret], typed: &mut HashSet<usize>) -> Option<String> {
    let i = due(prompt.trim(), secrets, typed)?;
    typed.insert(i);
    Some(secrets[i].password.clone())
}

/// The saved passwords for a session: each jump host's, then the target's,
/// each answered only at its own prompt.
pub fn secrets_for(conn: &Connection, jumps: &[Connection]) -> Vec<Secret> {
    jumps
        .iter()
        .chain(std::iter::once(conn))
        .filter_map(|c| saved(&c.id).map(|password| Secret { prompts: prompts(&c.username, &c.host), password }))
        .collect()
}

/// The last non-empty line of the output, escapes removed, right-trimmed:
/// exact case, unlike the startup engine's check, since this one must match.
fn last_line(tail: &[u8]) -> String {
    let text = crate::modules::startup::strip_escapes(&String::from_utf8_lossy(tail));
    text.split(['\n', '\r'])
        .map(str::trim_end)
        .filter(|l| !l.trim().is_empty())
        .last()
        .unwrap_or("")
        .trim_start()
        .to_string()
}

/// Which secret, if any, the screen is asking for right now.
fn due(line: &str, secrets: &[Secret], typed: &HashSet<usize>) -> Option<usize> {
    secrets
        .iter()
        .enumerate()
        .find(|(i, s)| !typed.contains(i) && s.prompts.iter().any(|p| p == line))
        .map(|(i, _)| i)
}

/// Watch the session's first minutes and answer each host's prompt once.
pub fn autotype(
    secrets: Vec<Secret>,
    tx: mpsc::UnboundedSender<SessionCmd>,
    started: std::time::Instant,
    tail: Arc<Mutex<Vec<u8>>>,
    last_output_ms: Arc<AtomicU64>,
) {
    tauri::async_runtime::spawn(async move {
        let mut typed = HashSet::new();
        let mut seen = 0;
        loop {
            tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
            if tx.is_closed() || started.elapsed().as_millis() as u64 > WINDOW_MS || typed.len() == secrets.len() {
                return;
            }
            // Only look again when something new was printed.
            let stamp = last_output_ms.load(Ordering::Relaxed);
            if stamp == seen {
                continue;
            }
            seen = stamp;
            let line = tail.lock().map(|t| last_line(&t)).unwrap_or_default();
            if let Some(i) = due(&line, &secrets, &typed) {
                typed.insert(i);
                let mut bytes = secrets[i].password.clone().into_bytes();
                bytes.push(b'\r');
                if tx.send(SessionCmd::Data(bytes)).is_err() {
                    return;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secret(user: &str, host: &str) -> Secret {
        Secret { prompts: prompts(user, host), password: "pw".into() }
    }

    #[test]
    fn only_the_exact_prompt_for_that_host_is_answered() {
        let s = vec![secret("deploy", "web-01.example.com")];
        let none = HashSet::new();
        let at = |tail: &str| due(&last_line(tail.as_bytes()), &s, &none);
        assert_eq!(at("Welcome\r\ndeploy@web-01.example.com's password: "), Some(0));
        assert_eq!(at("(deploy@web-01.example.com) Password: "), Some(0));
        assert_eq!(at("\x1b[1mdeploy@web-01.example.com's password: \x1b[0m"), Some(0));
        // Another user, another host, or a prompt from the server's shell: no.
        assert_eq!(at("root@web-01.example.com's password: "), None);
        assert_eq!(at("deploy@web-02.example.com's password: "), None);
        assert_eq!(at("[sudo] password for deploy: "), None);
        assert_eq!(at("Password: "), None);
        assert_eq!(at("echo deploy@web-01.example.com's password: and more"), None);
    }

    #[test]
    fn each_host_is_answered_once_and_jump_hosts_by_their_own_prompt() {
        let s = vec![secret("ops", "bastion"), secret("deploy", "db")];
        let mut typed = HashSet::new();
        let first = due("ops@bastion's password:", &s, &typed).unwrap();
        typed.insert(first);
        assert_eq!(due("ops@bastion's password:", &s, &typed), None, "a wrong password is not retried");
        assert_eq!(due("deploy@db's password:", &s, &typed), Some(1));
    }

    #[test]
    fn long_names_are_cut_the_way_openssh_cuts_them() {
        let user = "u".repeat(40);
        let p = &prompts(&user, "h")[0];
        assert!(p.starts_with(&"u".repeat(30)) && p.contains("@h's password:"));
    }
}
