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
  host; broadcast typing to several tabs; a host's own
  startup commands, with presets in its menu and a Presets dialog; a ⋯ menu for
  hosts.
- **Sync**: hosts and snippets between computers through a folder you already
  sync, encrypted with a passphrase kept in the keychain.
- **Mods**: stylesheets and scripts from a mods folder, scripts sandboxed in a
  worker with declared permissions (docs/MODS.md).
- **Agents talk to each other**: an MCP server (`kelyfos --mcp`) gives every
  Claude in a team `list_agents` and `send_message`; messages are queued and
  labelled like forwards and show in the team's timeline. Opt-in, from
  Settings → Integrations.
- **Host tabs** carry their host's first tag as a coloured stripe, so a
  production tab stands out.
- **Spaces like Herdr**: ＋ makes a space at once, with a terminal where you
  were; until you name it, it is called after its repository (or folder) and
  follows its terminal's `cd`. Every prompt reports its directory (OSC 7),
  PowerShell included.
- **Import hosts** from PuTTY's saved sessions (Windows) and from a CSV file
  (Termius and most clients export one), previewed before anything is saved;
  passwords in a file are never imported.
- **Known hosts**: see the keys in `~/.ssh/known_hosts` with their fingerprints,
  find a host's keys even under hashed names, and remove stale ones (the old
  file is kept as known_hosts.old). From the hosts ⋯ menu, or "Host key…" on
  a host.
- **Host files**: a Files tab per host, this computer beside the server as in
  Termius, copying files and whole folders both ways by drag, double-click or
  button; on OpenSSH's own sftp subsystem, with ssh's password and host key
  questions asked in the tab, and the session closed with the tab.
- **Settings**: the basics first, everything else behind "Show all settings".
- **CI**: every pull request and every merge runs `tsc`, the frontend build and
  `cargo test` on Windows and macOS (`.github/workflows/ci.yml`).
- **The project**: its own repository, a landing page, PRIVACY.md and
  SECURITY.md.

## Next

Sizes are rough: S a day or less, M a few days, L a week or more.

1. **An outside review of the sync encryption**, before saved passwords may
   join the sync.

## Later

- Sync, step 2: "Connect Google Drive" from inside the app, for those without
  the Drive client. Google sign-in (OAuth) grants access to an app folder in
  their Drive and nothing else; it is not a Kelyfos account. Needs the app
  registered with Google, a published privacy policy, and likely Google's
  review.
- A test pass on macOS; so far everything has been tried on Windows only.
- Code signing, so Windows SmartScreen and macOS Gatekeeper stop warning.
  Needs paid certificates (Apple Developer, a Windows code-signing cert).
