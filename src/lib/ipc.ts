import { invoke, type Channel } from "@tauri-apps/api/core";
import type { PuttySession } from "./hostImport";
import type {
  KnownHostsFile,
  CopyResult,
  FileListing,
  AgentSnapshot,
  ClaudeHealth,
  ClaudeTestResult,
  Connection,
  DailyStats,
  ImportResult,
  Preset,
  SessionStats,
  Snippet,
  Team,
  ModInfo,
  GitStatus,
  DirEntry,
  SshConfigScan,
  TerminalDef,
  Variable,
  VariableScope,
  Workspace,
} from "./types";

export const ipc = {
  // Connections
  connectionsList: () => invoke<Connection[]>("connections_list"),
  connectionsSave: (connection: Connection) =>
    invoke<Connection>("connections_save", { connection }),
  connectionsDelete: (id: string) => invoke<void>("connections_delete", { id }),
  /** Hosts in ~/.ssh/config, read-only. A missing file is `found: false`. */
  sshConfigHosts: () => invoke<SshConfigScan>("ssh_config_hosts"),

  // Workspaces
  workspacesList: () => invoke<Workspace[]>("workspaces_list"),
  workspacesSave: (workspace: Workspace) =>
    invoke<Workspace>("workspaces_save", { workspace }),
  workspacesDelete: (id: string) => invoke<void>("workspaces_delete", { id }),
  workspaceDuplicate: (id: string) =>
    invoke<Workspace>("workspace_duplicate", { id }),
  workspaceExport: (id: string) => invoke<string>("workspace_export", { id }),
  workspaceImport: (jsonText: string) =>
    invoke<ImportResult>("workspace_import", { jsonText }),

  // Terminals
  terminalsList: (workspaceId: string) =>
    invoke<TerminalDef[]>("terminals_list", { workspaceId }),
  terminalsSave: (terminal: TerminalDef) =>
    invoke<TerminalDef>("terminals_save", { terminal }),
  terminalsDelete: (id: string) => invoke<void>("terminals_delete", { id }),

  // Presets
  presetsList: () => invoke<Preset[]>("presets_list"),
  presetsSave: (preset: Preset) => invoke<Preset>("presets_save", { preset }),
  presetsDelete: (id: string) => invoke<void>("presets_delete", { id }),

  // Snippets
  snippetsList: () => invoke<Snippet[]>("snippets_list"),
  snippetsSave: (snippet: Snippet) => invoke<Snippet>("snippets_save", { snippet }),
  snippetsDelete: (id: string) => invoke<void>("snippets_delete", { id }),

  // A space's folder, always by space id: the backend resolves every path
  // inside that folder and refuses anything that climbs out.
  spaceGitStatus: (spaceId: string) => invoke<GitStatus>("space_git_status", { spaceId }),
  spaceGitDiff: (spaceId: string, path: string, staged: boolean) =>
    invoke<string>("space_git_diff", { spaceId, path, staged }),
  spaceListDir: (spaceId: string, rel: string) => invoke<DirEntry[]>("space_list_dir", { spaceId, rel }),
  spaceOpenFile: (spaceId: string, rel: string) => invoke<void>("space_open_file", { spaceId, rel }),

  /** PuTTY's saved ssh sessions (Windows; empty elsewhere). */
  puttySessions: () => invoke<PuttySession[]>("putty_sessions"),
  knownHostsList: () => invoke<KnownHostsFile>("known_hosts_list"),
  /** Remove lines; each must still read as listed, or nothing is removed. */
  knownHostsRemove: (lines: { line: number; text: string }[]) => invoke<number>("known_hosts_remove", { lines }),
  /** Lines OpenSSH matches for a host, hashed names included (ssh-keygen -F). */
  knownHostsFind: (host: string, port: number) => invoke<number[]>("known_hosts_find", { host, port }),

  /** A host's Files tab: resolves once signed in, with the starting folder. */
  filesOpen: (sessionId: string, connectionId: string) => invoke<string>("remote_files_open", { sessionId, connectionId }),
  filesList: (sessionId: string, path: string) => invoke<FileListing>("remote_files_list", { sessionId, path }),
  filesMkdir: (sessionId: string, path: string) => invoke<void>("remote_files_mkdir", { sessionId, path }),
  filesRename: (sessionId: string, from: string, to: string) => invoke<void>("remote_files_rename", { sessionId, from, to }),
  filesDelete: (sessionId: string, path: string, isDir: boolean) => invoke<void>("remote_files_delete", { sessionId, path, isDir }),
  /** A file or folder here into a folder on the host. */
  filesPut: (sessionId: string, transferId: string, localPath: string, remoteDir: string) =>
    invoke<CopyResult>("remote_files_put", { sessionId, transferId, localPath, remoteDir }),
  /** A file or folder on the host into a folder here. */
  filesGet: (sessionId: string, transferId: string, remotePath: string, localDir: string) =>
    invoke<CopyResult>("remote_files_get", { sessionId, transferId, remotePath, localDir }),
  /** null is the home folder; "" the drives (Windows) or "/". */
  localList: (path: string | null) => invoke<FileListing>("local_files_list", { path }),
  localMkdir: (path: string) => invoke<void>("local_files_mkdir", { path }),
  filesUploadBegin: (sessionId: string, transferId: string, remotePath: string) =>
    invoke<void>("remote_files_upload_begin", { sessionId, transferId, remotePath }),
  /** Raw bytes, not JSON: the transfer id rides in a header. */
  filesUploadChunk: (transferId: string, bytes: Uint8Array) =>
    invoke<void>("remote_files_upload_chunk", bytes, { headers: { "transfer-id": transferId } }),
  filesUploadEnd: (transferId: string) => invoke<void>("remote_files_upload_end", { transferId }),
  filesCancel: (transferId: string) => invoke<void>("remote_files_cancel", { transferId }),
  filesClose: (sessionId: string) => invoke<void>("remote_files_close", { sessionId }),
  filesAnswer: (promptId: string, answer: string | null) => invoke<void>("remote_files_answer", { promptId, answer }),

  /** A new ed25519 key in ~/.ssh, for "Make a key for me". */
  sshGenerateKey: (host: string) =>
    invoke<{ privatePath: string; publicKey: string }>("ssh_generate_key", { host }),

  // Sync: the passphrase goes to the keychain and never comes back.
  syncNow: (folder: string) =>
    invoke<{ received: number; wrote: boolean; hosts: number; snippets: number }>("sync_now", { folder }),
  syncSetPassphrase: (passphrase: string) => invoke<void>("sync_set_passphrase", { passphrase }),
  syncForgetPassphrase: () => invoke<void>("sync_forget_passphrase"),
  syncHasPassphrase: () => invoke<boolean>("sync_has_passphrase"),

  // Saved host passwords: written to the keychain, never read back here.
  hostPasswordSet: (connectionId: string, password: string) =>
    invoke<void>("host_password_set", { connectionId, password }),
  hostPasswordForget: (connectionId: string) => invoke<void>("host_password_forget", { connectionId }),
  hostPasswordSaved: (connectionIds: string[]) => invoke<string[]>("host_password_saved", { connectionIds }),

  modsList: () => invoke<ModInfo[]>("mods_list"),
  /** A mod's script ("main") or stylesheet ("style"), as its manifest names it. */
  modRead: (id: string, which: "main" | "style") => invoke<string>("mod_read", { id, which }),
  modsOpenFolder: () => invoke<void>("mods_open_folder"),

  teamsList: () => invoke<Team[]>("teams_list"),
  teamsSave: (team: Team) => invoke<Team>("teams_save", { team }),
  teamsDelete: (id: string) => invoke<void>("teams_delete", { id }),
  /** The last thing an agent said, read from its transcript. */
  claudeLastMessage: (path: string) => invoke<string | null>("claude_last_message", { path }),
  /** Snapshots a preset's variables onto a newly created terminal. */
  presetCopyVariables: (presetId: string, terminalId: string) =>
    invoke<void>("preset_copy_variables", { presetId, terminalId }),

  // Variables
  variablesList: (scope: VariableScope, ownerId: string | null) =>
    invoke<Variable[]>("variables_list", { scope, ownerId }),
  variablesSet: (variable: Variable) =>
    invoke<Variable>("variables_set", { variable }),
  variablesDelete: (id: string) => invoke<void>("variables_delete", { id }),
  variablesResolve: (workspaceId: string | null, terminalId: string | null) =>
    invoke<Record<string, string>>("variables_resolve", {
      workspaceId,
      terminalId,
    }),

  // Settings & app state
  settingsGetAll: () => invoke<Record<string, unknown>>("settings_get_all"),
  settingsSet: (key: string, value: unknown) =>
    invoke<void>("settings_set", { key, value }),
  stateGet: <T>(key: string) => invoke<T | null>("state_get", { key }),
  stateSet: (key: string, value: unknown) =>
    invoke<void>("state_set", { key, value }),

  // Local PTY — the primary session backend. A saved connection runs the
  // OpenSSH `ssh` client as the PTY's process; there is no in-process SSH.
  ptyOpen: (
    terminalId: string,
    connectionId: string | null,
    workspaceId: string | null,
    shell: string | null,
    cwd: string | null,
    cols: number,
    rows: number,
    /** Receives this session's output as raw bytes, in order. */
    onData: Channel<ArrayBuffer>,
    /** Typed once the session is ready, for this open only: a snippet run on
     *  a target host. A reconnect passes nothing and so runs nothing. */
    runOnce: string | null = null
  ) =>
    invoke<void>("pty_open", {
      terminalId,
      connectionId,
      workspaceId,
      shell,
      cwd,
      cols,
      rows,
      onData,
      runOnce,
    }),
  ptyWrite: (terminalId: string, data: string) =>
    invoke<void>("pty_write", { terminalId, data }),
  ptyResize: (terminalId: string, cols: number, rows: number) =>
    invoke<void>("pty_resize", { terminalId, cols, rows }),
  ptyClose: (terminalId: string) => invoke<void>("pty_close", { terminalId }),
  /** Flow control: stop reading this terminal's PTY until `ptyResume`. */
  ptyPause: (terminalId: string) => invoke<void>("pty_pause", { terminalId }),
  ptyResume: (terminalId: string) => invoke<void>("pty_resume", { terminalId }),
  /** Working directory of a live terminal, or null if it can't be read. */
  /** The top folder of the git repository a directory is in, if any. */
  gitRepoRoot: (cwd: string) => invoke<string | null>("git_repo_root", { cwd }),
  ptyCwd: (terminalId: string) =>
    invoke<string | null>("pty_cwd", { terminalId }),
  shellsList: () => invoke<string[]>("shells_list"),
  /** The shell a terminal runs when none is set (COMSPEC or $SHELL). */
  shellDefault: () => invoke<string>("shell_default"),
  fontsList: () =>
    invoke<{ monospace: string[]; all: string[] }>("fonts_list"),

  /** Database snapshot taken before an update, so a bad release can be undone.
   *  `VACUUM INTO` on the backend, so the file stands alone — no -wal/-shm
   *  sidecars to keep with it. Not user-facing; the JSON export is. */
  backupCreate: (label: string | null) =>
    invoke<string>("backup_create", { label }),

  // Claude Code integration. Every one of these is safe to call on a machine
  // without Claude installed — they report its absence rather than failing.
  claudeHealth: () => invoke<ClaudeHealth>("claude_health"),
  /** Installs the hooks in ~/.claude/settings.json. User-initiated only. */
  claudeConnect: () => invoke<void>("claude_connect"),
  /** Whether Claude Code has Kelyfos's MCP server (agents talk to each other). */
  mcpStatus: () => invoke<boolean>("mcp_status"),
  mcpConnect: () => invoke<void>("mcp_connect"),
  mcpDisconnect: () => invoke<void>("mcp_disconnect"),
  claudeDisconnect: () => invoke<void>("claude_disconnect"),
  /** Writes the Kelyfos theme file into ~/.claude/themes. Never selects it —
   *  the user does that with /theme inside Claude. */
  claudeThemeInstall: () => invoke<void>("claude_theme_install"),
  claudeThemeRemove: () => invoke<void>("claude_theme_remove"),
  claudeStates: () => invoke<AgentSnapshot[]>("claude_states"),
  /** Runs the hook script for real and reports whether it reached the app. */
  claudeTest: () => invoke<ClaudeTestResult>("claude_test"),
  claudeSessions: (cwd: string, limit?: number) =>
    invoke<SessionStats[]>("claude_sessions", { cwd, limit: limit ?? null }),
  /** Full stats for one transcript. Parsed incrementally on the backend, so
   *  polling this every few seconds costs only the bytes newly appended. */
  claudeSessionStats: (path: string) =>
    invoke<SessionStats | null>("claude_session_stats", { path }),
  /** Current branch of the repo a directory sits in, read from git itself. */
  gitBranch: (cwd: string) => invoke<string | null>("git_branch", { cwd }),
  claudeDailyStats: (days?: number) =>
    invoke<DailyStats | null>("claude_daily_stats", { days: days ?? null }),
};
