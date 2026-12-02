import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { Workspace } from "../lib/types";

/** Which half of the app is in front; see `isSpace` in lib/spaces. */
export type AppMode = "spaces" | "hosts";

const modeOf = (w: Workspace | undefined): AppMode =>
  w?.kind === "hosts" ? "hosts" : "spaces";

interface WorkspacesState {
  workspaces: Workspace[];
  openIds: string[];
  activeId: string | null;
  /**
   * Follows the active workspace's kind, so reaching a host's tab from
   * anywhere (the palette, a snippet run) lands in hosts mode, and opening a
   * space lands in spaces mode. Set directly only by the switch, and then with
   * no workspace in front when that side has none to show.
   */
  mode: AppMode;
  /** The space to go back to when leaving hosts mode. */
  lastSpaceId: string | null;
  setMode: (mode: AppMode) => void;
  search: string;
  load: () => Promise<void>;
  restoreSession: () => Promise<void>;
  open: (id: string) => void;
  close: (id: string) => void;
  setActive: (id: string) => void;
  save: (w: Workspace) => Promise<Workspace>;
  remove: (id: string) => Promise<void>;
  duplicate: (id: string) => Promise<void>;
  saveLayout: (id: string, layout: unknown) => void;
  setSearch: (s: string) => void;
}

function persistSession(_openIds: string[], activeId: string | null) {
  ipc.stateSet("active_workspace", activeId);
}

const layoutSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const useWorkspacesStore = create<WorkspacesState>((set, get) => ({
  workspaces: [],
  openIds: [],
  activeId: null,
  mode: "spaces",
  lastSpaceId: null,
  search: "",

  load: async () => {
    set({ workspaces: await ipc.workspacesList() });
  },

  restoreSession: async () => {
    // Only the active workspace is restored — the sidebar is the switcher.
    const activeId = await ipc.stateGet<string>("active_workspace");
    const restored = activeId ? get().workspaces.find((w) => w.id === activeId) : undefined;
    const mode = modeOf(restored);
    set({
      openIds: restored ? [restored.id] : [],
      activeId: restored ? restored.id : null,
      mode,
      lastSpaceId: restored && mode === "spaces" ? restored.id : null,
    });
  },

  open: (id) => {
    const { openIds, workspaces, lastSpaceId } = get();
    const next = openIds.includes(id) ? openIds : [...openIds, id];
    const mode = modeOf(workspaces.find((w) => w.id === id));
    set({
      openIds: next,
      activeId: id,
      mode,
      lastSpaceId: mode === "spaces" ? id : lastSpaceId,
    });
    persistSession(next, id);
  },

  close: (id) => {
    const { openIds, activeId, workspaces, lastSpaceId } = get();
    const next = openIds.filter((x) => x !== id);
    // The next one in front is of the same kind: closing a space must not
    // drop the user into the hosts area, which is the other half of the app.
    const kind = modeOf(workspaces.find((w) => w.id === id));
    const sameKind = next.filter((x) => modeOf(workspaces.find((w) => w.id === x)) === kind);
    const nextActive = activeId === id ? sameKind[sameKind.length - 1] ?? null : activeId;
    set({
      openIds: next,
      activeId: nextActive,
      lastSpaceId: lastSpaceId === id ? (kind === "spaces" ? nextActive : null) : lastSpaceId,
    });
    persistSession(next, nextActive);
  },

  setMode: (mode) => {
    const { workspaces, lastSpaceId } = get();
    if (mode === get().mode) return;
    const target =
      mode === "hosts"
        ? workspaces.find((w) => w.kind === "hosts")
        : workspaces.find((w) => w.id === lastSpaceId && w.kind !== "hosts");
    if (target) {
      get().open(target.id);
      return;
    }
    // Nothing to show on that side yet: its home view stands in.
    set({ mode, activeId: null });
    persistSession(get().openIds, null);
  },

  setActive: (id) => {
    set({ activeId: id });
    persistSession(get().openIds, id);
  },

  save: async (w) => {
    const saved = await ipc.workspacesSave(w);
    await get().load();
    return saved;
  },

  remove: async (id) => {
    await ipc.workspacesDelete(id);
    get().close(id);
    await get().load();
  },

  duplicate: async (id) => {
    await ipc.workspaceDuplicate(id);
    await get().load();
  },

  saveLayout: (id, layout) => {
    // Update local copy immediately; write-through debounced.
    set({
      workspaces: get().workspaces.map((w) => (w.id === id ? { ...w, layout } : w)),
    });
    const prev = layoutSaveTimers.get(id);
    if (prev) clearTimeout(prev);
    layoutSaveTimers.set(
      id,
      setTimeout(() => {
        const w = get().workspaces.find((x) => x.id === id);
        if (w) ipc.workspacesSave(w);
      }, 500)
    );
  },

  setSearch: (search) => set({ search }),
}));
