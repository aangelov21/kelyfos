//! A small SFTP client (protocol version 3) over a pair of byte streams.
//!
//! The streams are an OpenSSH `ssh -s sftp` process's stdout and stdin, so
//! everything about connecting (sign-in, keys, agent, jump hosts,
//! known_hosts) stays OpenSSH's. What lives here is only the file protocol
//! on top, the same one OpenSSH's own `sftp` speaks
//! (draft-ietf-secsh-filexfer-02), and only the parts a file browser needs.
//!
//! Each request carries an id and a reader thread hands replies back by it,
//! so a folder can be listed while a download is still running.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const FXP_INIT: u8 = 1;
const FXP_VERSION: u8 = 2;
const FXP_OPEN: u8 = 3;
const FXP_CLOSE: u8 = 4;
const FXP_READ: u8 = 5;
const FXP_WRITE: u8 = 6;
const FXP_OPENDIR: u8 = 11;
const FXP_READDIR: u8 = 12;
const FXP_REMOVE: u8 = 13;
const FXP_MKDIR: u8 = 14;
const FXP_RMDIR: u8 = 15;
const FXP_REALPATH: u8 = 16;
const FXP_STAT: u8 = 17;
const FXP_RENAME: u8 = 18;
const FXP_STATUS: u8 = 101;
const FXP_HANDLE: u8 = 102;
const FXP_DATA: u8 = 103;
const FXP_NAME: u8 = 104;
const FXP_ATTRS: u8 = 105;

const FX_OK: u32 = 0;
const FX_EOF: u32 = 1;
const FX_NO_SUCH_FILE: u32 = 2;
const FX_PERMISSION_DENIED: u32 = 3;
const FX_NO_CONNECTION: u32 = 6;
const FX_CONNECTION_LOST: u32 = 7;
const FX_OP_UNSUPPORTED: u32 = 8;

const ATTR_SIZE: u32 = 0x1;
const ATTR_UIDGID: u32 = 0x2;
const ATTR_PERMISSIONS: u32 = 0x4;
const ATTR_ACMODTIME: u32 = 0x8;
const ATTR_EXTENDED: u32 = 0x8000_0000;

const PF_READ: u32 = 0x1;
const PF_WRITE: u32 = 0x2;
const PF_CREAT: u32 = 0x8;
const PF_TRUNC: u32 = 0x10;

/// Bytes per read or write request; what OpenSSH's own client uses.
pub const CHUNK: usize = 32 * 1024;
/// Requests kept in flight during a transfer, so a slow round trip is paid
/// once per window of 1 MiB rather than once per 32 KiB.
const IN_FLIGHT: usize = 32;
/// The largest packet accepted. OpenSSH caps its own at 256 KiB; anything
/// larger is a broken stream, not a big reply.
const MAX_PACKET: usize = 256 * 1024 + 1024;
/// How long one reply may take before the connection is given up on.
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);
/// Folder listings stop here. A browser has no use for the rest, and the
/// cap keeps a runaway directory from filling memory.
pub const MAX_ENTRIES: usize = 20_000;

pub const LOST: &str = "The connection to the server was closed.";
pub const CANCELLED: &str = "Cancelled.";

// ---------- packets ----------

struct Out(Vec<u8>);

impl Out {
    fn new(kind: u8, id: u32) -> Self {
        let mut v = vec![0, 0, 0, 0, kind];
        v.extend_from_slice(&id.to_be_bytes());
        Out(v)
    }
    fn u32(mut self, n: u32) -> Self {
        self.0.extend_from_slice(&n.to_be_bytes());
        self
    }
    fn u64(mut self, n: u64) -> Self {
        self.0.extend_from_slice(&n.to_be_bytes());
        self
    }
    fn bytes(mut self, b: &[u8]) -> Self {
        self.0.extend_from_slice(&(b.len() as u32).to_be_bytes());
        self.0.extend_from_slice(b);
        self
    }
    fn str(self, s: &str) -> Self {
        self.bytes(s.as_bytes())
    }
    /// No attributes: the server's defaults (umask) apply.
    fn no_attrs(self) -> Self {
        self.u32(0)
    }
    fn finish(mut self) -> Vec<u8> {
        let len = (self.0.len() - 4) as u32;
        self.0[..4].copy_from_slice(&len.to_be_bytes());
        self.0
    }
}

