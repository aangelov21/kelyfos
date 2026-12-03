# Security

## Reporting a vulnerability

Please report it privately, not in a public issue:

1. Open the repository's **Security** tab on GitHub.
2. Choose **Report a vulnerability**.

Include what you found, how to reproduce it, and the version (Settings →
Advanced, or the installer's file name). Please allow time for a fix before you
disclose it.

## Supported versions

Only the latest release gets fixes. Kelyfos can update itself: Settings →
Advanced → *Check for updates*.

## What Kelyfos defends against

- **Files you import** (backups, exported spaces, `~/.ssh/config`) are untrusted.
  - They are shown in a preview first, and nothing in them runs until you open
    it.
  - Host fields are validated before they reach `ssh`.
- **What reaches `ssh`.** The client is started with an argument list, never
  through a shell. A host, username or key path that could be read as an
  option is refused.
- **Terminal output and names.**
  - Control characters are stripped from names and errors before they are
    shown.
  - Terminal links open only if they are `http` or `https`.
- **Claude Code hook events** are parsed, matched to a live terminal and never
  executed.
- **Host files** (the Files tab).
  - Sign-in is OpenSSH's, as in a terminal. ssh's questions reach the tab
    through `SSH_ASKPASS` with a per-session token; a question with any other
    token is never shown.
  - A saved password is given only at that host's exact OpenSSH password
    prompt, once per session. A new host key is always the user's to accept.
  - The tab's local side lists folders and copies files the page names, as
    any file manager does. That grants the page nothing it lacked: it can
    already type commands into a local terminal. It cannot rename or delete
    local files.
  - A name from the server is used here only if it is one plain file name on
    this system (no `..`, no separators, no Windows device names); anything
    else is skipped, never rewritten into another path.
  - Nothing deletes a folder's contents on the server; only empty folders can
    be deleted.
- **Messages between agents** (off until you press Connect in Integrations).
  - An agent can reach only agents in a team with it, and only from a terminal
    that is open in Kelyfos right now.
  - Each message is marked as coming from another agent, not from you, and is
    typed only when the receiving agent is idle, never into a permission
    prompt.
  - At most 20 messages per agent per minute; team forwarding rules keep their
    own round cap.
  - The endpoint the MCP server talks to is local only (a named pipe or a unix
    socket readable by your user), and its requests are parsed, never run.
- **The interface.**
  - A content security policy allows no remote scripts and no outside
    connections.
  - The app can read or write a file only after you pick it in a dialog.
- **Updates** are signed. An update without a valid signature for this
  repository's key is refused.
- **Commands typed for you** (startup tasks, snippets run on their hosts) are
  never typed into a password, passphrase or host-key question.
- **Saved passwords.**
  - They stay in the system keychain, and the web view can save or forget one
    but never read it.
  - One is typed only when the last line in that session is exactly OpenSSH's
    prompt for that user and host (`user@host's password:` or
    `(user@host) Password:`).
  - It is typed once per host per session, within the first two minutes, so a
    wrong password is never retried and a server's own output cannot ask for it
    later.

- **Mods** (off until you turn each one on).
  - Before a script runs, it is shown with the permissions it asks for.
  - The script runs in a Web Worker, with no access to the page or the app, and with no
    network and no code loading.
  - It can only make the calls its granted permissions cover. A mod that later asks for more
    stays off until it is reviewed again.
  - See [docs/MODS.md](docs/MODS.md).

## What it does not defend against

- **Malware, or another person, with access to your user account.** They can
  read the app's database, like anything else you can read.
- **The servers you connect to, and OpenSSH itself.** Their security is their
  own.
- **Secrets you put in snippets or variables.** These are stored as plain text.
- **A mod's stylesheet.** It can change how anything looks, as any stylesheet can. Add mods
  only from people you trust.

How data is stored and what leaves your computer is in [PRIVACY.md](PRIVACY.md).
