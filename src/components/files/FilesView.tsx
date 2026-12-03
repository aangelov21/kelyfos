import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";

import { ipc } from "../../lib/ipc";
import type { Connection, FileEntry, FileListing, FilesPrompt } from "../../lib/types";
import { useSettingsStore } from "../../stores/settings";
import { ContextMenu, type MenuItem } from "../common/ContextMenu";
import { ScrollArea } from "../common/ScrollArea";

/**
 * A host's files beside this computer's, Termius style: the left side is
 * here, the right side the host, and anything dragged (or double-clicked)
 * from one side is copied to the folder open on the other, folders whole.
 *
 * The host side is one session (modules/remote_files): OpenSSH's own sftp
 * subsystem, signed in exactly as the host's terminal is, with ssh's
 * questions (a password, a passphrase, a new host key) asked in that side.
 * The tab owns it: closing the tab ends it.
 *
 * Copies run one at a time, in the order asked. Nothing here replaces a file
 * without asking first, and the host side deletes only files and empty
 * folders; this computer's side lists, makes folders and receives, and
 * leaves renaming and deleting to the system's file manager.
 */

/** Bytes per call for files dropped from the system's file manager. */
const UPLOAD_CHUNK = 1024 * 1024;

/** The drag type between the two sides, carrying which side it left. */
const DRAG_TYPE = "application/x-kelyfos-files";

type Side = "local" | "remote";

interface Transfer {
  id: string;
  name: string;
  /** "up" goes to the host, "down" comes here. */
  dir: "up" | "down";
  done: number;
  total: number | null;
  state: "waiting" | "running" | "done" | "failed" | "cancelled";
  error?: string;
  skipped?: string[];
  skippedCount?: number;
}

/** What one side is asking inline, above its list. */
type Inline =
  | { kind: "mkdir" }
  | { kind: "rename"; entry: FileEntry }
  | { kind: "delete"; entries: FileEntry[] }
  | { kind: "replace"; names: string[]; folders: boolean; go: () => void };

