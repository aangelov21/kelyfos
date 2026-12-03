import { useCallback, useEffect, useState } from "react";

import { ipc } from "../../lib/ipc";
import { spaceName } from "../../lib/spaces";
import type { DirEntry, GitChange, GitStatus, Workspace } from "../../lib/types";
import { useTerminalsStore } from "../../stores/terminals";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ContextMenu, type MenuItem } from "../common/ContextMenu";
import { ScrollArea } from "../common/ScrollArea";

export type SpacePanelKind = "changes" | "files";

interface Props {
  space: Workspace;
  kind: SpacePanelKind;
  onKind: (k: SpacePanelKind) => void;
  onClose: () => void;
}

/** Status letters as words, for the tooltip and the screen reader. */
const STATUS: Record<string, string> = {
  M: "Modified",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  U: "Conflict",
  "?": "Untracked",
};

/** How often the changes list is read again while it is on screen. */
const STATUS_POLL_MS = 4_000;

/**
 * The project beside its terminals: what changed in its folder (Changes) and
 * what is in it (Files). Everything is read through commands that take the
 * space's id and stay inside its folder (modules/space_files).
 */
export function SpacePanel({ space, kind, onKind, onClose }: Props) {
  return (
    <aside className="space-panel" aria-label={`${spaceName(space)} panel`}>
      <div className="space-panel-tabs" role="tablist">
        <button role="tab" aria-selected={kind === "changes"} className={kind === "changes" ? "active" : ""} onClick={() => onKind("changes")}>
          Changes
        </button>
        <button role="tab" aria-selected={kind === "files"} className={kind === "files" ? "active" : ""} onClick={() => onKind("files")}>
          Files
        </button>
        <button className="space-panel-close" title="Close panel" onClick={onClose}>×</button>
      </div>
      {kind === "changes" ? <ChangesView space={space} /> : <FilesView space={space} />}
    </aside>
  );
}

function ChangesView({ space }: { space: Workspace }) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<{ change: GitChange; staged: boolean } | null>(null);
  const [diff, setDiff] = useState("");

  const refresh = useCallback(() => {
    ipc
      .spaceGitStatus(space.id)
      .then((s) => {
        setStatus(s);
        setError("");
      })
      .catch((e) => setError(String(e)));
  }, [space.id]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(() => {
      if (document.hasFocus()) refresh();
    }, STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    setDiff("");
    ipc
      .spaceGitDiff(space.id, open.change.path, open.staged)
      .then(setDiff)
      .catch((e) => setDiff(String(e)));
  }, [space.id, open]);

  if (error) return <div className="space-panel-empty">{error}</div>;
  if (!status) return <div className="space-panel-empty">Reading…</div>;
  if (status.branch === null) {
    return <div className="space-panel-empty">This folder is not a git repository.</div>;
  }

  const staged = status.changes.filter((c) => c.index !== " " && c.index !== "?");
  const unstaged = status.changes.filter((c) => c.worktree !== " " && c.index !== "?");
  const untracked = status.changes.filter((c) => c.index === "?");

  const group = (title: string, list: GitChange[], isStaged: boolean) =>
    list.length > 0 && (
      <div className="change-group" key={title}>
        <div className="change-group-title">
          {title} <span>{list.length}</span>
        </div>
        {list.map((c) => {
          const letter = isStaged ? c.index : c.index === "?" ? "?" : c.worktree;
          const slash = c.path.lastIndexOf("/");
          const selected = open?.change.path === c.path && open.staged === isStaged;
          return (
            <button
              key={`${title}:${c.path}`}
              className={`change-row${selected ? " selected" : ""}`}
              title={`${STATUS[letter] ?? letter}: ${c.path}`}
              onClick={() => setOpen(selected ? null : { change: c, staged: isStaged })}
            >
              <span className={`change-letter s-${letter === "?" ? "u" : letter.toLowerCase()}`}>{letter === "?" ? "U" : letter}</span>
              <span className="change-name">{c.path.slice(slash + 1)}</span>
              {slash > 0 && <span className="change-dir">{c.path.slice(0, slash)}</span>}
            </button>
          );
        })}
      </div>
    );

  return (
    <div className="space-panel-body">
      <div className="space-panel-head">
        <span className="space-branch">{status.branch}</span>
        <span className="space-panel-count">
          {status.changes.length ? `${status.changes.length} changed` : "No changes"}
          {status.truncated ? " (first 1,000)" : ""}
        </span>
        <button className="space-panel-refresh" title="Read again" onClick={refresh}>↻</button>
      </div>
      <ScrollArea className="space-panel-list">
        {group("Staged", staged, true)}
        {group("Changes", unstaged, false)}
        {group("Untracked", untracked, false)}
      </ScrollArea>
      {open && (
        <div className="diff-view">
          <div className="diff-title">
            {open.change.path}
            {open.staged ? " (staged)" : ""}
          </div>
          <pre className="diff-text">
            {diff
              ? diff.split("\n").map((line, i) => (
                  <span
                    key={i}
                    className={
                      line.startsWith("+") && !line.startsWith("+++")
                        ? "add"
                        : line.startsWith("-") && !line.startsWith("---")
                          ? "del"
                          : line.startsWith("@@")
                            ? "hunk"
                            : undefined
                    }
                  >
                    {line}
                    {"\n"}
                  </span>
                ))
              : "Reading…"}
          </pre>
        </div>
      )}
    </div>
  );
}

