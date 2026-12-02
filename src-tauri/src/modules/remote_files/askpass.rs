//! ssh's questions during a Files session, asked in the panel (SSH_ASKPASS).
//!
//! A file session runs ssh with no terminal, so ssh cannot ask on screen the
//! way it does in a terminal tab. It is started with SSH_ASKPASS pointing at
//! this binary and SSH_ASKPASS_REQUIRE=force, so every question it has (a
//! password, a key's passphrase, an unknown host key, a jump host's password)
//! runs `kelyfos "<question>"` instead. With KELYFOS_ASKPASS set, main.rs
//! sends that question here, the panel shows it, and what the user types goes
//! back to ssh on stdout. Windows' OpenSSH honours this the same way as the
//! others (checked with 9.5: a passphrase and a host key question both came
//! through askpass).
//!
//! KELYFOS_ASKPASS carries a token naming the session. A question with any
//! other token is answered with nothing and never shown. A saved password is
//! given without asking only at the exact prompt OpenSSH prints for that user
//! and host, once per host per session, as in a terminal (host_secrets).
//! Everything else, the host key question above all, is the user's to answer.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

use crate::modules::host_secrets::{self, Secret};

pub const ENDPOINT: &str = "askpass";
/// Marks an askpass run of this binary, and carries the session's token.
pub const ENV: &str = "KELYFOS_ASKPASS";
/// How long a question waits for the user before ssh is told no.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(300);
/// Longest question shown. A host key question is a few lines.
const MAX_PROMPT: usize = 2_000;

struct Ctx {
    session_id: String,
    secrets: Vec<Secret>,
    typed: HashSet<usize>,
}

type Waiting = HashMap<String, (String, oneshot::Sender<Option<String>>)>;

static SESSIONS: Mutex<Option<HashMap<String, Ctx>>> = Mutex::new(None);
/// Questions on screen: prompt id → (token, where the answer goes).
static WAITING: Mutex<Option<Waiting>> = Mutex::new(None);

pub fn register(token: &str, session_id: &str, secrets: Vec<Secret>) {
    SESSIONS.lock().unwrap().get_or_insert_with(HashMap::new).insert(
        token.to_string(),
        Ctx { session_id: session_id.to_string(), secrets, typed: HashSet::new() },
    );
}

/// The session is gone: its token stops working, and any question still on
/// screen is answered with nothing, which ssh takes as a refusal.
pub fn unregister(token: &str) {
    if let Some(map) = SESSIONS.lock().unwrap().as_mut() {
        map.remove(token);
    }
    if let Some(map) = WAITING.lock().unwrap().as_mut() {
        map.retain(|_, (t, _)| t != token);
    }
}

#[derive(Deserialize)]
struct Question {
    token: String,
    prompt: String,
    /// SSH_ASKPASS_PROMPT as ssh set it: "confirm", "none" or empty.
    #[serde(default)]
    kind: String,
}

#[derive(Serialize, Deserialize)]
struct Answer {
    answer: Option<String>,
}

pub fn start(app: AppHandle) {
    crate::modules::endpoint::start(app, ENDPOINT, |app, line| async move {
        let answer = match serde_json::from_str::<Question>(&line) {
            Ok(q) => answer(&app, q).await,
            Err(_) => None,
        };
        serde_json::to_string(&Answer { answer }).unwrap_or_default()
    });
}

/// How the panel asks. "secret" is typed hidden (passwords, passphrases,
/// codes); "confirm" is Yes or No (a host key, a key that wants
/// confirmation), and ssh reads "yes" as yes; "info" needs no answer (touch
/// your security key).
fn kind_of(prompt: &str, ssh_kind: &str) -> &'static str {
    match ssh_kind {
        "confirm" => "confirm",
        "none" => "info",
        _ if prompt.contains("(yes/no") => "confirm",
        _ => "secret",
    }
}

/// Shown as text: line breaks kept, other control characters dropped.
fn clean(prompt: &str) -> String {
    prompt
        .chars()
        .filter(|c| *c == '\n' || !c.is_control())
        .take(MAX_PROMPT)
        .collect::<String>()
        .trim()
        .to_string()
}

