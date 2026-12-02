import { create } from "zustand";

/**
 * Whether the Files panel is open in the hosts area, and for which host.
 * Session-only on purpose: a panel restored at launch would connect, and maybe
 * ask for a password, before the user has done anything.
 */
interface HostFilesState {
  open: boolean;
  /** The host being browsed; null shows the host picker. */
  connectionId: string | null;
  show: (connectionId: string | null) => void;
  choose: (connectionId: string) => void;
  close: () => void;
}

export const useHostFilesStore = create<HostFilesState>((set) => ({
  open: false,
  connectionId: null,
  show: (connectionId) => set({ open: true, connectionId }),
  choose: (connectionId) => set({ connectionId }),
  close: () => set({ open: false }),
}));
