import { useMemo, useState, useEffect } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { parseAddress } from "../../lib/address";
import { forwardLabel, hostAddress } from "../../lib/hosts";
import type { Connection, ForwardKind, PortForward } from "../../lib/types";
import { noAutoAssist } from "../../lib/inputProps";
import { openConnectionTerminal } from "../../lib/openConnection";
import { connectWithNewKey } from "../../lib/firstConnection";
import { StartupTasksEditor } from "./StartupTasksEditor";
import { ipc } from "../../lib/ipc";
import { emptyConnection, useConnectionsStore } from "../../stores/connections";
import { useSettingsStore } from "../../stores/settings";
import { Modal } from "../common/Modal";
import { Select } from "../common/Select";
import { TagsField } from "../common/TagsField";

interface Props {
  connection: Connection | null; // null = create new
  onClose: () => void;
}

/** Labels match what each kind does, not ssh's flag letters. */
const FORWARD_KINDS: { value: ForwardKind; label: string }[] = [
  { value: "local", label: "Local" },
  { value: "remote", label: "Remote" },
  { value: "dynamic", label: "SOCKS" },
];

/** Sentinel option value; no folder can be named this. */
const NEW_FOLDER = " new";

/**
 * The host form. Ordered the way people know a server: by its address first.
 * Everything that only organises the list (name, folder, tags) is optional and
 * comes after, with folder and tags folded away until wanted.
 *
 * It is a side panel rather than a centred dialog so the host list stays in
 * view, which is what makes "is this one already here?" answerable while
 * typing.
 */
