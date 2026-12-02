import { create } from "zustand";

/**
 * Broadcast: what is typed into any member terminal is also typed into every
 * other member, so one command reaches several servers at once.
 *
 * Kept for this session only, never saved. A broadcast that came back after a
 * restart would send keys to servers nobody had in mind, and the moment it
 * is turned on is the moment the user knows which terminals are in it.
 */
interface BroadcastState {
  /** Terminal ids, in the order they joined. */
  members: string[];
  toggle: (terminalId: string) => void;
  set: (terminalIds: string[]) => void;
  stop: () => void;
}

export const useBroadcastStore = create<BroadcastState>((set, get) => ({
  members: [],
  toggle: (id) =>
    set({
      members: get().members.includes(id)
        ? get().members.filter((x) => x !== id)
        : [...get().members, id],
    }),
  set: (ids) => set({ members: [...new Set(ids)] }),
  stop: () => set({ members: [] }),
}));

/** The other members a keystroke in `terminalId` should also go to; none
 *  when it is not a member itself. */
export function broadcastTargets(terminalId: string): string[] {
  const { members } = useBroadcastStore.getState();
  return members.includes(terminalId) ? members.filter((x) => x !== terminalId) : [];
}
