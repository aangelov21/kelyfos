import { create } from "zustand";

/**
 * Files tabs: a host's files beside this computer's, as a tab in the hosts
 * area next to its terminals (components/files/FilesView).
 *
 * Kept for the session only, on purpose. A tab restored at launch would
 * connect, and maybe ask for a password, before the user has done anything,
 * so the next launch drops them: the layout still lists the tab, and
 * WorkspaceView prunes any tab that neither a terminal nor this store owns.
 */
export interface FileTab {
  id: string;
  workspaceId: string;
  connectionId: string;
}

interface FileTabsState {
  tabs: FileTab[];
  add: (tab: FileTab) => void;
  close: (id: string) => void;
}

export const useFileTabsStore = create<FileTabsState>((set) => ({
  tabs: [],
  add: (tab) => set((s) => ({ tabs: [...s.tabs, tab] })),
  close: (id) => set((s) => ({ tabs: s.tabs.filter((t) => t.id !== id) })),
}));
