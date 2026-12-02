# Privacy

Kelyfos runs on your computer and nowhere else. There is no Kelyfos server, no
account and no telemetry. Your data never reaches us, so there is nothing for us
to keep, sell or lose.

## What Kelyfos stores, and where

Everything is in your user profile, in the app data folder:
`%APPDATA%\kelyfos` on Windows, `~/Library/Application Support/kelyfos` on
macOS.

- **`app.db`** holds:
  - your hosts (name, address, username, port, key file path, jump host, port
    forwards),
  - snippets, presets, spaces and their folders,
  - terminal layouts, variables and settings.

  It is not encrypted on disk. Your operating system account protects it, the
  same way it protects your other files.
- **No passwords in `app.db`.** By default Kelyfos never sees them: OpenSSH
  asks for them in the terminal.
  - If you save a password for a host, it is kept in the system keychain
    (Windows Credential Manager, macOS Keychain), not in Kelyfos's files.
  - It is typed only at ssh's own prompt for that host.
  - It is never synced or exported.
- **Snippets and variables** are stored as plain text, so do not keep secrets in
  them.
- **`backups/`** holds a copy of the database taken before each schema upgrade,
  plus any backups you export.
- **`shell-integration/`, `claude-hook.ps1` or `claude-hook.sh`, `hooks.sock`,
  `mcp.sock` and `askpass.sock`** are helper files for the optional shell
  integration, the Claude Code bridge and the Files panel's sign-in questions.
- **The web view's own cache** is kept by the system under the app's
  identifier, `io.github.aangelov21.kelyfos`.

Terminal output is not saved. It lives only in each open tab's scrollback, in
memory.

## Outside that folder, only when you ask

- **Claude Code integration** (Settings → Integrations):
  - **Connect** adds Kelyfos's hook entries to `~/.claude/settings.json`.
  - **Install Kelyfos theme** writes `~/.claude/themes/kelyfos-theme.json`.
  - **Agents talk to each other → Connect** adds an MCP server named
    `kelyfos-agents` to Claude Code's user config (`~/.claude.json`), through
    Claude Code's own `claude mcp add`. Messages between agents stay on this
    computer.
  - All of them can be removed from the same panel.
  - To show what Claude is doing, Kelyfos reads Claude's local files under
    `~/.claude` (session transcripts, usage stats). It reads them on your
    computer and sends them nowhere.
- **OpenSSH** reads and writes `~/.ssh` (config, `known_hosts`, keys) exactly as
  it does in any other terminal. Kelyfos itself reads `~/.ssh/config` only when
  you import hosts from it, and `~/.ssh/known_hosts` only when you open Known
  hosts. PuTTY's saved sessions (in the Windows registry) are read only when
  you import from PuTTY, and never changed. It changes known_hosts only when you remove keys there, keeping the
  previous file as `known_hosts.old`.

## What leaves your computer

- **The SSH connections you open.** OpenSSH connects to the servers you choose,
  using your own configuration and keys.
- **Update checks, to GitHub**
  (`github.com/alexandrosang21/kelyfos/releases`). This happens only when you click
  *Check for updates*, or if you turn on checking at startup, which is off by
  default. GitHub sees your IP address, as with any download.
- **Links you click in a terminal.** They open in your default browser.
- **Sync, only if you turn it on** (Settings → Sync).
  - Kelyfos writes one file, `kelyfos-sync.bin`, to a folder you choose. Your cloud app (Google
    Drive, OneDrive, Dropbox, iCloud) copies it to your other computers.
  - The file holds your hosts and snippets, never private keys or passwords, encrypted before
    it is written. The cloud only ever stores ciphertext.
  - The passphrase that encrypts it is kept in this computer's keychain (Windows Credential
    Manager, macOS Keychain), and nowhere else.

Nothing else. The app's content security policy does not let the interface load
or connect to anything outside the app itself.

## Deleting your data

1. If you connected the Claude Code integration, disconnect it first (Settings →
   Integrations), or remove Kelyfos's entries from `~/.claude/settings.json` and
   run `claude mcp remove kelyfos-agents --scope user`.
2. If you used sync, press **Forget** next to the passphrase (Settings → Sync), then delete
   `kelyfos-sync.bin` from your sync folder.
3. Uninstall Kelyfos.
4. Delete the app data folder above.

## Changes

This page lives in the repository, so every change to it is public in its
history. Questions are welcome as GitHub issues.
