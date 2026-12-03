export type AuthMethod = "password" | "key";

export interface Connection {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  description: string;
  icon: string;
  /** @deprecated Records no longer carry a colour — tags do. The column stays
   *  so the backend keeps round-tripping saved rows unchanged. */
  color: string;
  tags: string[];
  folder: string;
  authMethod: AuthMethod;
  /** Path to a private key, passed to `ssh -i`. */
  keyPath: string | null;
  /** Another saved host to connect through (`ssh -J`); null connects directly. */
  jumpHostId: string | null;
  /** Ports carried over the connection while it is open. */
  forwards: PortForward[];
  /** Typed after login each time this host opens (see Connection in models.rs). */
  startupTasks: StartupTask[];
  createdAt: string;
  updatedAt: string;
}

/** One concrete `Host` from ~/.ssh/config (see modules/ssh_config). */
export interface SshConfigHost {
  /** The Host alias, which an import saves as the address. */
  alias: string;
  hostName: string | null;
  user: string | null;
  port: number | null;
}

export interface SshConfigScan {
  path: string;
  found: boolean;
  hosts: SshConfigHost[];
  /** The account ssh logs in as when a host sets no User. */
  localUser: string | null;
}

/** `-L` local, `-R` remote, `-D` a SOCKS proxy (see models.rs ForwardKind). */
export type ForwardKind = "local" | "remote" | "dynamic";

export interface PortForward {
  kind: ForwardKind;
  listenPort: number;
  /** Unused for "dynamic". */
  targetHost: string;
  targetPort: number;
}

export type WorkspaceKind = "space" | "hosts";

export interface Workspace {
  id: string;
  name: string;
  description: string;
  icon: string;
  tags: string[];
  layout: unknown; // FlexLayout model JSON
  /** "space": a project, with its own folder, tabs and agents. "hosts": the
   *  one area ssh sessions open in, shown in hosts mode. */
  kind: WorkspaceKind;
  /** A space's project folder; empty for none. */
  folder: string;
  createdAt: string;
  updatedAt: string;
}

export type StartupTask =
  | { type: "wait_for_prompt" }
  | { type: "command"; value: string }
  | { type: "wait"; milliseconds: number };

export interface TerminalDef {
  id: string;
  workspaceId: string;
  connectionId: string | null;
  title: string;
  startupTasks: StartupTask[];
  sortOrder: number;
  /** Per-terminal shell override; empty falls back to the global setting. */
  shell: string;
}

/**
 * A reusable recipe for a terminal. Opening one copies its connection, shell,
 * startup tasks and variables into a new terminal, which is independent from
 * then on — editing a preset never changes terminals already open.
 */
/** A saved command (see models.rs Snippet). Pasted on request, run only when asked. */
/** A mod found in the mods folder; see modules/mods. */
export interface ModInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  hasScript: boolean;
  hasStyle: boolean;
  permissions: string[];
  /** Why it cannot be used; null when it can. */
  error: string | null;
}

/** One changed path in a space's repository (git status --porcelain). */
export interface GitChange {
  path: string;
  /** Staged status letter, " " for none, "?" for untracked. */
  index: string;
  /** Working-tree status letter. */
  worktree: string;
}

export interface GitStatus {
  /** null when the folder is not a git repository. */
  branch: string | null;
  changes: GitChange[];
  truncated: boolean;
}

/** One key in ~/.ssh/known_hosts (modules/known_hosts). */
export interface KnownHost {
  line: number;
  text: string;
  hosts: string[];
  hashed: boolean;
  marker: string | null;
  keyType: string;
  fingerprint: string;
}

export interface KnownHostsFile {
  path: string;
  exists: boolean;
  entries: KnownHost[];
  skipped: number;
}

/** A file or folder on a host, from the Files panel (modules/remote_files). */
/** One row on either side of the Files tab (modules/remote_files). */
export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  /** Dot files, and on Windows files marked hidden. */
  hidden: boolean;
  size: number | null;
  /** Seconds since 1970. */
  modified: number | null;
}

export interface FileListing {
  path: string;
  /** Where "up" goes; null at the top. "" on Windows is the list of drives. */
  parent: string | null;
  entries: FileEntry[];
  truncated: boolean;
}

/** What a copy between this computer and a host did. */
export interface CopyResult {
  bytes: number;
  files: number;
  /** Paths left out (links to folders, names this side cannot use), the
   *  first few of `skippedCount`. */
  skipped: string[];
  skippedCount: number;
}

/** One of ssh's questions during a Files session (askpass.rs). */
export interface FilesPrompt {
  sessionId: string;
  promptId: string;
  text: string;
  kind: "secret" | "confirm" | "info";
}