/** The side being dragged from, which a dragover cannot read off the event. */
let dragSource: { view: string; side: Side; entries: FileEntry[] } | null = null;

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
  return sameYear
    ? d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function remoteJoin(dir: string, name: string) {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/** Joined the way this computer writes paths: "\" when the folder does. */
function localJoin(dir: string, name: string) {
  const sep = dir.includes("\\") || /^[A-Za-z]:/.test(dir) ? "\\" : "/";
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/** A name for a new folder or a rename: one name, not a path. */
function badName(name: string, side: Side) {
  if (!name || name === "." || name === "..") return true;
  return side === "local" ? /[\\/]/.test(name) : name.includes("/");
}

/** One side's folder, selection and loading state. */
function usePane(list: (path: string | null) => Promise<FileListing>) {
  const [listing, setListing] = useState<FileListing | null>(null);
  const [pathDraft, setPathDraft] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);

  const load = useCallback(
    async (path: string | null) => {
      setLoading(true);
      setError("");
      try {
        const l = await list(path);
        setListing(l);
        setPathDraft(l.path);
        setSelected(new Set());
        anchor.current = null;
        return l;
      } catch (e) {
        setError(String(e));
        return null;
      } finally {
        setLoading(false);
      }
    },
    [list],
  );

  const select = (e: FileEntry, ev: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
    const entries = listing?.entries ?? [];
    if (ev.ctrlKey || ev.metaKey) {
      setSelected((s) => {
        const n = new Set(s);
        if (n.has(e.path)) n.delete(e.path);
        else n.add(e.path);
        return n;
      });
      anchor.current = e.path;
    } else if (ev.shiftKey && anchor.current) {
      const a = entries.findIndex((x) => x.path === anchor.current);
      const b = entries.findIndex((x) => x.path === e.path);
      if (a < 0 || b < 0) return setSelected(new Set([e.path]));
      const [from, to] = a < b ? [a, b] : [b, a];
      setSelected(new Set(entries.slice(from, to + 1).map((x) => x.path)));
    } else {
      setSelected(new Set([e.path]));
      anchor.current = e.path;
    }
  };

  const chosen = (listing?.entries ?? []).filter((e) => selected.has(e.path));
  return { listing, load, pathDraft, setPathDraft, error, setError, loading, selected, setSelected, select, chosen };
}

export function FilesView({ connection }: { connection: Connection }) {
  const viewId = useMemo(() => crypto.randomUUID(), []);
  const [attempt, setAttempt] = useState(0);
  // A new session per attempt: closing the old one and opening the next are
  // separate calls that may run in either order, and must not hit the same id.
  const sessionId = useMemo(() => crypto.randomUUID(), [attempt]);
  const [phase, setPhase] = useState<"connecting" | "ready" | "failed">("connecting");
  const [failure, setFailure] = useState("");
  const [prompts, setPrompts] = useState<FilesPrompt[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [inline, setInline] = useState<{ side: Side; ask: Inline } | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [dropping, setDropping] = useState<Side | null>(null);
  const cancelled = useRef(new Set<string>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const fileInput = useRef<HTMLInputElement>(null);

  const local = usePane(useCallback((p: string | null) => ipc.localList(p), []));
  const remote = usePane(
    useCallback((p: string | null) => ipc.filesList(sessionId, p ?? "."), [sessionId]),
  );
  const pane = (side: Side) => (side === "local" ? local : remote);
  // The sides as of now, for copies that finish renders later.
  const latest = useRef({ local, remote });
  latest.current = { local, remote };

  // Each side opens where it was last left, on this host for the host's side.
  const remember = (patch: { local?: string; remote?: string }) => {
    const { ui, setUi } = useSettingsStore.getState();
    if (patch.local !== undefined && patch.local !== ui.filesLocalDir) setUi({ filesLocalDir: patch.local });
    if (patch.remote !== undefined && patch.remote !== ui.filesRemoteDirs?.[connection.id]) {
      setUi({ filesRemoteDirs: { ...(ui.filesRemoteDirs ?? {}), [connection.id]: patch.remote } });
    }
  };
  const goLocal = async (p: string | null) => {
    const l = await local.load(p);
    if (l && l.path) remember({ local: l.path });
    return l;
  };
  const goRemote = async (p: string | null) => {
    const l = await remote.load(p);
    if (l) remember({ remote: l.path });
    return l;
  };

  useEffect(() => {
    const start = useSettingsStore.getState().ui.filesLocalDir ?? null;
    local.load(start).then((l) => {
      if (!l && start) local.load(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ssh's questions for this session, and every copy's progress.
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

  // Connect, then open the host's folder from last time, or its home.
  useEffect(() => {
    let live = true;
    setPhase("connecting");
    setFailure("");
    ipc
      .filesOpen(sessionId, connection.id)
      .then(async () => {
        if (!live) return;
        setPhase("ready");
        setPrompts([]);
        const last = useSettingsStore.getState().ui.filesRemoteDirs?.[connection.id];
        const l = await remote.load(last ?? null);
        if (!l && last) await remote.load(null);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, connection.id]);

  const answer = (p: FilesPrompt, value: string | null) => {
    setPrompts((list) => list.filter((x) => x.promptId !== p.promptId));
    ipc.filesAnswer(p.promptId, value).catch(() => {});
  };

  // ---------- copies ----------

  const update = (id: string, patch: Partial<Transfer>) =>
    setTransfers((list) => list.map((t) => (t.id === id ? { ...t, ...patch } : t)));

  /** Queue one copy; it starts when the ones before it are done. */
  const enqueue = (t: Omit<Transfer, "state" | "done">, run: () => Promise<void>, refresh: () => void) => {
    setTransfers((list) => [...list, { ...t, done: 0, state: "waiting" }]);
    queue.current = queue.current.then(async () => {
      if (cancelled.current.has(t.id)) return;
      update(t.id, { state: "running" });
      try {
        await run();
      } catch (e) {
        update(t.id, cancelled.current.has(t.id) ? { state: "cancelled" } : { state: "failed", error: String(e) });
      }
      refresh();
    });
  };

  /** Refresh a side if it still shows `dir` when a copy into it ends. */
  const refreshIfAt = (side: Side, dir: string) => () => {
    const p = latest.current[side];
    if (p.listing?.path === dir) p.load(dir);
  };

  /** Copy `entries` from one side into `dir` on the other, asking first if
   *  anything there would be replaced. */
  const copy = (from: Side, entries: FileEntry[], dir?: string) => {
    if (!entries.length || phase !== "ready") return;
    const toSide: Side = from === "local" ? "remote" : "local";
    const to = pane(toSide);
    const target = dir ?? to.listing?.path;
    if (target === undefined || target === "") return;
    const go = () => {
      for (const e of entries) {
        const id = crypto.randomUUID();
        const t = { id, name: e.name, dir: from === "local" ? ("up" as const) : ("down" as const), total: e.isDir ? null : e.size };
        const run = async () => {
          const r =
            from === "local"
              ? await ipc.filesPut(sessionId, id, e.path, target)
              : await ipc.filesGet(sessionId, id, e.path, target);
          update(id, { state: "done", done: r.bytes, total: r.bytes, skipped: r.skipped, skippedCount: r.skippedCount });
        };
        enqueue(t, run, refreshIfAt(toSide, target));
      }
    };
    const there = to.listing?.path === target ? new Set(to.listing.entries.map((x) => x.name)) : new Set<string>();
    const clashing = entries.filter((e) => there.has(e.name));
    if (clashing.length) {
      const names = clashing.map((e) => e.name);
      setInline({ side: toSide, ask: { kind: "replace", names, folders: clashing.some((e) => e.isDir), go } });
      return;
    }
    go();
  };

  /** Files dropped from the system's file manager: bytes, not paths. */
  const uploadDropped = (files: File[]) => {
    const dir = remote.listing?.path;
    if (!files.length || !dir || phase !== "ready") return;
    const go = () => {
      for (const file of files) {
        const id = crypto.randomUUID();
        enqueue(
          { id, name: file.name, dir: "up", total: file.size },
          async () => {
            await ipc.filesUploadBegin(sessionId, id, remoteJoin(dir, file.name));
            try {
              let offset = 0;
              while (offset < file.size) {
                if (cancelled.current.has(id)) throw new Error("cancelled");
                const chunk = new Uint8Array(await file.slice(offset, offset + UPLOAD_CHUNK).arrayBuffer());
                await ipc.filesUploadChunk(id, chunk);
                offset += chunk.length;
                update(id, { done: offset });
              }
              await ipc.filesUploadEnd(id);
            } catch (e) {
              ipc.filesCancel(id).catch(() => {});
              throw e;
            }
            update(id, { state: "done", done: file.size });
          },
          refreshIfAt("remote", dir),
        );
      }
    };
    const there = new Set(remote.listing?.entries.map((x) => x.name) ?? []);
    const clashes = files.filter((f) => there.has(f.name)).map((f) => f.name);
    if (clashes.length) return setInline({ side: "remote", ask: { kind: "replace", names: clashes, folders: false, go } });
    go();
  };

  const cancelTransfer = (t: Transfer) => {
    cancelled.current.add(t.id);
    if (t.state === "waiting") update(t.id, { state: "cancelled" });
    else ipc.filesCancel(t.id).catch(() => {});
  };

  // ---------- inline questions ----------

  const ask = (side: Side, next: Inline) => {
    setInline({ side, ask: next });
    setNameDraft(next.kind === "rename" ? next.entry.name : "");
  };

  const submitInline = async () => {
    if (!inline) return;
    const { side, ask: q } = inline;
    const p = pane(side);
    const here = p.listing?.path ?? "";
    const name = nameDraft.trim();
    const failed: string[] = [];
    try {
      if (q.kind === "replace") {
        setInline(null);
        q.go();
        return;
      }
      if (q.kind === "mkdir") {
        if (badName(name, side)) return;
        if (side === "local") await ipc.localMkdir(localJoin(here, name));
        else await ipc.filesMkdir(sessionId, remoteJoin(here, name));
      } else if (q.kind === "rename") {
        if (badName(name, side) || name === q.entry.name) return setInline(null);
        await ipc.filesRename(sessionId, q.entry.path, remoteJoin(here, name));
      } else if (q.kind === "delete") {
        // One by one, and on past a failure: a folder that is not empty
        // should not keep the files beside it.
        for (const e of q.entries) {
          await ipc.filesDelete(sessionId, e.path, e.isDir).catch((err) => failed.push(`${e.name}: ${err}`));
        }
      }
      setInline(null);
      await p.load(here);
      if (failed.length) p.setError(failed.join("\n"));
    } catch (e) {
      p.setError(String(e));
      setInline(null);
    }
  };

  // ---------- menus and keys ----------

  const otherDir = (side: Side) => pane(side === "local" ? "remote" : "local").listing?.path ?? "";

  const rowMenu = (side: Side, ev: React.MouseEvent, e: FileEntry) => {
    ev.preventDefault();
    const p = pane(side);
    const set = p.selected.has(e.path) ? p.chosen : [e];
    if (!p.selected.has(e.path)) p.setSelected(new Set([e.path]));
    const many = set.length > 1;
    const copyLabel =
      side === "local"
        ? `Upload ${many ? `${set.length} items ` : ""}to ${otherDir(side) || connection.name}`
        : `Download ${many ? `${set.length} items ` : ""}to ${otherDir(side) || "this computer"}`;
    const items: MenuItem[] = [];
    if (!many && e.isDir) items.push({ label: "Open", onClick: () => (side === "local" ? goLocal(e.path) : goRemote(e.path)) });
    if (phase === "ready" && otherDir(side)) items.push({ label: copyLabel, onClick: () => copy(side, set) });
    items.push({ label: "Copy path", onClick: () => navigator.clipboard.writeText(set.map((x) => x.path).join("\n")).catch(() => {}) });
    if (side === "remote") {
      if (!many) items.push({ label: "Rename…", onClick: () => ask("remote", { kind: "rename", entry: e }) });
      items.push(
        { separator: true, label: "" },
        {
          label: many ? `Delete ${set.length} items…` : e.isDir ? "Delete (if empty)…" : "Delete…",
          danger: true,
          onClick: () => ask("remote", { kind: "delete", entries: set }),
        },
      );
    }
    setMenu({ x: ev.clientX, y: ev.clientY, items });
  };

  const open = (side: Side, e: FileEntry) => {
    if (e.isDir) return side === "local" ? goLocal(e.path) : goRemote(e.path);
    copy(side, [e]);
  };

  const up = (side: Side) => {
    const p = pane(side);
    const parent = p.listing?.parent;
    if (parent === null || parent === undefined) return;
    if (side === "local") goLocal(parent);
    else goRemote(parent);
  };

  const onKey = (side: Side, ev: React.KeyboardEvent) => {
    const p = pane(side);
    if (inline || (ev.target as HTMLElement).tagName === "INPUT") return;
    if (ev.key === "Backspace") {
      ev.preventDefault();
      up(side);
    } else if (ev.key === "Enter" && p.chosen.length === 1) {
      ev.preventDefault();
      open(side, p.chosen[0]);
    } else if (ev.key === "Enter" && p.chosen.length > 1) {
      ev.preventDefault();
      copy(side, p.chosen);
    } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a") {
      ev.preventDefault();
      p.setSelected(new Set(p.listing?.entries.map((x) => x.path) ?? []));
    } else if (side === "remote" && ev.key === "Delete" && p.chosen.length) {
      ev.preventDefault();
      ask("remote", { kind: "delete", entries: p.chosen });
    } else if (side === "remote" && ev.key === "F2" && p.chosen.length === 1) {
      ev.preventDefault();
      ask("remote", { kind: "rename", entry: p.chosen[0] });
    } else if (ev.key === "F5") {
      ev.preventDefault();
      if (p.listing) p.load(p.listing.path);
    }
  };

  // ---------- drag between the sides ----------

  const onDragStart = (side: Side, ev: React.DragEvent, e: FileEntry) => {
    const p = pane(side);
    const set = p.selected.has(e.path) ? p.chosen : [e];
    if (!p.selected.has(e.path)) p.setSelected(new Set([e.path]));
    dragSource = { view: viewId, side, entries: set };
    ev.dataTransfer.effectAllowed = "copy";
    ev.dataTransfer.setData(DRAG_TYPE, side);
    ev.dataTransfer.setData("text/plain", set.map((x) => x.path).join("\n"));
  };

  /** Whether a drag over `side` is something it takes. */
  const accepts = (side: Side, ev: React.DragEvent) => {
    if (phase !== "ready") return false;
    if (ev.dataTransfer.types.includes(DRAG_TYPE)) return !!dragSource && dragSource.view === viewId && dragSource.side !== side;
    // From the system's file manager: only the host side, as bytes.
    return side === "remote" && ev.dataTransfer.types.includes("Files");
  };

  const paneProps = (side: Side) => ({
    onDragOver: (ev: React.DragEvent) => {
      if (!accepts(side, ev)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
      setDropping(side);
    },
    onDragLeave: (ev: React.DragEvent) => {
      if (!ev.currentTarget.contains(ev.relatedTarget as Node)) setDropping(null);
    },
    onDrop: (ev: React.DragEvent) => {
      ev.preventDefault();
      setDropping(null);
      if (!accepts(side, ev)) return;
      if (ev.dataTransfer.types.includes(DRAG_TYPE) && dragSource) {
        const src = dragSource;
        dragSource = null;
        copy(src.side, src.entries);
      } else if (side === "remote") {
        uploadDropped(Array.from(ev.dataTransfer.files));
      }
    },
  });

  // ---------- drawing ----------

  const inlineFor = (side: Side) => {
    if (!inline || inline.side !== side) return null;
    const q = inline.ask;
    const where = side === "local" ? "this computer" : "the server";
    return (
      <div className="host-files-inline">
        {q.kind === "delete" ? (
          <span>
            Delete {q.entries.length === 1 ? <strong>{q.entries[0].name}</strong> : `${q.entries.length} items`} from the server?
            This cannot be undone.{q.entries.some((e) => e.isDir) ? " Folders are deleted only if empty." : ""}
          </span>
        ) : q.kind === "replace" ? (
          <span>
            Replace {q.names.length === 1 ? <strong>{q.names[0]}</strong> : `${q.names.length} items`} on {where}?
            {q.folders ? " A folder is merged: files in it with the same name are replaced." : ""}
          </span>
        ) : (
          <input
            autoFocus
            value={nameDraft}
            placeholder={q.kind === "mkdir" ? "Folder name" : "New name"}
            spellCheck={false}
            onChange={(e) => setNameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitInline();
              if (e.key === "Escape") setInline(null);
            }}
          />
        )}
        <div className="form-inline">
          <button className={`btn${q.kind === "delete" ? " danger" : " primary"}`} onClick={submitInline}>
            {q.kind === "delete" ? "Delete" : q.kind === "replace" ? "Replace" : q.kind === "mkdir" ? "Create" : "Rename"}
          </button>
          <button className="btn" onClick={() => setInline(null)}>
            Cancel
          </button>
        </div>
      </div>
    );
  };

  const list = (side: Side) => {
    const p = pane(side);
    const l = p.listing;
    return (
      <>
        <div className="files-bar">
          <button
            className="space-panel-refresh"
            title="Up one folder (Backspace)"
            disabled={l?.parent === null || l?.parent === undefined}
            onClick={() => up(side)}
          >
            ↑
          </button>
          <input
            className="host-files-path"
            value={p.pathDraft}
            placeholder={side === "local" && l?.path === "" ? "Drives" : ""}
            spellCheck={false}
            onChange={(e) => p.setPathDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && p.pathDraft.trim()) (side === "local" ? goLocal : goRemote)(p.pathDraft.trim());
              if (e.key === "Escape") p.setPathDraft(l?.path ?? "");
            }}
            aria-label={side === "local" ? "Folder on this computer" : "Folder on the server"}
          />
          <button className="space-panel-refresh" title="Read again (F5)" disabled={!l} onClick={() => l && p.load(l.path)}>
            ↻
          </button>
        </div>
        {inlineFor(side)}
        {p.error && <div className="files-message host-files-error">{p.error}</div>}
        {l?.truncated && <div className="files-message">Showing the first 20,000 entries.</div>}
        <div className="files-cols">
          <span>Name</span>
          <span className="files-size">Size</span>
          <span className="files-date">Modified</span>
        </div>
        <div className="files-list" tabIndex={0} onKeyDown={(ev) => onKey(side, ev)}>
          <ScrollArea className="space-panel-list">
            {l && l.entries.length === 0 && !p.loading && (
              <div className="files-message">
                {side === "remote" ? "This folder is empty. Drop files here to upload." : "This folder is empty."}
              </div>
            )}
            {l?.entries.map((e) => (
              <button
                key={e.path}
                className={`file-row files-row${p.selected.has(e.path) ? " selected" : ""}${e.hidden ? " hidden-file" : ""}`}
                title={e.isLink ? `${e.path} (link)` : e.path}
                draggable={phase === "ready" && !(side === "local" && l.path === "")}
                onDragStart={(ev) => onDragStart(side, ev, e)}
                onDragEnd={() => (dragSource = null)}
                onClick={(ev) => p.select(e, ev)}
                onDoubleClick={() => open(side, e)}
                onContextMenu={(ev) => rowMenu(side, ev, e)}
              >
                <span className={`files-icon${e.isDir ? " dir" : ""}`}>{e.isDir ? <FolderIcon /> : <FileIcon />}</span>
                <span className={e.isDir ? "file-dir" : "file-name"}>
                  {e.name}
                  {e.isLink ? " ↗" : ""}
                </span>
                <span className="files-size">{formatSize(e.size)}</span>
                <span className="files-date">{formatDate(e.modified)}</span>
              </button>
            ))}
          </ScrollArea>
        </div>
      </>
    );
  };

  const remoteReady = phase === "ready";
  const running = transfers.some((t) => t.state === "running" || t.state === "waiting");

  return (
    <div className="files-view">
      <div className="files-panes">
        <section className={`files-pane${dropping === "local" ? " dropping" : ""}`} aria-label="This computer" {...paneProps("local")}>
          <div className="files-pane-head">
            <span className="files-pane-title">This computer</span>
            <div className="files-tools">
              <button
                className="btn"
                disabled={!remoteReady || !local.chosen.length || !remote.listing}
                title={remote.listing ? `Copy the selection to ${remote.listing.path} on ${connection.name}` : ""}
                onClick={() => copy("local", local.chosen)}
              >
                Upload →
              </button>
              <button className="btn" disabled={!local.listing?.path} onClick={() => ask("local", { kind: "mkdir" })}>
                New folder
              </button>
            </div>
          </div>
          {list("local")}
        </section>

        <section className={`files-pane${dropping === "remote" ? " dropping" : ""}`} aria-label={connection.name} {...paneProps("remote")}>
          <div className="files-pane-head">
            <span className="files-pane-title">{connection.name}</span>
            {remoteReady && (
              <div className="files-tools">
                <button
                  className="btn"
                  disabled={!remote.chosen.length || !local.listing?.path}
                  title={local.listing?.path ? `Copy the selection to ${local.listing.path}` : "Open a folder on this computer first"}
                  onClick={() => copy("remote", remote.chosen)}
                >
                  ← Download
                </button>
                <button className="btn" onClick={() => ask("remote", { kind: "mkdir" })}>
                  New folder
                </button>
                <button className="btn" onClick={() => fileInput.current?.click()} title="Pick files to upload here">
                  Upload…
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    uploadDropped(Array.from(e.target.files ?? []));
                    e.target.value = "";
                  }}
                />
              </div>
            )}
          </div>
          {prompts.map((p) => (
            <PromptBox key={p.promptId} prompt={p} onAnswer={(v) => answer(p, v)} />
          ))}
          {phase === "connecting" && prompts.length === 0 && <div className="files-message">Connecting…</div>}
          {phase === "failed" && (
            <div className="files-message">
              <div className="host-files-error">{failure}</div>
              <button className="btn" style={{ marginTop: 10 }} onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            </div>
          )}
          {remoteReady && list("remote")}
        </section>
      </div>

      {transfers.length > 0 && (
        <div className="host-files-transfers files-transfers">
          {transfers.map((t) => (
            <div key={t.id} className={`host-transfer ${t.state}`} title={t.error ?? (t.skipped?.length ? `Skipped:\n${t.skipped.join("\n")}` : "")}>
              <span className="host-transfer-dir">{t.dir === "up" ? "↑" : "↓"}</span>
              <span className="host-transfer-name">{t.name}</span>
              <span className="host-transfer-state">
                {t.state === "waiting"
                  ? "Waiting"
                  : t.state === "running"
                    ? t.total
                      ? `${Math.min(100, Math.floor((t.done / t.total) * 100))}%`
                      : formatSize(t.done)
                    : t.state === "done"
                      ? t.skippedCount
                        ? `Done, ${t.skippedCount} skipped`
                        : "Done"
                      : t.state === "cancelled"
                        ? "Cancelled"
                        : "Failed"}
              </span>
              {t.state === "running" || t.state === "waiting" ? (
                <button className="space-panel-refresh" title="Cancel" onClick={() => cancelTransfer(t)}>
                  ×
                </button>
              ) : null}
              {t.state === "running" && t.total ? (
                <span className="host-transfer-bar" style={{ width: `${Math.min(100, (t.done / t.total) * 100)}%` }} />
              ) : null}
              {t.state === "failed" && t.error ? <div className="host-transfer-error">{t.error}</div> : null}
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

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 3.5h4l1.5 1.5h7.5v8h-13z" fill="currentColor" opacity="0.85" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 1.5h6l3 3v10h-9z" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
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
              <button className="btn primary" onClick={() => onAnswer("yes")}>
                Yes
              </button>
              <button className="btn" onClick={() => onAnswer(null)}>
                No
              </button>
            </>
          ) : (
            <>
              <button className="btn primary" onClick={() => onAnswer(value)}>
                OK
              </button>
              <button className="btn" onClick={() => onAnswer(null)}>
                Cancel
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