function FilesView({ space }: { space: Workspace }) {
  const [children, setChildren] = useState<Record<string, DirEntry[]>>({});
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

  const load = useCallback(
    (rel: string) =>
      ipc
        .spaceListDir(space.id, rel)
        .then((list) => setChildren((prev) => ({ ...prev, [rel]: list })))
        .catch((e) => setError(String(e))),
    [space.id]
  );

  useEffect(() => {
    setChildren({});
    setExpanded([]);
    setError("");
    load("");
  }, [load]);

  const toggle = (rel: string) => {
    if (expanded.includes(rel)) {
      setExpanded(expanded.filter((x) => x !== rel));
      return;
    }
    setExpanded([...expanded, rel]);
    if (!children[rel]) load(rel);
  };

  /** A local terminal in this space, started in the given folder. */
  const terminalHere = async (rel: string) => {
    const id = crypto.randomUUID();
    const sep = space.folder.includes("\\") ? "\\" : "/";
    const dir = rel ? `${space.folder.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}` : space.folder;
    useTerminalsStore.getState().setCwd(id, dir);
    await useTerminalsStore.getState().save({
      id,
      workspaceId: space.id,
      connectionId: null,
      title: rel ? rel.split("/").pop() ?? "Terminal" : "Terminal",
      startupTasks: [],
      sortOrder: 0,
      shell: "",
    });
    useWorkspacesStore.getState().open(space.id);
  };

  const rows = (rel: string, depth: number): React.ReactNode =>
    (children[rel] ?? []).map((e) => {
      const path = rel ? `${rel}/${e.name}` : e.name;
      const isOpen = expanded.includes(path);
      return (
        <div key={path}>
          <button
            className="file-row"
            style={{ paddingLeft: 10 + depth * 14 }}
            title={e.isDir ? path : `${path}\nDouble-click to open`}
            onClick={() => e.isDir && toggle(path)}
            onDoubleClick={() => {
              if (!e.isDir) ipc.spaceOpenFile(space.id, path).catch((err) => setError(String(err)));
            }}
            onContextMenu={(ev) => {
              ev.preventDefault();
              setMenu({
                x: ev.clientX,
                y: ev.clientY,
                items: e.isDir
                  ? [{ label: "Open terminal here", onClick: () => terminalHere(path) }]
                  : [
                      { label: "Open", onClick: () => ipc.spaceOpenFile(space.id, path).catch((err) => setError(String(err))) },
                      { label: "Open terminal in its folder", onClick: () => terminalHere(rel) },
                    ],
              });
            }}
          >
            <span className="file-caret">{e.isDir ? (isOpen ? "▾" : "▸") : ""}</span>
            <span className={e.isDir ? "file-dir" : "file-name"}>{e.name}</span>
          </button>
          {e.isDir && isOpen && rows(path, depth + 1)}
        </div>
      );
    });

  return (
    <div className="space-panel-body">
      <div className="space-panel-head">
        <span className="space-panel-count" title={space.folder}>{space.folder}</span>
        <button className="space-panel-refresh" title="Read again" onClick={() => { setChildren({}); load(""); expanded.forEach(load); }}>↻</button>
      </div>
      {error && <div className="space-panel-empty">{error}</div>}
      <ScrollArea className="space-panel-list">{rows("", 0)}</ScrollArea>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}
