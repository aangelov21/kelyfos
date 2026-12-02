import { create } from "zustand";

import { ipc } from "./ipc";
import { useConnectionsStore } from "../stores/connections";
import { useSettingsStore } from "../stores/settings";
import { useSnippetsStore } from "../stores/snippets";

/**
 * When sync runs: on launch, every few minutes, and on "Sync now". Each run
 * reads the file, merges, updates this computer and writes the file back
 * (modules/sync); afterwards the hosts and snippets are reloaded so the
 * sidebar shows what arrived.
 */
const EVERY_MS = 5 * 60_000;

interface SyncState {
  status: string;
  running: boolean;
}

export const useSyncStore = create<SyncState>(() => ({ status: "", running: false }));

export async function syncNow() {
  const folder = useSettingsStore.getState().ui.syncFolder ?? "";
  if (!folder || useSyncStore.getState().running) return;
  useSyncStore.setState({ running: true, status: "Syncing…" });
  try {
    const r = await ipc.syncNow(folder);
    await Promise.all([useConnectionsStore.getState().load(), useSnippetsStore.getState().load()]);
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    useSyncStore.setState({
      status: `Synced at ${time}: ${r.hosts} hosts, ${r.snippets} snippets${
        r.received ? `, ${r.received} changes received` : ""
      }.`,
    });
  } catch (e) {
    useSyncStore.setState({ status: String(e) });
  } finally {
    useSyncStore.setState({ running: false });
  }
}

let started = false;

/** Started after boot: a computer with no sync folder set does nothing. */
export function startSync() {
  if (started) return;
  started = true;
  void syncNow();
  window.setInterval(() => void syncNow(), EVERY_MS);
}
