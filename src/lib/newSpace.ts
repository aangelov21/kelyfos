import { open as openFileDialog } from "@tauri-apps/plugin-dialog";

import { folderName, isSpace } from "./spaces";
import { getWorkspace } from "./workspaceHandles";
import { useTerminalsStore } from "../stores/terminals";
import { useWorkspacesStore } from "../stores/workspaces";

/** A folder chosen in the system dialog, or null when it was cancelled. */
export async function pickFolder(): Promise<string | null> {
  const picked = await openFileDialog({ directory: true, multiple: false });
  return typeof picked === "string" ? picked : null;
}

/** Compared the way Windows and macOS file systems do by default: without
 *  regard to case, and with no trailing separator. */
function sameFolder(a: string, b: string) {
  const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Open a project folder as a space: the space already made for it if there is
 * one, so picking the same folder twice does not make a second; otherwise a
 * new space named after the folder.
 */
export async function openFolderAsSpace(folder: string) {
  const store = useWorkspacesStore.getState();
  const existing = store.workspaces.find((w) => isSpace(w) && w.folder && sameFolder(w.folder, folder));
  if (existing) {
    store.open(existing.id);
    return existing;
  }
  const saved = await store.save({
    id: "",
    name: folderName(folder),
    description: "",
    icon: "folder",
    tags: [],
    layout: null,
    kind: "space",
    folder,
    createdAt: "",
    updatedAt: "",
  });
  store.open(saved.id);
  return saved;
}

/**
 * ＋ in Spaces: a new space at once, with no dialog, the way Herdr opens a
 * workspace. Its terminal starts where you were (where the tab in front of the
 * space you came from is now, else that space's folder, else home), and the
 * space has no name: it is called after the folder its terminal is in, and
 * follows it (lib/followSpaces.ts) until it is given one (Edit…).
 */
export async function newSpaceHere() {
  const ws = useWorkspacesStore.getState();
  const fromId =
    [ws.activeId, ws.lastSpaceId].find((id) => {
      const w = id ? ws.workspaces.find((x) => x.id === id) : undefined;
      return !!w && isSpace(w);
    }) ?? null;
  const from = fromId ? ws.workspaces.find((w) => w.id === fromId) : undefined;
  const tab = fromId ? (getWorkspace(fromId)?.activeTerminal() ?? null) : null;
  const terminals = useTerminalsStore.getState();
  const here = (tab ? terminals.liveCwds[tab] : undefined) || from?.folder || "";
  const saved = await ws.save({
    id: "",
    name: "",
    description: "",
    icon: "folder",
    tags: [],
    layout: null,
    kind: "space",
    folder: here,
    createdAt: "",
    updatedAt: "",
  });
  const id = crypto.randomUUID();
  if (here) terminals.setCwd(id, here);
  await terminals.save({
    id,
    workspaceId: saved.id,
    connectionId: null,
    title: "Terminal",
    startupTasks: [],
    sortOrder: 0,
    shell: "",
  });
  useWorkspacesStore.getState().open(saved.id);
  return saved;
}

/** "Open folder…": pick one, then open it as a space. */
export async function pickFolderAsSpace() {
  const folder = await pickFolder();
  if (folder) await openFolderAsSpace(folder);
}
