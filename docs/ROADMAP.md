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

## Next

In order. Sizes are rough: S a day or less, M a few days, L a week or more.
Spaces and their agents come first now that they are the main view; the SSH
side follows.

1. **Message an agent** (S). A message box under the Agents list: write to one
   agent, or several at once, and Kelyfos types it into that Claude's prompt,
   waiting until it is free if it is working (it knows from the hooks).
2. **Pin spaces and agents** (S). "Pin to top" on a space or an agent row: the
   pinned ones stay at the top of their list, in the order they were pinned,
   marked with a pin, so the project or agent you keep going back to does not
   move as others appear.
3. **Agent teams** (M). An orchestrator view: a team of agents across spaces,
   each with a role (say, one in the project a feature is ported from, one in
   the project it goes to, and a reviewer), and one timeline of what you sent
   and what each answered when it stopped (read from its transcript). Rules
   forward results, such as "when B finishes, send its result to the
   reviewer", with a cap on rounds so two agents cannot loop. Each agent's
   permission prompts still come to you.
4. **Spaces, step 2** (M). What a project view still lacks: a changes panel
   (the folder's git status and diff), a files panel, and an agent row that
   says how long it has been working or waiting.
5. **Mods** (L). Your own additions without building your own Kelyfos: a
   folder per mod in the app's data directory, with a `mod.json` and a
   TypeScript/JavaScript `activate(api)`. Mods can add palette commands and a
   sidebar panel, listen to events (an agent starting or finishing, a terminal
   closing, a space opening), and carry their own theme or CSS. Each runs
   isolated (iframe or worker) and sees only that API, never the app's own
   commands, because a mod inside the page could read the hosts and run
   commands on servers. A mod declares what it needs, like a browser extension
   ("types into terminals", "reads the hosts"), is asked about on enabling,
   and every mod starts disabled. Step one is user CSS and themes from a file;
   the API follows once agent teams show which events are worth exposing.
6. **Easier first connection** (M). One guided panel instead of a form:
   address, then how to sign in (password, an existing key, or "make a key for
   me"), then a connection test, then save. "Make a key for me" generates an
   ed25519 key and copies its public half to the server, so the password is
   typed once and never again.
7. **Files, step 1** (S). A "Files" action on a host opens OpenSSH's `sftp` in a
   tab: same sign-in, same jump host, works today with no new transport.
8. **Sync between computers** (M). No server of ours and no account: in
   Settings you pick a folder you already sync (Google Drive, OneDrive,
   Dropbox, iCloud), and Kelyfos keeps an encrypted file there with the hosts,
   snippets, presets and spaces, merged record by record on the other side.
   Encrypted before it leaves the machine, with a sync passphrase that never
   does, using a known format (age, or libsodium with Argon2id), not crypto of
   our own; the cloud only ever holds ciphertext. A lost passphrase cannot be
   recovered, on purpose. Private keys are not synced: one key per machine, or
   an agent.
9. **Saved passwords** (M). Opt-in, kept in the system keychain (Windows
   Credential Manager, macOS Keychain) and handed to ssh through
   `SSH_ASKPASS`, never stored by the app itself. They join the sync only
   when chosen, inside the encrypted file, and only after an outside review of
   the sync encryption.
10. **Broadcast** (S). Type into several terminals at once, with a clear marker on
   every tab that is receiving.
11. **Agents talk to each other** (L). The MCP server stubbed in
   `modules/mcp` gives every Claude `list_agents`, `send_message` and
   `read_messages`, so one agent can ask another directly ("what does this
   function take in project A?"). Everything shows in the team's timeline, and
   a message from another agent is untrusted input like any other. Comes after
   teams, once the hand-driven version has shown what is worth automating.
12. **Files, step 2** (L). A real file browser beside the terminal: list,
    upload, download, drag and drop. Needs an SFTP client inside the app
    (russh), with its own handling of keys, agent and known hosts, which is why
    it comes after the steps that reuse OpenSSH.
13. **Presets fold into hosts** (M, UX7). A host's startup commands, instead of
    a separate list. Changes stored data, so it ships with a migration.
14. **Simpler settings** (S). Basic and Advanced, with the options most people
    never touch out of the first view.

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