/// The session a token belongs to, and the saved password if this is the
/// exact prompt for one of its hosts, not yet answered. None: not ours.
fn lookup(token: &str, prompt: &str) -> Option<(String, Option<String>)> {
    let mut sessions = SESSIONS.lock().unwrap();
    let ctx = sessions.as_mut()?.get_mut(token)?;
    let saved = host_secrets::answer_prompt(prompt, &ctx.secrets, &mut ctx.typed);
    Some((ctx.session_id.clone(), saved))
}

async fn answer(app: &AppHandle, q: Question) -> Option<String> {
    let (session_id, saved) = lookup(&q.token, &q.prompt)?;
    if saved.is_some() {
        return saved;
    }
    let kind = kind_of(&q.prompt, &q.kind);
    let prompt_id = uuid::Uuid::new_v4().to_string();
    let shown = json!({ "sessionId": session_id, "promptId": prompt_id, "text": clean(&q.prompt), "kind": kind });
    if kind == "info" {
        // ssh does not wait for this one; it ends the helper when it is done.
        let _ = app.emit("files:prompt", shown);
        return None;
    }
    let (tx, rx) = oneshot::channel();
    WAITING.lock().unwrap().get_or_insert_with(HashMap::new).insert(prompt_id.clone(), (q.token, tx));
    let _ = app.emit("files:prompt", shown);
    let answer = match tokio::time::timeout(ANSWER_TIMEOUT, rx).await {
        Ok(Ok(a)) => a,
        _ => None,
    };
    if let Some(map) = WAITING.lock().unwrap().as_mut() {
        map.remove(&prompt_id);
    }
    let _ = app.emit("files:prompt-done", json!({ "sessionId": session_id, "promptId": prompt_id }));
    answer
}

/// The user's answer to a question in the panel; None for Cancel or No.
#[tauri::command]
pub fn remote_files_answer(prompt_id: String, answer: Option<String>) {
    let waiting = WAITING.lock().unwrap().as_mut().and_then(|m| m.remove(&prompt_id));
    if let Some((_, tx)) = waiting {
        let _ = tx.send(answer);
    }
}

/// The askpass run itself: ssh started this binary as `kelyfos "<question>"`.
/// Prints the answer and exits 0, or exits 1, which ssh takes as no.
pub fn run_client(token: String) -> i32 {
    let prompt = std::env::args_os().nth(1).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let kind = std::env::var("SSH_ASKPASS_PROMPT").unwrap_or_default();
    let line = json!({ "token": token, "prompt": prompt, "kind": kind }).to_string();
    let Ok(reply) = crate::modules::endpoint::ask(ENDPOINT, &line) else { return 1 };
    match serde_json::from_str::<Answer>(reply.trim()) {
        Ok(Answer { answer: Some(a) }) => {
            println!("{a}");
            0
        }
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn questions_are_asked_the_right_way() {
        assert_eq!(kind_of("deploy@web's password: ", ""), "secret");
        assert_eq!(kind_of("Enter passphrase for key '/k/id': ", ""), "secret");
        assert_eq!(
            kind_of("The authenticity of host 'x' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ", ""),
            "confirm"
        );
        assert_eq!(kind_of("Allow use of key?", "confirm"), "confirm");
        assert_eq!(kind_of("Confirm user presence for key", "none"), "info");
    }

    #[test]
    fn a_question_keeps_its_lines_and_loses_escapes() {
        assert_eq!(clean("line one\n\x1b[31mline two\x07 "), "line one\n[31mline two");
    }

    #[test]
    fn a_saved_password_is_given_once_and_only_to_its_own_session() {
        let token = format!("t-{}", uuid::Uuid::new_v4());
        register(&token, "s1", vec![Secret::new(host_secrets::prompts("deploy", "web"), "pw".into())]);
        assert_eq!(lookup("someone-else", "deploy@web's password: "), None);
        assert_eq!(lookup(&token, "Enter passphrase for key: "), Some(("s1".into(), None)));
        assert_eq!(lookup(&token, "deploy@web's password: "), Some(("s1".into(), Some("pw".into()))));
        // Once: a wrong password goes back to the user, never round again.
        assert_eq!(lookup(&token, "deploy@web's password: "), Some(("s1".into(), None)));
        unregister(&token);
        assert_eq!(lookup(&token, "deploy@web's password: "), None);
    }
}