struct In<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> In<'a> {
    fn new(b: &'a [u8]) -> Self {
        In { b, at: 0 }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.at.checked_add(n).filter(|e| *e <= self.b.len()).ok_or_else(bad_reply)?;
        let out = &self.b[self.at..end];
        self.at = end;
        Ok(out)
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_be_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn bytes(&mut self) -> Result<&'a [u8], String> {
        let n = self.u32()? as usize;
        self.take(n)
    }
    fn string(&mut self) -> Result<String, String> {
        Ok(String::from_utf8_lossy(self.bytes()?).into_owned())
    }
}

fn bad_reply() -> String {
    "The server sent a reply Kelyfos could not read.".into()
}

/// One packet, or None at a clean end of stream.
fn read_packet(r: &mut dyn Read) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_PACKET {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "bad packet length"));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    let kind = buf[0];
    buf.remove(0);
    Ok(Some((kind, buf)))
}

// ---------- attributes ----------

#[derive(Debug, Default, Clone)]
pub struct Attrs {
    pub size: Option<u64>,
    pub permissions: Option<u32>,
    pub mtime: Option<u32>,
}

impl Attrs {
    fn read(i: &mut In) -> Result<Self, String> {
        let flags = i.u32()?;
        let mut a = Attrs::default();
        if flags & ATTR_SIZE != 0 {
            a.size = Some(i.u64()?);
        }
        if flags & ATTR_UIDGID != 0 {
            i.u32()?;
            i.u32()?;
        }
        if flags & ATTR_PERMISSIONS != 0 {
            a.permissions = Some(i.u32()?);
        }
        if flags & ATTR_ACMODTIME != 0 {
            i.u32()?;
            a.mtime = Some(i.u32()?);
        }
        if flags & ATTR_EXTENDED != 0 {
            let n = i.u32()?;
            for _ in 0..n {
                i.bytes()?;
                i.bytes()?;
            }
        }
        Ok(a)
    }

    fn file_type(&self) -> Option<u32> {
        self.permissions.map(|p| p & 0o170000)
    }
    pub fn is_dir(&self) -> bool {
        self.file_type() == Some(0o040000)
    }
    pub fn is_link(&self) -> bool {
        self.file_type() == Some(0o120000)
    }
    /// A regular file, or one the server gave no type for.
    pub fn is_file(&self) -> bool {
        matches!(self.file_type(), Some(0o100000) | None)
    }
}

pub struct Entry {
    pub name: String,
    pub attrs: Attrs,
}

// ---------- replies ----------

struct Reply {
    kind: u8,
    /// Everything after the request id.
    body: Vec<u8>,
}

/// Server text is shown to the user: no control characters, and short.
fn clean(msg: &str) -> String {
    msg.chars().filter(|c| !c.is_control()).take(200).collect::<String>().trim().to_string()
}

fn describe(code: u32, msg: &str) -> String {
    match code {
        FX_NO_SUCH_FILE => "No such file or folder.".into(),
        FX_PERMISSION_DENIED => "Permission denied.".into(),
        FX_NO_CONNECTION | FX_CONNECTION_LOST => LOST.into(),
        FX_OP_UNSUPPORTED => "The server does not support that.".into(),
        _ => {
            let msg = clean(msg);
            if msg.is_empty() || msg.eq_ignore_ascii_case("failure") {
                "The server refused, without saying why.".into()
            } else {
                format!("The server refused: {msg}.")
            }
        }
    }
}

fn status(r: &Reply) -> Result<(), String> {
    if r.kind != FXP_STATUS {
        return Err(bad_reply());
    }
    let mut i = In::new(&r.body);
    let code = i.u32()?;
    let msg = i.string().unwrap_or_default();
    if code == FX_OK {
        Ok(())
    } else {
        Err(describe(code, &msg))
    }
}

fn is_eof(r: &Reply) -> bool {
    r.kind == FXP_STATUS && In::new(&r.body).u32().ok() == Some(FX_EOF)
}

fn handle_of(r: Reply) -> Result<Vec<u8>, String> {
    match r.kind {
        FXP_HANDLE => Ok(In::new(&r.body).bytes()?.to_vec()),
        _ => Err(status(&r).err().unwrap_or_else(bad_reply)),
    }
}

// ---------- client ----------

pub struct Sftp {
    writer: Mutex<Box<dyn Write + Send>>,
    pending: Arc<Mutex<HashMap<u32, mpsc::Sender<Reply>>>>,
    next_id: AtomicU32,
    alive: Arc<AtomicBool>,
}

