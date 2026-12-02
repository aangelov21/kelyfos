# Roadmap

Where this fork is going: spaces first, a home for each project and the agents
working in it, with a Termius-style SSH client as a separate mode beside them.
Local-first throughout, and OpenSSH does the connecting. Each item lands as its
own pull request.

## Done

### 0.2.0

- **Security**: ssh command injection closed (S1), the fork's own identifier and
  signing key (S4), import preview before anything runs (S2), CSP and no
  blanket file access (S3), terminal links through the system browser (S6),
  CI actions pinned to commit SHAs (S5), layout import fixed (S7).
- **Terminal**: output over a channel with flow control (P1); ssh runs as the
  tab's own process, with a reconnect card when it ends (UX3).
- **Hosts**: hosts first in the sidebar, one click to connect (UX1); an
  address-first host form that takes a pasted `user@host:port` (UX2); a home
  screen and quick connect from Ctrl+P (UX4); import from `~/.ssh/config`
  (UX5); per-platform settings (UX6).
- **SSH**: jump hosts (`-J`, chains included) and port forwarding (`-L`, `-R`,
  `-D`).
- **Performance**: the stats bar polls only what is on screen (P2), slow
  commands off the main thread (P3), WebGL released by hidden tabs and a
  scrollback setting (P4), no process scan when every tab is ssh (P5).

### 0.3.1

- **Spaces and hosts mode**: workspaces became spaces, each with a project
  folder (local terminals start there, its git branch is in the sidebar), and
  an agents list of every Claude session, grouped by waiting, working and
  idle. A switch at the top of the sidebar goes to hosts mode: hosts, snippets
  and presets, with ssh sessions in their own area. Spaces are local: their
  ＋ opens a local terminal. Settings moved to the bottom of the sidebar.
- **Snippets**: saved commands, pasted into the terminal you were in, or run on
  their target hosts: a tab per host, the command typed once the server is
  ready, never into a password or host-key question.

### Since 0.3.1

- **Agents**: write to one agent or several, typed only when an agent is idle
  so a message never answers a permission prompt; pin spaces and agents to the
  top; agent teams with roles, a shared timeline and forwarding rules with a
  round cap; how long each agent has been working or waiting.
- **Spaces**: Changes (git status and diffs) and Files panels beside a space,
  read only inside its folder; a space's ＋ opens a local terminal.
- **Hosts**: "Make a key for me" (the password typed once, then never); saved
  passwords in the system keychain, typed only at ssh's own prompt for that
  host; "Open files (sftp)"; broadcast typing to several tabs; a host's own
  startup commands, with presets in its menu and a Presets dialog; a ⋯ menu for
  hosts.
- **Sync**: hosts and snippets between computers through a folder you already
  sync, encrypted with a passphrase kept in the keychain.
- **Mods**: stylesheets and scripts from a mods folder, scripts sandboxed in a
  worker with declared permissions (docs/MODS.md).
- **Settings**: the basics first, everything else behind "Show all settings".
- **The project**: its own repository, a landing page, PRIVACY.md and
  SECURITY.md.

## Next

Sizes are rough: S a day or less, M a few days, L a week or more.

1. **Agents talk to each other** (L). The MCP server stubbed in
   `modules/mcp` gives every Claude `list_agents`, `send_message` and
   `read_messages`, so one agent can ask another directly ("what does this
   function take in project A?"). Everything shows in the team's timeline, and
   a message from another agent is untrusted input like any other. Connecting
   it changes Claude Code's own MCP settings, so it is opt-in, like the hooks.
2. **Files, step 2** (L). A real file browser beside the terminal: list,
   upload, download, drag and drop. Built on an OpenSSH `sftp` session that
   Kelyfos drives, rather than an SFTP client of its own, so sign-in, keys,
   jump hosts and known_hosts stay OpenSSH's.
3. **An outside review of the sync encryption**, before saved passwords may
   join the sync.

## Later

- Sync, step 2: "Connect Google Drive" from inside the app, for those without
  the Drive client. Google sign-in (OAuth) grants access to an app folder in
  their Drive and nothing else; it is not a Kelyfos account. Needs the app
  registered with Google, a published privacy policy, and likely Google's
  review.
- known_hosts viewer: see and remove host keys without a text editor.
- Tab colour from the host's tag, so production tabs stand out.
- Import hosts from Termius and PuTTY.
- CI on every pull request: `cargo test` and `tsc` on Windows and macOS.
- A test pass on macOS; so far everything has been tried on Windows only.
- Code signing, so Windows SmartScreen and macOS Gatekeeper stop warning.
  Needs paid certificates (Apple Developer, a Windows code-signing cert).
