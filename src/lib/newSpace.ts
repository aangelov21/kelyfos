import { open as openFileDialog } from "@tauri-apps/plugin-dialog";

import { folderName, isSpace } from "./spaces";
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

/** "Open folder…": pick one, then open it as a space. */
export async function pickFolderAsSpace() {
  const folder = await pickFolder();
  if (folder) await openFolderAsSpace(folder);
}
