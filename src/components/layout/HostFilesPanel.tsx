import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";

import { ipc } from "../../lib/ipc";
import type { FilesPrompt, RemoteEntry, RemoteListing } from "../../lib/types";
import { useConnectionsStore } from "../../stores/connections";
import { useHostFilesStore } from "../../stores/hostFiles";
import { ContextMenu, type MenuItem } from "../common/ContextMenu";
import { ScrollArea } from "../common/ScrollArea";
import { Select } from "../common/Select";

/**
 * Bytes per upload call. Big enough that the call's own cost is noise, small
 * enough that Cancel takes effect quickly and memory stays flat.
 */
const UPLOAD_CHUNK = 1024 * 1024;

interface Transfer {
  id: string;
  name: string;
  dir: "up" | "down";
  done: number;
  total: number | null;
  state: "running" | "done" | "failed" | "cancelled";
  error?: string;
}

/** What is being asked inline, at the top of the list. */
type Inline =
  | { kind: "mkdir" }
  | { kind: "rename"; entry: RemoteEntry }
  | { kind: "delete"; entry: RemoteEntry }
  | { kind: "replace"; files: File[]; names: string[] };

/**
 * A host's files beside its terminals (modules/remote_files): OpenSSH's own
 * sftp subsystem, so it signs in exactly as the host's terminal does, and
 * any question ssh has (a password, a passphrase, a new host key) is asked
 * here.
 */
export function HostFilesPanel() {
  const connectionId = useHostFilesStore((s) => s.connectionId);
  const choose = useHostFilesStore((s) => s.choose);
  const close = useHostFilesStore((s) => s.close);
  const connections = useConnectionsStore((s) => s.connections);
  const host = connections.find((c) => c.id === connectionId) ?? null;

  return (
    <aside className="space-panel host-files" aria-label="Host files">
      <div className="space-panel-tabs">
        <Select
          className="host-files-picker"
          value={connectionId ?? ""}
          options={[...connections]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((c) => ({ value: c.id, label: c.name }))}
          onChange={choose}
          placeholder="Pick a host"
          title="Whose files"
        />
        <button className="space-panel-close" title="Close panel" onClick={close}>
          ×
        </button>
      </div>
      {host ? (
        <HostFiles key={host.id} connectionId={host.id} />
      ) : (
        <div className="space-panel-empty">Pick a host to browse its files.</div>
      )}
    </aside>
  );
}

