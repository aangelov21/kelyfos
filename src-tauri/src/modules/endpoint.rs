//! Local request/response endpoints between the running app and the small
//! helper modes of the same binary (`kelyfos --mcp`, `kelyfos` as ssh's
//! askpass): one JSON line in, one line out, then the connection closes.
//!
//! A named pipe on Windows, a unix socket in the data folder elsewhere, both
//! reachable only by this user. Each endpoint is created first-instance-only,
//! so a second Kelyfos cannot quietly take half of the requests.
//!
//! The hooks bridge (agent/hooks.rs) predates this and keeps its own
//! transport: it is one-way, and its far end is a shell script, not this
//! binary.

use std::future::Future;

use tauri::AppHandle;

/// Largest request line read from a client.
const MAX_REQUEST: u64 = 64 * 1024;
/// How long a client has to send its request once connected. The answer
/// itself may take as long as the handler needs (a person typing a password).
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[cfg(windows)]
pub fn path(name: &str) -> String {
    let user: String = std::env::var("USERNAME")
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if user.is_empty() {
        format!(r"\\.\pipe\kelyfos-{name}")
    } else {
        format!(r"\\.\pipe\kelyfos-{name}-{user}")
    }
}

#[cfg(unix)]
pub fn path(name: &str) -> String {
    dirs::data_dir()
        .map(|d| d.join("kelyfos").join(format!("{name}.sock")))
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

#[cfg(not(any(unix, windows)))]
pub fn path(_name: &str) -> String {
    String::new()
}

/// One connection: read the request line, answer it, close.
async fn serve<S, F, Fut>(app: AppHandle, stream: S, handler: F)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    F: Fn(AppHandle, String) -> Fut,
    Fut: Future<Output = String>,
{
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let (read, mut write) = tokio::io::split(stream);
    let mut reader = BufReader::new(read.take(MAX_REQUEST));
    let mut line = String::new();
    match tokio::time::timeout(REQUEST_TIMEOUT, reader.read_line(&mut line)).await {
        Ok(Ok(n)) if n > 0 => {}
        _ => return,
    }
    let mut out = handler(app, line.trim().to_string()).await;
    out.push('\n');
    let _ = write.write_all(out.as_bytes()).await;
    let _ = write.flush().await;
}

/// Answer requests on `name` until the app exits.
#[cfg(windows)]
pub fn start<F, Fut>(app: AppHandle, name: &str, handler: F)
where
    F: Fn(AppHandle, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = String> + Send + 'static,
{
    use tokio::net::windows::named_pipe::ServerOptions;
    let pipe = path(name);
    tauri::async_runtime::spawn(async move {
        let mut server = match ServerOptions::new().first_pipe_instance(true).create(&pipe) {
            Ok(s) => s,
            Err(_) => return,
        };
        loop {
            let connected = server.connect().await;
            let stream = match ServerOptions::new().create(&pipe) {
                Ok(next) => std::mem::replace(&mut server, next),
                Err(_) => break,
            };
            if connected.is_ok() {
                tauri::async_runtime::spawn(serve(app.clone(), stream, handler.clone()));
            }
        }
    });
}

#[cfg(unix)]
pub fn start<F, Fut>(app: AppHandle, name: &str, handler: F)
where
    F: Fn(AppHandle, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = String> + Send + 'static,
{
    let sock = path(name);
    tauri::async_runtime::spawn(async move {
        let _ = std::fs::remove_file(&sock);
        let Ok(listener) = tokio::net::UnixListener::bind(&sock) else { return };
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o600));
        }
        while let Ok((stream, _)) = listener.accept().await {
            tauri::async_runtime::spawn(serve(app.clone(), stream, handler.clone()));
        }
    });
}

#[cfg(not(any(unix, windows)))]
pub fn start<F, Fut>(_app: AppHandle, _name: &str, _handler: F)
where
    F: Fn(AppHandle, String) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = String> + Send + 'static,
{
}

/// Why a request got no answer.
#[derive(Debug, PartialEq)]
pub enum AskError {
    /// No endpoint at all: the app is not running.
    NotRunning,
    /// Connected, but the answer never came.
    NoAnswer,
}

/// The client side, for the helper modes: send one line, wait for one line.
/// Blocking, and without a timeout of its own: the far end decides how long
/// an answer may take.
#[cfg(windows)]
pub fn ask(name: &str, line: &str) -> Result<String, AskError> {
    use std::io::{BufRead, BufReader, Write};
    // ERROR_PIPE_BUSY: the app is between two accepts, which lasts moments,
    // so that one is retried. Anything else (no pipe at all) means the app is
    // not running, and is said at once rather than after a wait.
    const PIPE_BUSY: i32 = 231;
    for _ in 0..20 {
        match std::fs::OpenOptions::new().read(true).write(true).open(path(name)) {
            Ok(mut pipe) => {
                let mut request = line.to_string();
                request.push('\n');
                pipe.write_all(request.as_bytes()).map_err(|_| AskError::NoAnswer)?;
                let mut out = String::new();
                BufReader::new(pipe).read_line(&mut out).map_err(|_| AskError::NoAnswer)?;
                return if out.is_empty() { Err(AskError::NoAnswer) } else { Ok(out) };
            }
            Err(e) if e.raw_os_error() == Some(PIPE_BUSY) => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err(_) => return Err(AskError::NotRunning),
        }
    }
    Err(AskError::NoAnswer)
}

#[cfg(unix)]
pub fn ask(name: &str, line: &str) -> Result<String, AskError> {
    use std::io::{BufRead, BufReader, Write};
    let mut sock = std::os::unix::net::UnixStream::connect(path(name)).map_err(|_| AskError::NotRunning)?;
    let mut request = line.to_string();
    request.push('\n');
    sock.write_all(request.as_bytes()).map_err(|_| AskError::NoAnswer)?;
    let mut out = String::new();
    BufReader::new(sock).read_line(&mut out).map_err(|_| AskError::NoAnswer)?;
    if out.is_empty() {
        Err(AskError::NoAnswer)
    } else {
        Ok(out)
    }
}

#[cfg(not(any(unix, windows)))]
pub fn ask(_name: &str, _line: &str) -> Result<String, AskError> {
    Err(AskError::NotRunning)
}
