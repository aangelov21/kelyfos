import type { Connection, Workspace } from "./types";
import { emptyConnection, useConnectionsStore } from "../stores/connections";
import { useFileTabsStore } from "../stores/fileTabs";
import { setRunOnce, takeRunOnce, useTerminalsStore } from "../stores/terminals";
import { useWorkspacesStore } from "../stores/workspaces";
import { getWorkspace, whenWorkspaceReady } from "./workspaceHandles";

/**
 * Terminals of a connection that are on screen right now: those in a workspace
 * that is open, since every open workspace keeps all its terminals mounted.
 * A terminal saved in a closed workspace has no session behind it.
 *
 * The active workspace's come first, so "go to it" prefers the one in view.
 */
export function openTerminalsOf(connectionId: string) {
  const { openIds, activeId } = useWorkspacesStore.getState();
  const { byWorkspace } = useTerminalsStore.getState();
  const ordered = activeId
    ? [activeId, ...openIds.filter((id) => id !== activeId)]
    : openIds;
  return ordered.flatMap((workspaceId) =>
    (byWorkspace[workspaceId] ?? [])
      .filter((t) => t.connectionId === connectionId)
      .map((t) => ({ workspaceId, terminalId: t.id }))
  );
}

/**
 * What a click on a host does: bring its tab forward when it already has one,
 * otherwise open it. A single click has to be safe to repeat, so it never
 * stacks a second session on a host that is already open; a deliberate second
 * one is "Open new session" in the context menu.
 */
export function goToConnection(c: Connection) {
  const [first] = openTerminalsOf(c.id);
  if (!first) return openConnectionTerminal(c);

  const ws = useWorkspacesStore.getState();
  if (ws.activeId !== first.workspaceId) ws.open(first.workspaceId);
  const handle = getWorkspace(first.workspaceId);
  if (handle) handle.focusTerminal(first.terminalId);
  else whenWorkspaceReady(first.workspaceId, (h) => h.focusTerminal(first.terminalId));
}

const blankWorkspace = (w: Pick<Workspace, "name" | "description" | "icon" | "kind">): Workspace => ({
  id: "",
  tags: [],
  layout: null,
  folder: "",
  createdAt: "",
  updatedAt: "",
  ...w,
});

/**
 * Where every ssh session opens: the hosts area, the one workspace of kind
 * "hosts", shown in hosts mode. Created the first time a host is opened, so
 * it exists only for people who use hosts. A new tab goes to whichever of its
 * panes has the focus (the layout adds new tabs to the active tabset).
 */
export async function hostsArea() {
  const wsState = useWorkspacesStore.getState();
  return (
    wsState.workspaces.find((w) => w.kind === "hosts") ??
    (await wsState.save(
      blankWorkspace({ name: "Hosts", description: "SSH sessions", icon: "server", kind: "hosts" })
    ))
  );
}

/**
 * Where a local terminal opened from outside the grid goes: the active space,
 * else the last one, else an auto-created "Terminals" space, so opening a
 * shell never starts with "make a space".
 */
export async function targetSpace() {
  const wsState = useWorkspacesStore.getState();
  const space = (id: string | null) =>
    wsState.workspaces.find((w) => w.id === id && w.kind !== "hosts");
  return (
    space(wsState.activeId) ??
    space(wsState.lastSpaceId) ??
    wsState.workspaces.find((w) => w.name === "Terminals" && w.kind !== "hosts") ??
    (await wsState.save(
      blankWorkspace({
        name: "Terminals",
        description: "Standalone terminals",
        icon: "terminal",
        kind: "space",
      })
    ))
  );
}

export interface OpenOptions {
  /** Tab title; the host's name otherwise. */
  title?: string;
  /** Typed once the session is ready, on this first open only. */
  runOnce?: string;
  /** "sftp" opens the host in OpenSSH's sftp instead of a shell (see
   *  SFTP_PROGRAM in pty/mod.rs). */
  shell?: string;
}

async function openTerminalIn(connection: Connection | null, opts: OpenOptions = {}) {
  const ws = connection ? await hostsArea() : await targetSpace();
  // The id is chosen here rather than by the backend so the command is already
  // waiting under it when the view mounts, and saving is what mounts the view.
  const id = crypto.randomUUID();
  if (opts.runOnce) setRunOnce(id, opts.runOnce);
  try {
    await useTerminalsStore.getState().save({
      id,
      workspaceId: ws.id,
      connectionId: connection?.id ?? null,
      title: opts.title ?? connection?.name ?? "Terminal",
      startupTasks: [],
      sortOrder: 0,
      shell: opts.shell ?? "",
    });
  } catch (e) {
    takeRunOnce(id);
    throw e;
  }
  useWorkspacesStore.getState().open(ws.id);
}

/** Open a saved connection as a new terminal in the hosts area. */
export function openConnectionTerminal(c: Connection, opts?: OpenOptions) {
  return openTerminalIn(c, opts);
}

/** A local shell in a new tab, for when there is no grid to press ＋ in. */
export function openLocalTerminal() {
  return openTerminalIn(null);
}

export interface QuickTarget {
  host: string;
  username: string;
  port: number;
}

/**
 * The saved host an address typed into quick connect already is. The host
 * compares case-insensitively, as DNS does; username and port exactly.
 */
export function findSavedHost(target: QuickTarget, connections: Connection[]) {
  const host = target.host.toLowerCase();
  return connections.find(
    (c) =>
      c.host.toLowerCase() === host &&
      c.username === target.username &&
      c.port === target.port
  );
}

/**
 * Quick connect: the saved host with this address if there is one, otherwise
 * a new one saved under its own address and opened.
 *
 * Saved, rather than connected to without a record, because every terminal
 * names the connection it runs: that is what reconnects it, restores it after
 * a restart, and lists it in the sidebar. An unsaved session would need a
 * second path through all three. Rejects with the backend's message when the
 * address is refused, so the caller can show why.
 */
export async function quickConnect(target: QuickTarget) {
  const { connections, save } = useConnectionsStore.getState();
  const existing = findSavedHost(target, connections);
  if (existing) {
    await goToConnection(existing);
    return;
  }
  const saved = await save({
    ...emptyConnection(),
    name: target.host,
    host: target.host,
    username: target.username,
    port: target.port,
  });
  await openConnectionTerminal(saved);
}

/**
 * The host's files beside this computer's, in a tab of the hosts area. Like
 * a click on the host, it goes to the tab already open for it rather than
 * stacking a second session; closing the tab ends the session.
 */
export async function openHostFiles(c: Connection) {
  const ws = await hostsArea();
  const existing = useFileTabsStore.getState().tabs.find((t) => t.connectionId === c.id && t.workspaceId === ws.id);
  const id = existing?.id ?? crypto.randomUUID();
  if (!existing) useFileTabsStore.getState().add({ id, workspaceId: ws.id, connectionId: c.id });
  const wsState = useWorkspacesStore.getState();
  if (wsState.activeId !== ws.id) wsState.open(ws.id);
  // A new tab is selected as it is added; an existing one is brought forward.
  if (existing) {
    const handle = getWorkspace(ws.id);
    if (handle) handle.focusTerminal(id);
    else whenWorkspaceReady(ws.id, (h) => h.focusTerminal(id));
  }
}
