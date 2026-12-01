//! The platform behaviour `pty_open`'s writer task is built on: a process on a
//! PTY reports its own exit, with its code, through `try_wait`, whether or not
//! the reader ever sees EOF. On Windows it does not: ConPTY keeps the output
//! pipe open until the pseudoconsole itself is closed, so a session that only
//! waited for EOF sat on a dead process until its tab was closed.
//!
//! An integration test rather than a unit test so that it runs in a process of
//! its own. The child it spawns (and ConPTY's console host beside it) would
//! otherwise be siblings of the child `process::tests` spawns to read its own
//! process tree, and that test needs to be the only one with children.

use std::io::{Read, Write};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};

#[test]
fn a_pty_process_reports_its_exit_code() {
    let pair = native_pty_system()
        .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
        .unwrap();
    let mut cmd = if cfg!(windows) {
        let mut c = CommandBuilder::new("cmd.exe");
        c.args(["/c", "exit", "3"]);
        c
    } else {
        let mut c = CommandBuilder::new("sh");
        c.args(["-c", "exit 3"]);
        c
    };
    cmd.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(cmd).unwrap();
    drop(pair.slave);

    // ConPTY opens by asking where the cursor is and waits for the answer,
    // which xterm.js gives in the app. Answer it here, or nothing ever exits.
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            if buf[..n].windows(4).any(|w| w == b"\x1b[6n") {
                writer.write_all(b"\x1b[1;1R").ok();
            }
        }
    });

    // Polled the way the writer task polls it.
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the process never reported its exit");
        std::thread::sleep(Duration::from_millis(250));
    };
    assert_eq!(status.exit_code(), 3);
}
