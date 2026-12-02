//! Startup task engine.
//! Runs a task list against a freshly connected terminal session.
//! Supported: wait_for_prompt, command, wait.
//! New task types are added as `StartupTask` enum variants plus a match arm here.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::modules::models::{SessionCmd, StartupTask};
use crate::modules::variables;

/// How much of the latest output the session keeps for `last_line`: the
/// last line is all it reads, and a prompt line is short.
pub const TAIL_BYTES: usize = 512;

/// How long a question for the user (a password, a passphrase, the host-key
/// yes/no) may wait for an answer before the remaining tasks are dropped.
const HUMAN_TIMEOUT_MS: u64 = 10 * 60_000;

/// The last non-empty line of a stretch of output, without escape sequences,
/// trimmed and lowercased: what the person is looking at next to the cursor.
fn last_line(tail: &[u8]) -> String {
    strip_escapes(&String::from_utf8_lossy(tail))
        .split(['\n', '\r'])
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()
        .unwrap_or("")
        .to_lowercase()
}

/// Whether a line is a question for the person, not a shell prompt: a
/// password or passphrase, the host-key yes/no, a one-time code. Quiet output
/// looks the same in both cases, and a startup command typed into a password
/// prompt is sent to the server as the password.
///
/// A heuristic on purpose, and a conservative one: it needs one of the words
/// below *and* a line ending in ':' or '?', which is how ssh, sudo and PAM ask.
/// A miss only means waiting for an answer the user was going to give anyway.
fn is_question(line: &str) -> bool {
    let asks = line.ends_with(':') || line.ends_with('?');
    let about_secret = ["password", "passphrase", "yes/no", "verification code", "one-time"]
        .iter()
        .any(|w| line.contains(w));
    asks && about_secret
}

/// Whether the session is still waiting on the person. Either the last line is
/// a question, or it is the question already seen with part of an answer after
/// it: the host-key "yes" is echoed onto the question's own line, so halfway
/// through typing it the line no longer ends in '?', and a pause between two
/// keys is as quiet as a prompt. Only a new line (the answer sent) ends it.
fn waiting_on_human(line: &str, asked: Option<&str>) -> bool {
    is_question(line) || asked.is_some_and(|q| line.starts_with(q))
}

/// The text of a terminal stream without its escape sequences (CSI and OSC),
/// enough for reading a prompt line.
pub(crate) fn strip_escapes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                // CSI: parameters, then a final byte in @..~
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                // OSC: up to BEL or ST (ESC \)
                while let Some(c) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// How long the terminal must stay silent before we consider the prompt ready.
const PROMPT_IDLE_MS: u64 = 600;
/// Give up waiting for a prompt after this long.
const PROMPT_TIMEOUT_MS: u64 = 15_000;
/// Cap on the settling wait every command does for itself. Shorter than the
/// explicit task's, because this one is paid on every command in the list and
/// something that never falls silent (a progress bar, `top`) must not stall it
/// for fifteen seconds each time.
const SETTLE_TIMEOUT_MS: u64 = 5_000;

/// Block until the terminal has printed something after `after` and then been
/// quiet for `PROMPT_IDLE_MS`, or `timeout_ms` passes.
///
/// Output must be newer than `after`: a session that has printed nothing at all
/// has not reached a prompt, it just started (`after` is 0 then), and a command
/// just typed has not been answered until at least its echo comes back. Without
/// that, over a link with more than ~100 ms of latency the quiet from *before*
/// the previous command counted, and the next one was typed into whatever the
/// first started, a `sudo` password prompt included.
async fn settle(
    started: &std::time::Instant,
    last_output_ms: &Arc<AtomicU64>,
    after: u64,
    timeout_ms: u64,
) {
    let wait_start = started.elapsed().as_millis() as u64;
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let now = started.elapsed().as_millis() as u64;
        let last = last_output_ms.load(Ordering::Relaxed);
        if last > after && now.saturating_sub(last) >= PROMPT_IDLE_MS {
            return;
        }
        if now.saturating_sub(wait_start) > timeout_ms {
            return;
        }
    }
}