function formatSize(n: number | null) {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function formatDate(secs: number | null) {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

function parentOf(path: string) {
  if (path === "/" || !path.includes("/")) return "/";
  const up = path.replace(/\/+$/, "").replace(/\/[^/]*$/, "");
  return up || "/";
}

function joinPath(dir: string, name: string) {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function HostFiles({ connectionId }: { connectionId: string }) {
  const [attempt, setAttempt] = useState(0);
  // A new session per attempt: closing the old one and opening the next are
  // separate calls that may run in either order, and must not hit the same id.
  const sessionId = useMemo(() => crypto.randomUUID(), [attempt]);
  const [phase, setPhase] = useState<"connecting" | "ready" | "failed">("connecting");
  const [failure, setFailure] = useState("");
  const [prompts, setPrompts] = useState<FilesPrompt[]>([]);
  const [listing, setListing] = useState<RemoteListing | null>(null);
  const [pathDraft, setPathDraft] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [inline, setInline] = useState<Inline | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const cancelled = useRef(new Set<string>());

  // ssh's questions for this session, and its download progress.
  useEffect(() => {
    const offs = [
      listen<FilesPrompt>("files:prompt", (e) => {
        if (e.payload.sessionId === sessionId) setPrompts((p) => [...p, e.payload]);
      }),
      listen<{ sessionId: string; promptId: string }>("files:prompt-done", (e) => {
        if (e.payload.sessionId === sessionId) setPrompts((p) => p.filter((x) => x.promptId !== e.payload.promptId));
      }),
      listen<{ transferId: string; done: number; total: number | null }>("files:progress", (e) =>
        setTransfers((list) =>
          list.map((t) => (t.id === e.payload.transferId ? { ...t, done: e.payload.done, total: e.payload.total ?? t.total } : t)),
        ),
      ),
    ];
    return () => offs.forEach((p) => p.then((off) => off()));
  }, [sessionId]);

  const load = useCallback(
    async (path: string) => {
      setLoading(true);
      setError("");
      try {
        const l = await ipc.filesList(sessionId, path);
        setListing(l);
        setPathDraft(l.path);
        setSelected(null);
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [sessionId],
  );

  // Connect, then list the starting folder. Closing the panel ends the session.
  useEffect(() => {
    let live = true;
    setPhase("connecting");
    setFailure("");
    ipc
      .filesOpen(sessionId, connectionId)
      .then((home) => {
        if (!live) return;
        setPhase("ready");
        setPrompts([]);
        return load(home);
      })
      .catch((e) => {
        if (!live) return;
        setPhase("failed");
        setFailure(String(e));
        setPrompts([]);
      });
    return () => {
      live = false;
      ipc.filesClose(sessionId).catch(() => {});
    };
  }, [sessionId, connectionId, load]);

  const answer = (p: FilesPrompt, value: string | null) => {
    setPrompts((list) => list.filter((x) => x.promptId !== p.promptId));
    ipc.filesAnswer(p.promptId, value).catch(() => {});
  };

  const here = listing?.path ?? "";
  const names = new Set(listing?.entries.map((e) => e.name) ?? []);
  const update = (id: string, patch: Partial<Transfer>) =>
    setTransfers((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)));

  const download = async (entry: RemoteEntry) => {
    const target = await saveFileDialog({ defaultPath: entry.name }).catch(() => null);
    if (!target) return;
    const id = crypto.randomUUID();
    setTransfers((list) => [...list, { id, name: entry.name, dir: "down", done: 0, total: entry.size, state: "running" }]);
    try {
      const n = await ipc.filesDownload(sessionId, id, entry.path, target);
      update(id, { state: "done", done: n, total: n });
    } catch (e) {
      update(id, cancelled.current.has(id) ? { state: "cancelled" } : { state: "failed", error: String(e) });
    }
  };

  const uploadOne = async (file: File, dir: string) => {
    const id = crypto.randomUUID();
    setTransfers((list) => [...list, { id, name: file.name, dir: "up", done: 0, total: file.size, state: "running" }]);
    try {
      await ipc.filesUploadBegin(sessionId, id, joinPath(dir, file.name));
      let offset = 0;
      while (offset < file.size) {
        if (cancelled.current.has(id)) throw new Error("cancelled");
        const chunk = new Uint8Array(await file.slice(offset, offset + UPLOAD_CHUNK).arrayBuffer());
        await ipc.filesUploadChunk(id, chunk);
        offset += chunk.length;
        update(id, { done: offset });
      }
      await ipc.filesUploadEnd(id);
      update(id, { state: "done", done: file.size });
    } catch (e) {
      if (cancelled.current.has(id)) {
        update(id, { state: "cancelled" });
      } else {
        ipc.filesCancel(id).catch(() => {});
        update(id, { state: "failed", error: String(e) });
      }
    }
  };

  /** Upload into the folder on screen, asking first before replacing anything. */
  const upload = (files: File[]) => {
    if (!files.length || !here) return;
    const clashes = files.filter((f) => names.has(f.name)).map((f) => f.name);
    if (clashes.length) {
      setInline({ kind: "replace", files, names: clashes });
      return;
    }
    startUploads(files);
  };

  const startUploads = (files: File[]) => {
    const dir = here;
    (async () => {
      for (const f of files) await uploadOne(f, dir);
      load(dir);
    })();
  };

  const cancelTransfer = (t: Transfer) => {
    cancelled.current.add(t.id);
    ipc.filesCancel(t.id).catch(() => {});
  };

  const submitInline = async () => {
    if (!inline) return;
    const name = nameDraft.trim();
    try {
      if (inline.kind === "mkdir") {
        if (!name || name.includes("/")) return;
        await ipc.filesMkdir(sessionId, joinPath(here, name));
      } else if (inline.kind === "rename") {
        if (!name || name.includes("/") || name === inline.entry.name) return setInline(null);
        await ipc.filesRename(sessionId, inline.entry.path, joinPath(here, name));
      } else if (inline.kind === "delete") {
        await ipc.filesDelete(sessionId, inline.entry.path, inline.entry.isDir);
      } else if (inline.kind === "replace") {
        startUploads(inline.files);
        setInline(null);
        return;
      }
      setInline(null);
      load(here);
    } catch (e) {
      setError(String(e));
      setInline(null);
    }
  };

  const ask = (next: Inline) => {
    setInline(next);
    setNameDraft(next.kind === "rename" ? next.entry.name : "");
  };

  const rowMenu = (ev: React.MouseEvent, e: RemoteEntry) => {
    ev.preventDefault();
    setSelected(e.path);
    setMenu({
      x: ev.clientX,
      y: ev.clientY,
      items: [
        e.isDir ? { label: "Open", onClick: () => load(e.path) } : { label: "Download…", onClick: () => download(e) },
        { label: "Rename…", onClick: () => ask({ kind: "rename", entry: e }) },
        { label: "Copy path", onClick: () => navigator.clipboard.writeText(e.path).catch(() => {}) },
        { separator: true, label: "" },
        { label: e.isDir ? "Delete (if empty)…" : "Delete…", danger: true, onClick: () => ask({ kind: "delete", entry: e }) },
      ],
    });
  };

  const onDrop = (ev: React.DragEvent) => {
    ev.preventDefault();
    setDragging(false);
    if (phase !== "ready") return;
    upload(Array.from(ev.dataTransfer.files));
  };

  const running = transfers.some((t) => t.state === "running");

  return (
    <div
      className={`space-panel-body${dragging ? " dropping" : ""}`}
      onDragOver={(ev) => {
        if (phase === "ready" && ev.dataTransfer.types.includes("Files")) {
          ev.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      {prompts.map((p) => (
        <PromptBox key={p.promptId} prompt={p} onAnswer={(v) => answer(p, v)} />
      ))}

      {phase === "connecting" && prompts.length === 0 && <div className="space-panel-empty">Connecting…</div>}
      {phase === "failed" && (
        <div className="space-panel-empty">
          <div className="host-files-error">{failure}</div>
          <button className="btn" style={{ marginTop: 10 }} onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}

      {phase === "ready" && (
        <>
          <div className="host-files-bar">
            <button className="space-panel-refresh" title="Up one folder" disabled={here === "/"} onClick={() => load(parentOf(here))}>
              ↑
            </button>
            <input
              className="host-files-path"
              value={pathDraft}
              spellCheck={false}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && pathDraft.trim()) load(pathDraft.trim());
                if (e.key === "Escape") setPathDraft(here);
              }}
              aria-label="Folder on the server"
            />
            <button className="space-panel-refresh" title="Read again" onClick={() => load(here)}>
              ↻
            </button>
          </div>
          <div className="host-files-actions">
            <button className="btn" onClick={() => fileInput.current?.click()}>Upload…</button>
            <button className="btn" onClick={() => ask({ kind: "mkdir" })}>New folder</button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                upload(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
          </div>

          {inline && (
            <div className="host-files-inline">
              {inline.kind === "delete" ? (
                <span>
                  Delete <strong>{inline.entry.name}</strong> from the server? This cannot be undone.
                </span>
              ) : inline.kind === "replace" ? (
                <span>
                  Replace {inline.names.length === 1 ? <strong>{inline.names[0]}</strong> : `${inline.names.length} files`} on the server?
                </span>
              ) : (
                <input
                  autoFocus
                  value={nameDraft}
                  placeholder={inline.kind === "mkdir" ? "Folder name" : "New name"}
                  spellCheck={false}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitInline();
                    if (e.key === "Escape") setInline(null);
                  }}
                />
              )}
              <div className="form-inline">
                <button className={`btn${inline.kind === "delete" ? " danger" : " primary"}`} onClick={submitInline}>
                  {inline.kind === "delete" ? "Delete" : inline.kind === "replace" ? "Replace" : inline.kind === "mkdir" ? "Create" : "Rename"}
                </button>
                <button className="btn" onClick={() => setInline(null)}>Cancel</button>
              </div>
            </div>
          )}

          {error && <div className="space-panel-empty host-files-error">{error}</div>}
          {listing?.truncated && <div className="space-panel-empty">Showing the first 20,000 entries.</div>}

          <ScrollArea className="space-panel-list">
            {listing && listing.entries.length === 0 && !loading && <div className="space-panel-empty">This folder is empty. Drop files here to upload.</div>}
            {listing?.entries.map((e) => (
              <button
                key={e.path}
                className={`file-row host-file${selected === e.path ? " selected" : ""}${e.name.startsWith(".") ? " hidden-file" : ""}`}
                title={e.isLink ? `${e.path} (link)` : e.path}
                onClick={() => setSelected(e.path)}
                onDoubleClick={() => (e.isDir ? load(e.path) : download(e))}
                onContextMenu={(ev) => rowMenu(ev, e)}
              >
                <span className="file-caret">{e.isDir ? "▸" : ""}</span>
                <span className={e.isDir ? "file-dir" : "file-name"}>
                  {e.name}
                  {e.isLink ? " ↗" : ""}
                </span>
                <span className="host-file-size">{formatSize(e.size)}</span>
                <span className="host-file-date">{formatDate(e.modified)}</span>
              </button>
            ))}
          </ScrollArea>
        </>
      )}

      {transfers.length > 0 && (
        <div className="host-files-transfers">
          {transfers.map((t) => (
            <div key={t.id} className={`host-transfer ${t.state}`} title={t.error ?? ""}>
              <span className="host-transfer-dir">{t.dir === "up" ? "↑" : "↓"}</span>
              <span className="host-transfer-name">{t.name}</span>
              <span className="host-transfer-state">
                {t.state === "running"
                  ? t.total
                    ? `${Math.floor((t.done / t.total) * 100)}%`
                    : formatSize(t.done)
                  : t.state === "done"
                    ? "Done"
                    : t.state === "cancelled"
                      ? "Cancelled"
                      : "Failed"}
              </span>
              {t.state === "running" ? (
                <button className="space-panel-refresh" title="Cancel" onClick={() => cancelTransfer(t)}>×</button>
              ) : null}
              {t.state === "running" && t.total ? (
                <span className="host-transfer-bar" style={{ width: `${Math.min(100, (t.done / t.total) * 100)}%` }} />
              ) : null}
            </div>
          ))}
          {!running && (
            <button className="host-transfers-clear" onClick={() => setTransfers([])}>
              Clear
            </button>
          )}
        </div>
      )}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** One of ssh's questions: hidden for a secret, Yes/No for a confirmation. */
function PromptBox({ prompt, onAnswer }: { prompt: FilesPrompt; onAnswer: (v: string | null) => void }) {
  const [value, setValue] = useState("");
  return (
    <div className="host-files-prompt">
      <div className="host-files-prompt-text">{prompt.text}</div>
      {prompt.kind === "secret" && (
        <input
          type="password"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onAnswer(value);
            if (e.key === "Escape") onAnswer(null);
          }}
          aria-label={prompt.text}
        />
      )}
      {prompt.kind !== "info" && (
        <div className="form-inline">
          {prompt.kind === "confirm" ? (
            <>
              <button className="btn primary" onClick={() => onAnswer("yes")}>Yes</button>
              <button className="btn" onClick={() => onAnswer(null)}>No</button>
            </>
          ) : (
            <>
              <button className="btn primary" onClick={() => onAnswer(value)}>OK</button>
              <button className="btn" onClick={() => onAnswer(null)}>Cancel</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