impl Sftp {
    /// Say hello and wait for the server's version. This is the moment ssh
    /// finishes connecting and signing in, so it can take as long as that
    /// does; it fails when ssh exits instead.
    pub fn connect(mut reader: Box<dyn Read + Send>, mut writer: Box<dyn Write + Send>) -> Result<Self, String> {
        let mut init = vec![0, 0, 0, 5, FXP_INIT];
        init.extend_from_slice(&3u32.to_be_bytes());
        writer.write_all(&init).and_then(|_| writer.flush()).map_err(|_| LOST.to_string())?;
        let (kind, body) = read_packet(&mut reader).ok().flatten().ok_or_else(|| LOST.to_string())?;
        if kind != FXP_VERSION {
            return Err(bad_reply());
        }
        let version = In::new(&body).u32()?;
        if version < 3 {
            return Err(format!("The server speaks SFTP version {version}; Kelyfos needs 3 or later."));
        }

        let pending: Arc<Mutex<HashMap<u32, mpsc::Sender<Reply>>>> = Arc::default();
        let alive = Arc::new(AtomicBool::new(true));
        {
            let pending = pending.clone();
            let alive = alive.clone();
            std::thread::spawn(move || {
                while let Ok(Some((kind, body))) = read_packet(&mut reader) {
                    if body.len() < 4 {
                        continue;
                    }
                    let id = u32::from_be_bytes(body[..4].try_into().unwrap());
                    let waiting = pending.lock().unwrap().remove(&id);
                    if let Some(tx) = waiting {
                        let _ = tx.send(Reply { kind, body: body[4..].to_vec() });
                    }
                }
                // Dropping every sender wakes every waiter with "closed".
                alive.store(false, Ordering::SeqCst);
                pending.lock().unwrap().clear();
            });
        }
        Ok(Sftp { writer: Mutex::new(writer), pending, next_id: AtomicU32::new(1), alive })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn send(&self, kind: u8, build: impl FnOnce(Out) -> Out) -> Result<mpsc::Receiver<Reply>, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        // Checked after registering: the reader clears the table as it dies,
        // and a request slipped in after that would otherwise wait it out.
        if !self.is_alive() {
            self.pending.lock().unwrap().remove(&id);
            return Err(LOST.into());
        }
        let packet = build(Out::new(kind, id)).finish();
        let mut w = self.writer.lock().unwrap();
        if w.write_all(&packet).and_then(|_| w.flush()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(LOST.into());
        }
        Ok(rx)
    }