/// `started` is the session's own clock, the one `last_output_ms` is measured
/// on; a second `Instant` taken here would be a few ms behind it.
pub fn run(
    tasks: Vec<StartupTask>,
    vars: HashMap<String, String>,
    tx: mpsc::UnboundedSender<SessionCmd>,
    started: std::time::Instant,
    last_output_ms: Arc<AtomicU64>,
    output_tail: Arc<Mutex<Vec<u8>>>,
) {
    tauri::async_runtime::spawn(async move {
        // `last_output_ms` as it stood when the previous command was typed:
        // the next one waits for output newer than that (see `settle`).
        let mut typed_at = 0;
        for task in tasks {
            match task {
                StartupTask::WaitForPrompt => {
                    settle(&started, &last_output_ms, 0, PROMPT_TIMEOUT_MS).await;
                }
                StartupTask::Command { value } => {
                    // Every command waits for the terminal to go quiet before it
                    // types, which is what a person does and what the explicit
                    // wait_for_prompt task only did when someone remembered to
                    // add one.
                    //
                    // The failure it fixes: `claude` followed by `/usage` put the
                    // second line into the tty while zsh still owned it and
                    // Claude was still starting. Claude ends up with the text but
                    // not the Enter — the slash command sits in the composer
                    // unsent. Measured on a real session: the input is swallowed
                    // for ~1.6s after `claude`, and the same bytes submit
                    // normally once it has drawn its prompt.
                    //
                    // Nothing is lost by waiting even when the far side is a
                    // plain shell: a prompt that has been silent for 600ms is a
                    // prompt that is ready.
                    settle(&started, &last_output_ms, typed_at, SETTLE_TIMEOUT_MS).await;

                    // Quiet is not ready when the quiet line is a question for
                    // the user. Wait for them to answer (new output), settle
                    // again, and look again; give up on the remaining tasks if
                    // nobody answers, rather than type into the question.
                    let asked_at = started.elapsed().as_millis() as u64;
                    let mut asked: Option<String> = None;
                    loop {
                        let line = output_tail.lock().map(|t| last_line(&t)).unwrap_or_default();
                        if !waiting_on_human(&line, asked.as_deref()) {
                            break;
                        }
                        if is_question(&line) {
                            asked = Some(line);
                        }
                        let seen = last_output_ms.load(Ordering::Relaxed);
                        loop {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            if tx.is_closed() {
                                return;
                            }
                            if last_output_ms.load(Ordering::Relaxed) != seen {
                                break;
                            }
                            let now = started.elapsed().as_millis() as u64;
                            if now.saturating_sub(asked_at) > HUMAN_TIMEOUT_MS {
                                return;
                            }
                        }
                        settle(&started, &last_output_ms, seen, SETTLE_TIMEOUT_MS).await;
                    }

                    let cmd = variables::substitute(&value, &vars);
                    let mut bytes = cmd.into_bytes();
                    // CR, not LF: this has to be the byte the Enter key sends,
                    // because that is all the far side ever sees. A unix tty
                    // accepts either (ICRNL turns the CR into a newline), but
                    // ConPTY replays input as key events, and LF arrives as
                    // Ctrl+J — which PSReadLine and cmd.exe both ignore. The
                    // line was landing in the prompt and sitting there.
                    bytes.push(b'\r');
                    typed_at = last_output_ms.load(Ordering::Relaxed);
                    if tx.send(SessionCmd::Data(bytes)).is_err() {
                        return; // session closed, stop the task list
                    }
                }
                StartupTask::Wait { milliseconds } => {
                    tokio::time::sleep(Duration::from_millis(milliseconds)).await;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{is_question, last_line, run, waiting_on_human, TAIL_BYTES};
    use crate::modules::models::{SessionCmd, StartupTask};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio::sync::mpsc;

    fn awaits_human(tail: &[u8]) -> bool {
        is_question(&last_line(tail))
    }

    /// A session as the engine sees it: the clock, the last-output stamp and
    /// the tail, written the way the PTY reader writes them, and the channel
    /// the engine types into. Real time, so each test takes a few seconds.
    struct FakeSession {
        started: Instant,
        last_output_ms: Arc<AtomicU64>,
        tail: Arc<Mutex<Vec<u8>>>,
        rx: mpsc::UnboundedReceiver<SessionCmd>,
    }

    impl FakeSession {
        fn start(tasks: Vec<StartupTask>, first_output: &str) -> Self {
            let (tx, rx) = mpsc::unbounded_channel();
            let s = FakeSession {
                started: Instant::now(),
                last_output_ms: Arc::new(AtomicU64::new(0)),
                tail: Arc::new(Mutex::new(Vec::new())),
                rx,
            };
            s.print(first_output);
            run(tasks, HashMap::new(), tx, s.started, s.last_output_ms.clone(), s.tail.clone());
            s
        }

        fn print(&self, text: &str) {
            let mut tail = self.tail.lock().unwrap();
            tail.extend_from_slice(text.as_bytes());
            let excess = tail.len().saturating_sub(TAIL_BYTES);
            tail.drain(..excess);
            let now = (self.started.elapsed().as_millis() as u64).max(1);
            self.last_output_ms.store(now, Ordering::Relaxed);
        }

        fn typed_after(&mut self, ms: u64) -> Vec<String> {
            std::thread::sleep(Duration::from_millis(ms));
            let mut out = Vec::new();
            while let Ok(cmd) = self.rx.try_recv() {
                if let SessionCmd::Data(bytes) = cmd {
                    out.push(String::from_utf8(bytes).unwrap());
                }
            }
            out
        }
    }

    fn commands(lines: &[&str]) -> Vec<StartupTask> {
        let mut tasks = vec![StartupTask::WaitForPrompt];
        tasks.extend(lines.iter().map(|l| StartupTask::Command { value: l.to_string() }));
        tasks
    }

    #[test]
    fn nothing_is_typed_into_a_password_prompt() {
        let mut s = FakeSession::start(commands(&["uptime"]), "deploy@web-01's password: ");
        assert!(s.typed_after(2_500).is_empty(), "typed into the password prompt");
        // The user answers; ssh prints the banner and the shell's prompt.
        s.print("\r\nWelcome to web-01\r\ndeploy@web-01:~$ ");
        assert_eq!(s.typed_after(1_500), ["uptime\r"]);
    }

    #[test]
    fn a_host_key_answer_typed_slowly_is_not_interrupted() {
        let mut s = FakeSession::start(
            commands(&["uptime"]),
            "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
        );
        assert!(s.typed_after(1_500).is_empty());
        s.print("ye"); // a pause mid-word is as quiet as a prompt
        assert!(s.typed_after(1_500).is_empty(), "typed into the half-answered question");
        s.print("s\r\nWarning: Permanently added 'web-01'.\r\ndeploy@web-01:~$ ");
        assert_eq!(s.typed_after(1_500), ["uptime\r"]);
    }

    #[test]
    fn each_line_waits_for_the_previous_one_to_be_answered() {
        let mut s = FakeSession::start(commands(&["sudo -v", "systemctl restart nginx"]), "deploy@web-01:~$ ");
        assert_eq!(s.typed_after(1_500), ["sudo -v\r"]);
        // No output yet (a slow link): the old quiet must not count.
        assert!(s.typed_after(1_000).is_empty(), "typed before the first line was answered");
        s.print("sudo -v\r\n[sudo] password for deploy: ");
        assert!(s.typed_after(1_500).is_empty(), "typed into sudo's password prompt");
        s.print("\r\ndeploy@web-01:~$ ");
        assert_eq!(s.typed_after(1_500), ["systemctl restart nginx\r"]);
    }

    #[test]
    fn a_half_typed_answer_is_still_an_answer_in_progress() {
        let q = last_line(b"Are you sure you want to continue connecting (yes/no/[fingerprint])? ");
        assert!(waiting_on_human(&q, None));
        let typing = last_line(b"Are you sure you want to continue connecting (yes/no/[fingerprint])? ye");
        assert!(!is_question(&typing));
        assert!(waiting_on_human(&typing, Some(&q)));
        // Sent: ssh moves on, and so does the last line.
        let after = last_line(b"(yes/no/[fingerprint])? yes\r\nWarning: Permanently added 'web-01'.\r\ndeploy@web-01:~$ ");
        assert!(!waiting_on_human(&after, Some(&q)));
    }

    #[test]
    fn recognises_questions_for_the_user() {
        for line in [
            "deploy@10.0.4.12's password: ",
            "Enter passphrase for key '/home/u/.ssh/id_ed25519': ",
            "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
            "[sudo] password for deploy:",
            "Verification code: ",
            "\x1b[1mPassword:\x1b[0m ",
            "Welcome\r\n\r\nalice@bastion's password: ",
        ] {
            assert!(awaits_human(line.as_bytes()), "missed {line:?}");
        }
    }

    #[test]
    fn leaves_shell_prompts_alone() {
        for line in [
            "deploy@web-01:~$ ",
            "C:\\Users\\alex>",
            "PS C:\\> ",
            "\x1b]0;title\x07\x1b[32mroot@db\x1b[0m:~# ",
            "Last password change: Nov 30, 2026",
            "",
        ] {
            assert!(!awaits_human(line.as_bytes()), "flagged {line:?}");
        }
    }
}
