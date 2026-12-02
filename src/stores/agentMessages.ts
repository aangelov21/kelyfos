import { create } from "zustand";

import { getTerminalHandle } from "../lib/terminalHandles";
import { useAgentsStore } from "./agents";

/**
 * Messages typed into a Claude session's prompt on the user's behalf, from the
 * sidebar's Agents list.
 *
 * A message is delivered only while its agent is idle. Typed into a running
 * Claude it would queue in Claude's own composer, which is harmless; typed
 * into a permission prompt it would *answer* it, since those take single keys.
 * So anything but idle waits here, and goes out once the agent is free.
 */
export interface QueuedMessage {
  id: string;
  text: string;
  queuedAt: number;
}

export interface SendResult {
  sent: string[];
  queued: string[];
}

interface AgentMessagesState {
  /** Waiting messages per terminal, oldest first. */
  queued: Record<string, QueuedMessage[]>;
  send: (terminalIds: string[], text: string) => SendResult;
  cancel: (terminalId: string, messageId: string) => void;
}

/** Paste, then Enter a moment later: Claude reads the pasted block as one
 *  input first, and an Enter in the same chunk can land before it has. */
const ENTER_DELAY_MS = 150;

/**
 * After a message goes out the agent still reads idle until the hook for the
 * new prompt arrives. Until it is seen running (or this long has passed,
 * for a machine without hooks), the next queued message waits, or two would
 * be typed into one prompt.
 */
const SETTLE_MS = 8_000;

/** How often the queue is looked at even without an agent event, so the
 *  settle window above can expire on its own. */
const PUMP_INTERVAL_MS = 2_000;

/** Terminal id → when a message was last typed there. */
const awaitingRun = new Map<string, number>();

function isFree(terminalId: string): boolean {
  const { byTerminal, byTerminalHeuristic } = useAgentsStore.getState();
  const agent = byTerminal[terminalId];
  const heuristic = byTerminalHeuristic[terminalId];
  if (!(agent?.present || heuristic?.present)) return false;
  // A bell is the one sign of a question when the hooks are not connected.
  if (heuristic?.attention) return false;
  if (agent && agent.phase !== "idle") return false;
  const sentAt = awaitingRun.get(terminalId);
  if (sentAt !== undefined && Date.now() - sentAt < SETTLE_MS) return false;
  return getTerminalHandle(terminalId) !== null;
}

function deliver(terminalId: string, text: string): boolean {
  const handle = getTerminalHandle(terminalId);
  if (!handle) return false;
  // Pasted, not typed: xterm wraps it in bracketed-paste markers, so several
  // lines arrive as one message instead of being submitted line by line.
  handle.paste(text);
  window.setTimeout(() => handle.enter(), ENTER_DELAY_MS);
  awaitingRun.set(terminalId, Date.now());
  return true;
}

export const useAgentMessagesStore = create<AgentMessagesState>((set, get) => ({
  queued: {},

  send: (terminalIds, text) => {
    ensurePumping();
    const message = text.replace(/\s+$/, "");
    const result: SendResult = { sent: [], queued: [] };
    if (!message.trim()) return result;
    const queued = { ...get().queued };
    for (const id of terminalIds) {
      // Behind anything already waiting there, so messages keep their order.
      if (!(queued[id]?.length) && isFree(id) && deliver(id, message)) {
        result.sent.push(id);
        continue;
      }
      queued[id] = [
        ...(queued[id] ?? []),
        { id: crypto.randomUUID(), text: message, queuedAt: Date.now() },
      ];
      result.queued.push(id);
    }
    set({ queued });
    return result;
  },

  cancel: (terminalId, messageId) => {
    const rest = (get().queued[terminalId] ?? []).filter((m) => m.id !== messageId);
    const queued = { ...get().queued };
    if (rest.length) queued[terminalId] = rest;
    else delete queued[terminalId];
    set({ queued });
  },
}));

/** Send the oldest waiting message of every agent that is free now. */
function pump() {
  const { queued } = useAgentMessagesStore.getState();
  let changed = false;
  const next = { ...queued };
  for (const [terminalId, list] of Object.entries(queued)) {
    if (!list.length || !isFree(terminalId)) continue;
    if (!deliver(terminalId, list[0].text)) continue;
    const rest = list.slice(1);
    if (rest.length) next[terminalId] = rest;
    else delete next[terminalId];
    changed = true;
  }
  if (changed) useAgentMessagesStore.setState({ queued: next });
}

let pumping = false;

/** Started on first use: a session that never messages an agent pays nothing. */
function ensurePumping() {
  if (pumping) return;
  pumping = true;
  useAgentsStore.subscribe((state) => {
    // Seen running: the message reached it, so the settle wait is over.
    for (const id of awaitingRun.keys()) {
      if (state.byTerminal[id]?.phase === "running") awaitingRun.delete(id);
    }
    pump();
  });
  window.setInterval(() => {
    if (Object.keys(useAgentMessagesStore.getState().queued).length) pump();
  }, PUMP_INTERVAL_MS);
}
