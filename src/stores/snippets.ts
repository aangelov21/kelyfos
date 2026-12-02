import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type { Snippet } from "../lib/types";

export function emptySnippet(): Snippet {
  return {
    id: "",
    name: "",
    command: "",
    description: "",
    tags: [],
    targets: [],
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  };
}

interface SnippetsState {
  snippets: Snippet[];
  load: () => Promise<void>;
  save: (s: Snippet) => Promise<Snippet>;
  remove: (id: string) => Promise<void>;
  duplicate: (id: string) => Promise<void>;
}

export const useSnippetsStore = create<SnippetsState>((set, get) => ({
  snippets: [],

  load: async () => {
    set({ snippets: await ipc.snippetsList() });
  },

  save: async (s) => {
    const saved = await ipc.snippetsSave(s);
    await get().load();
    return saved;
  },

  remove: async (id) => {
    await ipc.snippetsDelete(id);
    await get().load();
  },

  duplicate: async (id) => {
    const src = get().snippets.find((s) => s.id === id);
    if (!src) return;
    await ipc.snippetsSave({ ...src, id: "", name: `${src.name} (copy)`, createdAt: "" });
    await get().load();
  },
}));