    fn wait(rx: mpsc::Receiver<Reply>) -> Result<Reply, String> {
        rx.recv_timeout(REPLY_TIMEOUT).map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => "The server stopped answering.".to_string(),
            mpsc::RecvTimeoutError::Disconnected => LOST.to_string(),
        })
    }

    fn request(&self, kind: u8, build: impl FnOnce(Out) -> Out) -> Result<Reply, String> {
        Self::wait(self.send(kind, build)?)
    }

    /// The absolute form of a path; "." is the folder the session starts in.
    pub fn realpath(&self, path: &str) -> Result<String, String> {
        let r = self.request(FXP_REALPATH, |p| p.str(path))?;
        if r.kind != FXP_NAME {
            return Err(status(&r).err().unwrap_or_else(bad_reply));
        }
        let mut i = In::new(&r.body);
        if i.u32()? < 1 {
            return Err(bad_reply());
        }
        i.string()
    }

    pub fn stat(&self, path: &str) -> Result<Attrs, String> {
        let r = self.request(FXP_STAT, |p| p.str(path))?;
        if r.kind != FXP_ATTRS {
            return Err(status(&r).err().unwrap_or_else(bad_reply));
        }
        Attrs::read(&mut In::new(&r.body))
    }

    /// A folder's entries, without "." and "..", and whether the listing was
    /// cut at MAX_ENTRIES.
    pub fn read_dir(&self, path: &str) -> Result<(Vec<Entry>, bool), String> {
        let handle = handle_of(self.request(FXP_OPENDIR, |p| p.str(path))?)?;
        let mut out = Vec::new();
        let result = loop {
            let r = match self.request(FXP_READDIR, |p| p.bytes(&handle)) {
                Ok(r) => r,
                Err(e) => break Err(e),
            };
            if is_eof(&r) {
                break Ok(false);
            }
            if r.kind != FXP_NAME {
                break Err(status(&r).err().unwrap_or_else(bad_reply));
            }
            let mut i = In::new(&r.body);
            let parsed = (|| -> Result<(), String> {
                let count = i.u32()?;
                for _ in 0..count {
                    let name = i.string()?;
                    i.bytes()?; // the server's `ls -l` line, unused
                    let attrs = Attrs::read(&mut i)?;
                    if name != "." && name != ".." {
                        out.push(Entry { name, attrs });
                    }
                }
                Ok(())
            })();
            if let Err(e) = parsed {
                break Err(e);
            }
            if out.len() >= MAX_ENTRIES {
                out.truncate(MAX_ENTRIES);
                break Ok(true);
            }
        };
        let _ = self.close(&handle);
        result.map(|truncated| (out, truncated))
    }

    pub fn mkdir(&self, path: &str) -> Result<(), String> {
        status(&self.request(FXP_MKDIR, |p| p.str(path).no_attrs())?)
    }

    pub fn rmdir(&self, path: &str) -> Result<(), String> {
        status(&self.request(FXP_RMDIR, |p| p.str(path))?)
    }

    pub fn remove(&self, path: &str) -> Result<(), String> {
        status(&self.request(FXP_REMOVE, |p| p.str(path))?)
    }

    /// Version 3 rename: refused when the new name already exists.
    pub fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        status(&self.request(FXP_RENAME, |p| p.str(from).str(to))?)
    }

    pub fn close(&self, handle: &[u8]) -> Result<(), String> {
        status(&self.request(FXP_CLOSE, |p| p.bytes(handle))?)
    }

    fn open(&self, path: &str, flags: u32) -> Result<Vec<u8>, String> {
        handle_of(self.request(FXP_OPEN, |p| p.str(path).u32(flags).no_attrs())?)
    }

    /// Open a file for writing, created or emptied.
    pub fn create(&self, path: &str) -> Result<Vec<u8>, String> {
        self.open(path, PF_WRITE | PF_CREAT | PF_TRUNC)
    }

    /// Copy a remote file into `out`, `progress` told the bytes so far.
    ///
    /// Reads go out IN_FLIGHT at a time and each lands at its own offset, so
    /// replies may come back in any order. A short read (allowed, if rare) is
    /// asked for again from where it stopped, and the file ends at the first
    /// end-of-file reply rather than at a size read beforehand, which a file
    /// still being written would get wrong.
    pub fn download<W: Write + Seek>(
        &self,
        path: &str,
        out: &mut W,
        cancel: &AtomicBool,
        mut progress: impl FnMut(u64),
    ) -> Result<u64, String> {
        let handle = self.open(path, PF_READ)?;
        let result = (|| {
            let mut queue: VecDeque<(u64, usize, mpsc::Receiver<Reply>)> = VecDeque::new();
            let mut again: Vec<(u64, usize)> = Vec::new();
            let mut next = 0u64;
            let mut eof = false;
            let mut done = 0u64;
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err(CANCELLED.to_string());
                }
                while queue.len() < IN_FLIGHT {
                    let (offset, len) = match again.pop() {
                        Some(gap) => gap,
                        None if !eof => {
                            next += CHUNK as u64;
                            (next - CHUNK as u64, CHUNK)
                        }
                        None => break,
                    };
                    let rx = self.send(FXP_READ, |p| p.bytes(&handle).u64(offset).u32(len as u32))?;
                    queue.push_back((offset, len, rx));
                }
                let Some((offset, len, rx)) = queue.pop_front() else { break };
                let r = Self::wait(rx)?;
                if is_eof(&r) {
                    eof = true;
                    continue;
                }
                if r.kind != FXP_DATA {
                    return Err(status(&r).err().unwrap_or_else(bad_reply));
                }
                let data = In::new(&r.body).bytes()?;
                if data.len() > len {
                    return Err(bad_reply());
                }
                if data.is_empty() {
                    eof = true;
                    continue;
                }
                out.seek(SeekFrom::Start(offset))
                    .and_then(|_| out.write_all(data))
                    .map_err(|e| format!("Could not write the file here: {e}."))?;
                done += data.len() as u64;
                progress(done);
                if data.len() < len {
                    again.push((offset + data.len() as u64, len - data.len()));
                }
            }
            Ok(done)
        })();
        let _ = self.close(&handle);
        result
    }

    /// Write `data` at `offset` of an open file, IN_FLIGHT pieces at a time,
    /// returning once the server has confirmed every one.
    pub fn write_at(&self, handle: &[u8], offset: u64, data: &[u8]) -> Result<(), String> {
        let mut queue = VecDeque::new();
        let mut at = 0usize;
        while at < data.len() || !queue.is_empty() {
            while at < data.len() && queue.len() < IN_FLIGHT {
                let end = (at + CHUNK).min(data.len());
                let piece = &data[at..end];
                let rx = self.send(FXP_WRITE, |p| p.bytes(handle).u64(offset + at as u64).bytes(piece))?;
                queue.push_back(rx);
                at = end;
            }
            if let Some(rx) = queue.pop_front() {
                status(&Self::wait(rx)?)?;
            }
        }
        Ok(())
    }

    /// Copy everything `input` has into an open file, `progress` told the
    /// bytes the server has confirmed.
    ///
    /// The window stays full for the whole file rather than draining every
    /// call, as `write_at` does: a local file is read here, so nothing paces
    /// the writes but the server's replies, and with 32 × 32 KiB in flight a
    /// link with 50 ms of latency still moves about 20 MB/s.
    pub fn upload<R: Read>(
        &self,
        handle: &[u8],
        input: &mut R,
        cancel: &AtomicBool,
        mut progress: impl FnMut(u64),
    ) -> Result<u64, String> {
        let mut queue: VecDeque<(usize, mpsc::Receiver<Reply>)> = VecDeque::new();
        let mut buf = vec![0u8; CHUNK];
        let mut offset = 0u64;
        let mut done = 0u64;
        let mut eof = false;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.to_string());
            }
            while !eof && queue.len() < IN_FLIGHT {
                let n = read_full(input, &mut buf).map_err(|e| format!("Could not read the file here: {e}."))?;
                if n == 0 {
                    eof = true;
                    break;
                }
                let piece = &buf[..n];
                let rx = self.send(FXP_WRITE, |p| p.bytes(handle).u64(offset).bytes(piece))?;
                queue.push_back((n, rx));
                offset += n as u64;
            }
            let Some((n, rx)) = queue.pop_front() else { break };
            status(&Self::wait(rx)?)?;
            done += n as u64;
            progress(done);
        }
        Ok(done)
    }
}

