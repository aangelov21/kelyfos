pub mod agent;
pub mod backup;
pub mod endpoint;
pub mod fonts;
pub mod host_secrets;
pub mod known_hosts;
pub mod menu;
pub mod mods;
pub mod models;
pub mod process;
pub mod pty;
pub mod putty;
pub mod remote_files;
pub mod shell_integration;
pub mod space_files;
pub mod ssh_config;
pub mod ssh_keys;
pub mod startup;
pub mod storage;
pub mod sync;
pub mod variables;
pub mod workspace;

// Architecture placeholder, no implementation yet. Agent state itself now lives
// in `agent`, which reads Claude Code rather than hosting an agent of its own.
pub mod mcp;

/// Run blocking work (spawning a process, reading and parsing a file) on the
/// runtime's blocking pool. An `async` command runs on one of the runtime's few
/// worker threads, the same ones the IPC itself is served from; a `git` or a
/// transcript parse held one of them for its whole length, every five seconds
/// per visible stats bar. `None` only if the work panicked.
pub async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(work).await.ok()
}
