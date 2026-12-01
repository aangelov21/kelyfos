import type { Connection } from "./types";
import { useTerminalsStore } from "../stores/terminals";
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

/**
 * Open a saved connection as a terminal in the currently active workspace, in
 * whichever pane has the focus (the layout adds new tabs to the active tabset).
 * With no workspace open it falls back to an auto-created "Terminals" one.
 */
export async function openConnectionTerminal(c: Connection) {
  const wsState = useWorkspacesStore.getState();
  let ws = wsState.workspaces.find((w) => w.id === wsState.activeId);
  if (!ws) {
    ws =
      wsState.workspaces.find((w) => w.name === "Terminals") ??
      (await wsState.save({
        id: "",
        name: "Terminals",
        description: "Standalone terminals",
        tags: [],
        icon: "terminal",
        layout: null,
        createdAt: "",
        updatedAt: "",
      }));
  }
  await useTerminalsStore.getState().save({
    id: "",
    workspaceId: ws.id,
    connectionId: c.id,
    title: c.name,
    startupTasks: [],
    sortOrder: 0,
    shell: "",
  });
  wsState.open(ws.id);
}