export function ConnectionDialog({ connection, onClose }: Props) {
  const save = useConnectionsStore((s) => s.save);
  const connections = useConnectionsStore((s) => s.connections);
  const defaultKeyPath = useSettingsStore((s) => s.terminal.defaultKeyPath);

  const [c, setC] = useState<Connection>(
    connection ?? { ...emptyConnection(), keyPath: defaultKeyPath || null }
  );
  const [error, setError] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  // Open when there is something in it to see. For a first host, folder and
  // tags are two more decisions in front of the one that matters.
  // Open when the host has rules, like Organize: for most hosts there are none.
  const [forwarding, setForwarding] = useState(Boolean(connection?.forwards.length));
  const setForward = (i: number, p: Partial<PortForward>) =>
    patch({ forwards: c.forwards.map((f, j) => (j === i ? { ...f, ...p } : f)) });

  const [organizing, setOrganizing] = useState(
    Boolean(connection?.folder || connection?.tags.length)
  );

  // Hosts this one may go through: every other saved host, except those that
  // already go through this one somewhere along their own chain, which would
  // make a loop. The backend refuses a loop too; leaving it out of the list
  // means it is never offered.
  const jumpCandidates = useMemo(() => {
    const reachesThis = (start: Connection) => {
      const seen = new Set<string>();
      let next = start.jumpHostId;
      while (next && !seen.has(next)) {
        if (next === c.id) return true;
        seen.add(next);
        next = connections.find((x) => x.id === next)?.jumpHostId ?? null;
      }
      return false;
    };
    return connections
      .filter((h) => h.id !== c.id && !(c.id && reachesThis(h)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [connections, c.id]);

  const folders = useMemo(() => {
    const names = new Set(connections.map((x) => x.folder).filter(Boolean));
    // The connection's own folder may be the only one using it; keep it listed
    // so editing an unrelated field cannot silently move it out.
    if (c.folder) names.add(c.folder);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [connections, c.folder]);

  const patch = (p: Partial<Connection>) => setC((prev) => ({ ...prev, ...p }));

  /**
   * Take a pasted or typed address apart. Fields the text did not contain are
   * left as they were, so pasting a bare host keeps the username already set.
   * Run on paste and on leaving the field, never per keystroke: "web:2" on the
   * way to "web:2222" would otherwise be split at the first digit.
   */
  const applyAddress = (raw: string) => {
    const { host, username, port } = parseAddress(raw);
    patch({ host, ...(username ? { username } : {}), ...(port ? { port } : {}) });
  };

  // "Make a key for me": not stored on the host, only a way to get to a key.
  const [makeKey, setMakeKey] = useState(false);
  // A saved password: typed here, written to the keychain on save, and never
  // read back. Whether one exists is all the form ever learns.
  const [password, setPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const [forgetPassword, setForgetPassword] = useState(false);
  useEffect(() => {
    if (!connection?.id) return;
    ipc
      .hostPasswordSaved([connection.id])
      .then((ids) => setHasPassword(ids.includes(connection.id)))
      .catch(() => setHasPassword(false));
  }, [connection?.id]);

  /** After the host is saved (it needs an id first). */
  const storePassword = async (id: string) => {
    if (password) await ipc.hostPasswordSet(id, password);
    else if (forgetPassword) await ipc.hostPasswordForget(id);
  };

  const submit = async (connect: boolean) => {
    // The field may still hold "user@host" if Enter or a button was reached
    // without leaving it, so the split happens here as well.
    const parsed = parseAddress(c.host);
    const next: Connection = {
      ...c,
      host: parsed.host,
      username: (parsed.username ?? c.username).trim(),
      port: parsed.port ?? c.port,
    };
    // A name is for telling hosts apart in the list. Until there is one the
    // address does that job, so it is what the row shows.
    next.name = next.name.trim() || next.host;

    if (!next.host || !next.username) {
      setC(next);
      setError("An address and a username are needed.");
      return;
    }
    try {
      if (makeKey) {
        await connectWithNewKey(next, save);
        onClose();
        return;
      }
      const saved = await save(next);
      await storePassword(saved.id);
      onClose();
      if (connect) openConnectionTerminal(saved);
    } catch (e) {
      setC(next);
      setError(String(e));
    }
  };

  // Open when the host has commands, like the other optional parts.
  // Absent on a host from an older backup until it is saved once.
  const startupTasks = c.startupTasks ?? [];
  const [startupOpen, setStartupOpen] = useState(startupTasks.length > 0);

  const organizeSummary =
    [c.folder, c.tags.join(", ")].filter(Boolean).join(" · ") || "Folder and tags";

  return (
    <Modal
      side
      title={connection ? "Edit host" : "New host"}
      onClose={onClose}
      width={420}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          {!makeKey && <button className="btn" onClick={() => submit(false)}>Save</button>}
          <button className="btn primary" onClick={() => submit(true)}>
            {makeKey ? "Make the key and connect" : "Save and connect"}
          </button>
        </>
      }
    >
      <div className="form-row">
        <label htmlFor="host-address">Address</label>
        <input
          {...noAutoAssist}
          id="host-address"
          autoFocus
          value={c.host}
          placeholder="host, user@host or user@host:port"
          onChange={(e) => patch({ host: e.target.value })}
          onPaste={(e) => {
            // Only a paste that carries more than a host is taken over; a
            // plain fragment pastes normally, wherever the caret is.
            const text = e.clipboardData.getData("text");
            if (/[@:\s]/.test(text.trim())) {
              e.preventDefault();
              applyAddress(text);
            }
          }}
          onBlur={() => applyAddress(c.host)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit(true);
          }}
        />
        <span className="hint">
          Paste a whole address, even an ssh command, and it is split into the
          fields below.
        </span>
      </div>

      <div className="form-grid host-form-grid">
        <div className="form-row">
          <label htmlFor="host-username">Username</label>
          <input
            {...noAutoAssist}
            id="host-username"
            value={c.username}
            onChange={(e) => patch({ username: e.target.value })}
          />
        </div>
        <div className="form-row">
          <label htmlFor="host-port">Port</label>
          <input
            {...noAutoAssist}
            id="host-port"
            type="number"
            value={c.port}
            onChange={(e) => patch({ port: Number(e.target.value) || 22 })}
          />
        </div>
      </div>

      <div className="form-row">
        <label htmlFor="host-name">Name</label>
        <input
          {...noAutoAssist}
          id="host-name"
          value={c.name}
          placeholder={c.host.trim() || "Optional, the address is used otherwise"}
          onChange={(e) => patch({ name: e.target.value })}
        />
      </div>

      <div className="form-row">
        <label>Sign in with</label>
        {/* "Automatic" is the stored "password" method under a truthful name:
            it adds no -i, so ssh tries the agent, ~/.ssh/config and its
            default keys, and asks for a password only if all of those fail.
            Renaming the label needs no schema change. */}
        <div className="form-inline">
          <label className="form-inline">
            <input
              type="radio"
              checked={c.authMethod === "password" && !makeKey}
              onChange={() => {
                setMakeKey(false);
                patch({ authMethod: "password" });
              }}
            />
            Automatic
          </label>
          <label className="form-inline">
            <input
              type="radio"
              checked={c.authMethod === "key" && !makeKey}
              onChange={() => {
                setMakeKey(false);
                patch({ authMethod: "key" });
              }}
            />
            Key file
          </label>
          <label className="form-inline">
            <input type="radio" checked={makeKey} onChange={() => setMakeKey(true)} />
            Make a key for me
          </label>
        </div>
        {makeKey ? (
          <span className="hint">
            Kelyfos makes a new key in ~/.ssh and connects. Type your password
            once, in that first session; the key is then added to the server and
            it will not ask again. The key has no passphrase, so keep your
            computer account locked.
          </span>
        ) : c.authMethod === "password" ? (
          <span className="hint">
            ssh-agent, ~/.ssh/config or a password prompt in the terminal, as
            plain ssh would.
          </span>
        ) : (
          <input
            {...noAutoAssist}
            readOnly
            aria-label="Private key file"
            value={c.keyPath ?? ""}
            placeholder="Choose a private key file"
            style={{ cursor: "pointer" }}
            onClick={async () => {
              const path = await openFileDialog({
                multiple: false,
                title: "Select private key",
              });
              if (typeof path === "string") patch({ keyPath: path });
            }}
          />
        )}
      </div>

      {!makeKey && (
        <div className="form-row">
          <label htmlFor="host-password">Password</label>
          {hasPassword && !forgetPassword && !password ? (
            <div className="form-inline">
              <span className="hint">Saved in this computer's keychain.</span>
              <button className="btn" onClick={() => setForgetPassword(true)}>
                Forget
              </button>
            </div>
          ) : (
            <input
              {...noAutoAssist}
              id="host-password"
              type="password"
              autoComplete="new-password"
              value={password}
              placeholder={forgetPassword ? "Forgotten when you save" : "Optional"}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
          <span className="hint">
            Kept in the system keychain and typed for you at ssh's password
            prompt for this host, once per session. Never synced or exported.
          </span>
        </div>
      )}

      <div className="form-row">
        <label>Connect through</label>
        <Select
          value={c.jumpHostId ?? ""}
          onChange={(jumpHostId) => patch({ jumpHostId: jumpHostId || null })}
          options={[
            { value: "", label: "Directly" },
            ...jumpCandidates.map((h) => ({ value: h.id, label: `${h.name} (${hostAddress(h)})` })),
          ]}
        />
        <span className="hint">
          {c.jumpHostId
            ? "ssh -J: the jump host signs in with your agent or ~/.ssh/config. Its own key file setting is not used for the hop."
            : "A bastion or jump host in front of this server, from your saved hosts."}
        </span>
      </div>

      <button
        type="button"
        className="form-disclosure"
        aria-expanded={startupOpen}
        onClick={() => setStartupOpen((v) => !v)}
      >
        <span className="folder-caret">{startupOpen ? "▾" : "▸"}</span>
        Startup commands
        {!startupOpen && (
          <span className="hint">
            {startupTasks.length ? `${startupTasks.length} step${startupTasks.length === 1 ? "" : "s"}` : "None"}
          </span>
        )}
      </button>
      {startupOpen && (
        <div className="form-row">
          <StartupTasksEditor tasks={startupTasks} onChange={(startupTasks) => patch({ startupTasks })} />
          <span className="hint">
            Typed after you log in, every time this host opens, before a tab's
            own startup tasks. Never typed into a password or yes/no question.
          </span>
        </div>
      )}

      <button
        type="button"
        className="form-disclosure"
        aria-expanded={organizing}
        onClick={() => setOrganizing(!organizing)}
      >
        <span className="folder-caret">{organizing ? "▾" : "▸"}</span>
        Organize
        {!organizing && <span className="hint">{organizeSummary}</span>}
      </button>

      {organizing && (
        <>
          <div className="form-row">
            <label>Folder</label>
            {/* Picking from what exists prevents the near-miss folders ("Prod"
                vs "Production") that a free-text field invites; the last option
                switches to typing when a genuinely new one is needed. */}
            {creatingFolder ? (
              <div className="form-inline">
                <input
                  {...noAutoAssist}
                  autoFocus
                  style={{ flex: 1 }}
                  value={c.folder}
                  placeholder="e.g. Production"
                  onChange={(e) => patch({ folder: e.target.value })}
                />
                <button
                  className="btn"
                  title="Pick an existing folder instead"
                  onClick={() => {
                    setCreatingFolder(false);
                    patch({ folder: "" });
                  }}
                >
                  ✕
                </button>
              </div>
            ) : (
              <Select
                value={c.folder}
                onChange={(folder) => {
                  if (folder === NEW_FOLDER) {
                    setCreatingFolder(true);
                    patch({ folder: "" });
                  } else {
                    patch({ folder });
                  }
                }}
                options={[
                  { value: "", label: "No folder" },
                  ...folders.map((f) => ({ value: f, label: f })),
                  { value: NEW_FOLDER, label: "New folder…" },
                ]}
              />
            )}
          </div>
          <div className="form-row">
            <label>Tags</label>
            <TagsField
              colored
              value={c.tags}
              onChange={(tags) => patch({ tags })}
              placeholder="Pick a tag, or type a new one"
            />
          </div>
        </>
      )}

      <button
        type="button"
        className="form-disclosure"
        aria-expanded={forwarding}
        onClick={() => setForwarding(!forwarding)}
      >
        <span className="folder-caret">{forwarding ? "▾" : "▸"}</span>
        Port forwarding
        {!forwarding && (
          <span className="hint">
            {c.forwards.length ? c.forwards.map(forwardLabel).join(", ") : "None"}
          </span>
        )}
      </button>

      {forwarding && (
        <div className="forward-list">
          {c.forwards.map((f, i) => (
            <div className="forward-row" key={i}>
              <Select
                value={f.kind}
                onChange={(kind) => setForward(i, { kind: kind as ForwardKind })}
                options={FORWARD_KINDS}
              />
              <input
                {...noAutoAssist}
                type="number"
                min={1}
                max={65535}
                aria-label="Port to listen on"
                placeholder="Port"
                value={f.listenPort || ""}
                onChange={(e) => setForward(i, { listenPort: Number(e.target.value) || 0 })}
              />
              {f.kind !== "dynamic" ? (
                <>
                  <span className="forward-arrow">→</span>
                  <input
                    {...noAutoAssist}
                    aria-label="Destination host"
                    placeholder={f.kind === "local" ? "host, as the server sees it" : "host, as this computer sees it"}
                    value={f.targetHost}
                    onChange={(e) => setForward(i, { targetHost: e.target.value.trim() })}
                  />
                  <input
                    {...noAutoAssist}
                    type="number"
                    min={1}
                    max={65535}
                    aria-label="Destination port"
                    placeholder="Port"
                    value={f.targetPort || ""}
                    onChange={(e) => setForward(i, { targetPort: Number(e.target.value) || 0 })}
                  />
                </>
              ) : (
                <span className="hint forward-socks">SOCKS proxy on this computer</span>
              )}
              <button
                className="btn"
                title="Remove this forward"
                onClick={() => patch({ forwards: c.forwards.filter((_, j) => j !== i) })}
              >
                ✕
              </button>
            </div>
          ))}
          <button
            className="btn"
            onClick={() =>
              patch({
                forwards: [
                  ...c.forwards,
                  { kind: "local", listenPort: 0, targetHost: "localhost", targetPort: 0 },
                ],
              })
            }
          >
            ＋ Add forward
          </button>
          <span className="hint">
            Local: a port on this computer reaches a service near the server.
            Remote: a port on the server reaches one near you. Ports listen on
            localhost only, and are open while the session is.
          </span>
        </div>
      )}

      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
    </Modal>
  );
}
