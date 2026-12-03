import { ipc } from "./ipc";
import { isAutoSpace } from "./spaces";
import type { Workspace } from "./types";
import { useTerminalsStore } from "../stores/terminals";
import { useWorkspacesStore } from "../stores/workspaces";

/**
 * A space without a name follows its first terminal, the way Herdr labels a
 * workspace: its folder becomes the repository that terminal is in (or the
 * folder itself, outside a repository), and the sidebar calls it by that
 * folder's name. Naming the space (Edit…) stops this; clearing the name starts
 * it again.
 *
 * The directory comes from the shell itself (OSC 7, see shell_integration and
 * XtermView), so a `cd` shows up at the next prompt. A shell that does not
 * report it (cmd, fish) is asked through the process instead, every few
 * seconds while the window has focus; PowerShell's own `cd` is invisible that
 * way, which is why it reports instead.
 */

/** How often a terminal that never reported its directory is asked. */
const POLL_MS = 5_000;

const sameFolder = (a: string, b: string) => {
  const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
};

/** The terminal a space follows: its first, as listed. */
function leadTerminal(spaceId: string) {
  return useTerminalsStore.getState().byWorkspace[spaceId]?.[0]?.id;
}

/** Directory last applied per space, so the same report does nothing twice. */
const applied = new Map<string, string>();

async function follow(space: Workspace, cwd: string) {
  if (applied.get(space.id) === cwd) return;
  applied.set(space.id, cwd);
  const folder = (await ipc.gitRepoRoot(cwd).catch(() => null)) ?? cwd;
  // Read again: the space may have been named, or changed, meanwhile.
  const current = useWorkspacesStore.getState().workspaces.find((w) => w.id === space.id);
  if (!current || !isAutoSpace(current) || (current.folder && sameFolder(current.folder, folder))) return;
  await useWorkspacesStore.getState().save({ ...current, folder }).catch(() => {});
}

let started = false;

export function startFollowingSpaces() {
  if (started) return;
  started = true;

  const check = () => {
    const { workspaces, openIds } = useWorkspacesStore.getState();
    const { liveCwds } = useTerminalsStore.getState();
    for (const w of workspaces) {
      if (!openIds.includes(w.id) || !isAutoSpace(w)) continue;
      const lead = leadTerminal(w.id);
      const cwd = lead ? liveCwds[lead] : undefined;
      if (cwd) void follow(w, cwd);
    }
  };
  useTerminalsStore.subscribe((s, prev) => {
    if (s.liveCwds !== prev.liveCwds || s.byWorkspace !== prev.byWorkspace) check();
  });
  useWorkspacesStore.subscribe((s, prev) => {
    if (s.workspaces !== prev.workspaces || s.openIds !== prev.openIds) check();
  });

  // Shells that do not report: ask the process, only for unnamed open spaces.
  window.setInterval(async () => {
    if (!document.hasFocus()) return;
    const { workspaces, openIds } = useWorkspacesStore.getState();
    for (const w of workspaces) {
      if (!openIds.includes(w.id) || !isAutoSpace(w)) continue;
      const lead = leadTerminal(w.id);
      if (!lead || useTerminalsStore.getState().reported.has(lead)) continue;
      const cwd = await ipc.ptyCwd(lead).catch(() => null);
      if (cwd) useTerminalsStore.getState().setLiveCwd(lead, cwd, false);
    }
  }, POLL_MS);
}

/** `file://host/path` (OSC 7) → a path as the system writes it. */
export function pathFromOsc7(data: string): string | null {
  const m = data.match(/^file:\/\/[^/]*(\/.*)$/);
  if (!m) return null;
  let path = m[1];
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not percent-encoded (PowerShell writes the path as it is): keep it.
  }
  // Windows: "/C:/Users/x" → "C:\Users\x".
  if (/^\/[A-Za-z]:\//.test(path)) return path.slice(1).replace(/\//g, "\\");
  return path;
}