export interface DirEntry {
  name: string;
  isDir: boolean;
}

/** Agents working on one task together; see Team in models.rs. */
export interface Team {
  id: string;
  name: string;
  members: TeamMember[];
  rules: TeamRule[];
  /** Forwards allowed after each message from the user. */
  maxRounds: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMember {
  /** The terminal the agent runs in. */
  terminalId: string;
  role: string;
}

/** When `from` finishes, its last answer is sent to `to`. */
export interface TeamRule {
  from: string;
  to: string;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  description: string;
  tags: string[];
  /** Saved hosts it can be run on: each gets a new tab that connects and runs
   *  the command once the server is ready. */
  targets: string[];
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface Preset {
  id: string;
  name: string;
  description: string;
  connectionId: string | null;
  startupTasks: StartupTask[];
  /** Shell override; empty falls back to the global setting. */
  shell: string;
  /** @deprecated See Connection.color. */
  color: string;
  tags: string[];
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export type VariableScope = "global" | "workspace" | "terminal" | "preset";

export interface Variable {
  id: string;
  scope: VariableScope;
  ownerId: string | null;
  key: string;
  value: string;
}

export type TerminalStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "busy"
  | "disconnected"
  | "error"
  /** Claude Code is working. */
  | "ai_running"
  /** Claude Code is blocked on the user — a permission prompt or a question. */
  | "ai_waiting"
  /** Claude Code finished a run the user has not looked at yet. */
  | "ai_done"
  /** Printed something while nobody was looking at it. */
  | "activity";

/** What Claude Code is doing inside one terminal, as reported by its hooks. */
export type AgentPhase = "idle" | "running" | "waiting";

export interface AgentSnapshot {
  terminalId: string;
  /** A claude process is running here. Detected without any configuration. */
  present: boolean;
  phase: AgentPhase;
  sessionId: string | null;
  transcriptPath: string | null;
  cwd: string | null;
  /** Tool currently running, when one is. */
  tool: string | null;
  lastToolError: boolean;
}

/** Each link in the Claude bridge, reported separately: a break anywhere in the
 *  chain otherwise looks exactly like "Claude is idle". */
export interface ClaudeHealth {
  installed: boolean;
  version: string | null;
  connected: boolean;
  /** Some hooks present but not all — usually a hand-edited settings.json. */
  partial: boolean;
  shimInstalled: boolean;
  socketListening: boolean;
  settingsPath: string | null;
  shimPath: string | null;
  /** Epoch ms of the last hook event; null means the hooks have never fired. */
  lastEventAt: number | null;
  /** Claude's own theme setting ("dark", "custom:kelyfos-theme", …). Null when
   *  unset — Claude's default, which does not follow the terminal palette. */
  theme: string | null;
  /** The Kelyfos theme file exists in ~/.claude/themes and is current. Whether
   *  it is *selected* is `theme`. */
  themeInstalled: boolean;
}

export interface ClaudeTestResult {
  ok: boolean;
  message: string;
}

export interface FileEdits {
  path: string;
  edits: number;
}

export interface ToolUse {
  name: string;
  count: number;
}

/** Everything derivable from one Claude transcript. Wide on purpose — the
 *  display picks from it; the reader never has to be changed to add a number. */
export interface SessionStats {
  id: string;
  path: string;
  sizeBytes: number;

  startedAt: number | null;
  updatedAt: number | null;
  /** Wall clock since the first message, idle time included. */
  elapsedMs: number | null;
  /** Sum of Claude's reported turn durations: time actually spent working. */
  workingMs: number;
  turns: number;
  longestTurnMs: number;

  /** Things the user actually said. Far fewer than `userMessages`, which counts
   *  every line of role "user" — tool results included. */
  prompts: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolErrors: number;
  topTools: ToolUse[];
  endTurns: number;
  toolUseStops: number;
  sidechainMessages: number;
  compactions: number;

  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;

  linesAdded: number;
  linesRemoved: number;
  filesTouched: number;
  topFiles: FileEdits[];
  userModifiedAfterEdit: number;
  interruptedCommands: number;

  models: string[];
  claudeVersion: string | null;
  cwd: string | null;
  /** Often the literal "HEAD"; prefer the branch read from git itself. */
  transcriptGitBranch: string | null;
  customTitle: string | null;
  firstPrompt: string | null;
}

export interface DailyActivity {
  date: string;
  messageCount: number;
  sessionCount: number;
  toolCallCount: number;
}

export interface DailyStats {
  /** Claude recomputes this cache itself, so today may be missing. */
  lastComputedDate: string | null;
  days: DailyActivity[];
}

export interface ImportResult {
  workspace: Workspace;
}