/// Fill `buf` unless the input ends first; 0 only at the end.
fn read_full<R: Read>(input: &mut R, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match input.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

/// `dir` and `name` joined the way the server's paths are, with "/".
pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// OpenSSH's own server for the protocol, run directly on pipes: the same
    /// thing `ssh -s sftp` reaches on a host, minus the network.
    fn server() -> Option<std::process::Command> {
        let candidates = [
            r"C:\Windows\System32\OpenSSH\sftp-server.exe",
            "/usr/lib/openssh/sftp-server",
            "/usr/libexec/sftp-server",
            "/usr/lib/ssh/sftp-server",
            "/usr/libexec/openssh/sftp-server",
        ];
        candidates
            .iter()
            .find(|p| std::path::Path::new(p).exists())
            .map(std::process::Command::new)
    }

    /// The client, the server process, and the lock that keeps other tests'
    /// children apart from this one (process::TEST_CHILDREN).
    pub(crate) fn connect() -> Option<(Sftp, std::process::Child, std::sync::MutexGuard<'static, ()>)> {
        let mut cmd = server()?;
        let guard = crate::modules::process::TEST_CHILDREN.lock().unwrap_or_else(|e| e.into_inner());
        let mut child = cmd
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok()?;
        let reader = Box::new(child.stdout.take().unwrap());
        let writer = Box::new(child.stdin.take().unwrap());
        Some((Sftp::connect(reader, writer).expect("handshake"), child, guard))
    }

    /// A path the server understands for a local folder: forward slashes, and
    /// on Windows a leading slash before the drive, as Win32-OpenSSH expects.
    pub(crate) fn remote(p: &std::path::Path) -> String {
        let s = p.to_string_lossy().replace('\\', "/");
        if cfg!(windows) {
            format!("/{s}")
        } else {
            s
        }
    }

    #[test]
    fn lists_creates_renames_and_deletes() {
        let Some((sftp, mut child, _children)) = connect() else {
            eprintln!("no sftp-server here; skipped");
            return;
        };
        let dir = tempdir("list");
        let base = remote(&dir);
        std::fs::write(dir.join("a.txt"), b"hello").unwrap();
        sftp.mkdir(&join(&base, "sub")).unwrap();

        let (entries, truncated) = sftp.read_dir(&base).unwrap();
        assert!(!truncated);
        let mut names: Vec<_> = entries.iter().map(|e| (e.name.clone(), e.attrs.is_dir())).collect();
        names.sort();
        assert_eq!(names, vec![("a.txt".into(), false), ("sub".into(), true)]);
        assert_eq!(entries.iter().find(|e| e.name == "a.txt").unwrap().attrs.size, Some(5));

        sftp.rename(&join(&base, "a.txt"), &join(&base, "b.txt")).unwrap();
        assert!(dir.join("b.txt").exists());
        assert!(sftp.stat(&join(&base, "a.txt")).is_err());
        sftp.remove(&join(&base, "b.txt")).unwrap();
        sftp.rmdir(&join(&base, "sub")).unwrap();
        assert!(sftp.read_dir(&base).unwrap().0.is_empty());
        assert_eq!(sftp.stat(&join(&base, "nope")).unwrap_err(), "No such file or folder.");

        let _ = child.kill();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_goes_up_and_comes_back_the_same() {
        let Some((sftp, mut child, _children)) = connect() else {
            eprintln!("no sftp-server here; skipped");
            return;
        };
        let dir = tempdir("transfer");
        let base = remote(&dir);
        // Not a multiple of CHUNK, and bigger than one window of requests.
        let data: Vec<u8> = (0..(CHUNK * IN_FLIGHT * 2 + 12_345)).map(|i| (i * 31 % 251) as u8).collect();

        let handle = sftp.create(&join(&base, "big.bin")).unwrap();
        // Two calls, as the upload's chunks arrive.
        let half = data.len() / 2;
        sftp.write_at(&handle, 0, &data[..half]).unwrap();
        sftp.write_at(&handle, half as u64, &data[half..]).unwrap();
        sftp.close(&handle).unwrap();
        assert_eq!(std::fs::read(dir.join("big.bin")).unwrap(), data);

        let mut out = std::io::Cursor::new(Vec::new());
        let mut last = 0;
        let n = sftp
            .download(&join(&base, "big.bin"), &mut out, &AtomicBool::new(false), |d| last = d)
            .unwrap();
        assert_eq!(n as usize, data.len());
        assert_eq!(last as usize, data.len());
        assert_eq!(out.into_inner(), data);

        // An empty file is a file too.
        std::fs::write(dir.join("empty"), b"").unwrap();
        let mut out = std::io::Cursor::new(Vec::new());
        assert_eq!(sftp.download(&join(&base, "empty"), &mut out, &AtomicBool::new(false), |_| {}).unwrap(), 0);

        // The streaming upload, from a reader, lands the same bytes.
        let handle = sftp.create(&join(&base, "streamed.bin")).unwrap();
        let mut last = 0;
        let n = sftp
            .upload(&handle, &mut std::io::Cursor::new(&data), &AtomicBool::new(false), |d| last = d)
            .unwrap();
        sftp.close(&handle).unwrap();
        assert_eq!((n as usize, last as usize), (data.len(), data.len()));
        assert_eq!(std::fs::read(dir.join("streamed.bin")).unwrap(), data);

        let cancelled = sftp.download(&join(&base, "big.bin"), &mut std::io::Cursor::new(Vec::new()), &AtomicBool::new(true), |_| {});
        assert_eq!(cancelled.unwrap_err(), CANCELLED);
        // The session is still usable after a cancelled transfer.
        assert!(sftp.stat(&join(&base, "big.bin")).is_ok());

        let _ = child.kill();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_closed_stream_fails_cleanly() {
        let Some((sftp, mut child, _children)) = connect() else {
            eprintln!("no sftp-server here; skipped");
            return;
        };
        let _ = child.kill();
        let _ = child.wait();
        // Either the write fails or the reader notices; both say the same.
        let err = sftp.realpath(".").unwrap_err();
        assert_eq!(err, LOST);
        for _ in 0..50 {
            if !sftp.is_alive() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!sftp.is_alive());
    }

    pub(crate) fn tempdir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("kelyfos-sftp-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn joins_like_the_server() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/home/deploy", "app"), "/home/deploy/app");
    }
}
