import { create } from "zustand";

import { ipc } from "./ipc";
import { agentRows, isSpace, spaceName } from "./spaces";
import type { ModInfo } from "./types";
import { useAgentMessagesStore } from "../stores/agentMessages";
import { useAgentsStore } from "../stores/agents";
import { useSettingsStore } from "../stores/settings";
import { useTerminalsStore } from "../stores/terminals";
import { useWorkspacesStore } from "../stores/workspaces";

/**
 * Mods at run time.
 *
 * A mod's stylesheet goes into the page as a <style> element. Its script runs
 * in a Web Worker made from a blob: a separate thread with no DOM, no access to
 * this page's globals (so none to the app's IPC), and, after the bootstrap
 * below removes them, no network and no way to load more code. All it can do
 * is post messages, and the host answers only the calls its granted
 * permissions cover. That is the whole boundary, so keep it narrow: every new
 * call is a new power, and gets a permission of its own.
 */

export const PERMISSION_TEXT: Record<string, string> = {
  "agents:read": "See your Claude agents: their tasks, spaces and states",
  "agents:message": "Send messages to your agents (typed only when an agent is idle)",
  "spaces:read": "See your spaces' names and folders",
};

/** The permissions a mod was enabled with, by mod id, kept in the settings. */
type Granted = Record<string, string[]>;

export interface ModCommand {
  modId: string;
  modName: string;
  id: string;
  title: string;
}

export interface ModToast {
  id: string;
  modName: string;
  text: string;
}

interface ModsState {
  mods: ModInfo[];
  commands: ModCommand[];
  toasts: ModToast[];
  /** Errors raised while a mod ran, by mod id. */
  runtimeErrors: Record<string, string>;
  reload: () => Promise<void>;
  enable: (id: string, permissions: string[]) => void;
  disable: (id: string) => void;
  runCommand: (modId: string, commandId: string) => void;
  dismissToast: (id: string) => void;
}

/** What a mod may be told and do, per call or event. */
const NEEDS: Record<string, string> = {
  "agents.list": "agents:read",
  "agents.message": "agents:message",
  "spaces.list": "spaces:read",
  "event:agent:state": "agents:read",
  "event:space:open": "spaces:read",
};

/** Per mod, per minute: toasts and agent messages beyond this are dropped. */
const RATE_PER_MINUTE = 20;

/**
 * Runs before the mod's own code, inside the worker. It strips every way to
 * reach the network or load code, from the global object and its prototypes,
 * then defines the one API object.
 */
const BOOTSTRAP = `"use strict";
(() => {
  const gone = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport",
    "importScripts", "Worker", "SharedWorker", "BroadcastChannel"];
  for (let o = self; o; o = Object.getPrototypeOf(o)) {
    for (const name of gone) {
      if (Object.prototype.hasOwnProperty.call(o, name)) {
        try { delete o[name]; } catch (e) {}
      }
    }
  }
  const post = self.postMessage.bind(self);
  const pending = new Map();
  const commands = new Map();
  const events = new Map();
  let seq = 0;
  const call = (op, args) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    post({ kind: "call", id, op, args });
  });
  const report = (err) => post({ kind: "error", message: String(err && err.stack || err) });
  self.addEventListener("error", (e) => report(e.message));
  self.addEventListener("unhandledrejection", (e) => report(e.reason));
  self.onmessage = (e) => {
    const m = e.data || {};
    if (m.kind === "reply") {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      m.ok ? p.resolve(m.value) : p.reject(new Error(m.error));
    } else if (m.kind === "command") {
      const run = commands.get(m.id);
      if (run) Promise.resolve().then(run).catch(report);
    } else if (m.kind === "event") {
      for (const h of events.get(m.name) || []) Promise.resolve().then(() => h(m.payload)).catch(report);
    }
  };
  const kelyfos = Object.freeze({
    notify: (text) => call("notify", { text: String(text) }),
    on: (name, handler) => {
      name = String(name);
      if (!events.has(name)) events.set(name, []);
      events.get(name).push(handler);
      return call("subscribe", { name });
    },
    commands: Object.freeze({
      register: (id, title, run) => {
        commands.set(String(id), run);
        return call("commands.register", { id: String(id), title: String(title) });
      },
    }),
    agents: Object.freeze({
      list: () => call("agents.list", {}),
      message: (terminalIds, text) => call("agents.message", { terminalIds, text: String(text) }),
    }),
    spaces: Object.freeze({ list: () => call("spaces.list", {}) }),
  });
  Object.defineProperty(self, "kelyfos", { value: kelyfos, writable: false, configurable: false });
})();
`;

interface Running {
  info: ModInfo;
  granted: string[];
  worker: Worker | null;
  style: HTMLStyleElement | null;
  url: string | null;
  subscriptions: Set<string>;
  /** Timestamps of recent toasts and messages, for RATE_PER_MINUTE. */
  recent: number[];
}

const running = new Map<string, Running>();

function granted(): Granted {
  return useSettingsStore.getState().ui.mods ?? {};
}

/** Whether a mod's stored grant still covers what its manifest asks for. */
export function grantCovers(info: ModInfo, grant: string[] | undefined) {
  return !!grant && info.permissions.every((p) => grant.includes(p));
}

function allowed(r: Running, op: string) {
  const need = NEEDS[op];
  return !need || r.granted.includes(need);
}

function underRate(r: Running) {
  const now = Date.now();
  r.recent = r.recent.filter((t) => now - t < 60_000);
  if (r.recent.length >= RATE_PER_MINUTE) return false;
  r.recent.push(now);
  return true;
}

function currentAgents() {
  const ws = useWorkspacesStore.getState();
  const t = useTerminalsStore.getState();
  const a = useAgentsStore.getState();
  return agentRows(
    ws.workspaces,
    ws.openIds,
    t.byWorkspace,
    t.statuses,
    { agents: a.byTerminal, heuristics: a.byTerminalHeuristic, finished: a.finished, activity: t.activity },
    a.titles,
    a.since
  ).map((r) => ({ terminalId: r.terminalId, title: r.title, space: r.place, group: r.group, since: r.since }));
}

function handleCall(r: Running, msg: { id: number; op: string; args: Record<string, unknown> }) {
  const reply = (ok: boolean, value?: unknown, error?: string) =>
    r.worker?.postMessage({ kind: "reply", id: msg.id, ok, value, error });
  const { op, args } = msg;
  if (!allowed(r, op) || (op === "subscribe" && !allowed(r, `event:${String(args.name)}`))) {
    return reply(false, undefined, `Not allowed: this mod was not given "${NEEDS[op] ?? NEEDS[`event:${String(args.name)}`]}".`);
  }
  const store = useModsStore;
  switch (op) {
    case "notify": {
      if (!underRate(r)) return reply(false, undefined, "Too many notifications; slow down.");
      const toast = { id: crypto.randomUUID(), modName: r.info.name, text: String(args.text).slice(0, 300) };
      store.setState({ toasts: [...store.getState().toasts.slice(-4), toast] });
      window.setTimeout(() => store.getState().dismissToast(toast.id), 6_000);
      return reply(true);
    }
    case "subscribe":
      r.subscriptions.add(String(args.name));
      return reply(true);
    case "commands.register": {
      const command = { modId: r.info.id, modName: r.info.name, id: String(args.id), title: String(args.title).slice(0, 80) };
      const others = store.getState().commands.filter((c) => !(c.modId === command.modId && c.id === command.id));
      store.setState({ commands: [...others, command] });
      return reply(true);
    }
    case "agents.list":
      return reply(true, currentAgents());
    case "agents.message": {
      const ids = Array.isArray(args.terminalIds) ? args.terminalIds.map(String) : [];
      const known = new Set(currentAgents().map((a) => a.terminalId));
      const to = ids.filter((id) => known.has(id));
      if (!to.length) return reply(false, undefined, "None of those agents is running.");
      if (!underRate(r)) return reply(false, undefined, "Too many messages; slow down.");
      const text = `[From the "${r.info.name}" mod]\n\n${String(args.text).slice(0, 8_000)}`;
      return reply(true, useAgentMessagesStore.getState().send(to, text));
    }
    case "spaces.list":
      return reply(
        true,
        useWorkspacesStore
          .getState()
          .workspaces.filter(isSpace)
          .map((w) => ({ id: w.id, name: spaceName(w), folder: w.folder }))
      );
    default:
      return reply(false, undefined, `Unknown call "${op}".`);
  }
}

function emit(name: string, payload: unknown) {
  for (const r of running.values()) {
    if (r.worker && r.subscriptions.has(name) && allowed(r, `event:${name}`)) {
      r.worker.postMessage({ kind: "event", name, payload });
    }
  }
}

function stopAll() {
  for (const r of running.values()) {
    r.worker?.terminate();
    if (r.url) URL.revokeObjectURL(r.url);
    r.style?.remove();
  }
  running.clear();
  useModsStore.setState({ commands: [] });
}

async function start(info: ModInfo, grant: string[]) {
  const r: Running = { info, granted: grant, worker: null, style: null, url: null, subscriptions: new Set(), recent: [] };
  running.set(info.id, r);
  const fail = (e: unknown) =>
    useModsStore.setState({ runtimeErrors: { ...useModsStore.getState().runtimeErrors, [info.id]: String(e) } });
  if (info.hasStyle) {
    try {
      const css = await ipc.modRead(info.id, "style");
      const el = document.createElement("style");
      el.dataset.mod = info.id;
      el.textContent = css;
      document.head.appendChild(el);
      r.style = el;
    } catch (e) {
      fail(e);
    }
  }
  if (info.hasScript) {
    try {
      const code = await ipc.modRead(info.id, "main");
      r.url = URL.createObjectURL(new Blob([BOOTSTRAP, "\n;\n", code], { type: "text/javascript" }));
      const worker = new Worker(r.url);
      worker.onmessage = (e) => {
        const m = e.data ?? {};
        if (m.kind === "call") handleCall(r, m);
        else if (m.kind === "error") fail(m.message);
      };
      worker.onerror = (e) => fail(e.message);
      r.worker = worker;
    } catch (e) {
      fail(e);
    }
  }
}

let watching = false;

/** Agent and space events, forwarded to the mods that subscribed. */
function watch() {
  if (watching) return;
  watching = true;
  const phases = new Map<string, string>();
  useAgentsStore.subscribe((s) => {
    for (const [id, snap] of Object.entries(s.byTerminal)) {
      if (phases.get(id) === snap.phase) continue;
      phases.set(id, snap.phase);
      emit("agent:state", { terminalId: id, phase: snap.phase });
    }
  });
  let active = useWorkspacesStore.getState().activeId;
  useWorkspacesStore.subscribe((s) => {
    if (s.activeId === active) return;
    active = s.activeId;
    const w = s.workspaces.find((x) => x.id === active);
    if (w && isSpace(w)) emit("space:open", { id: w.id, name: spaceName(w) });
  });
}

export const useModsStore = create<ModsState>((set, get) => ({
  mods: [],
  commands: [],
  toasts: [],
  runtimeErrors: {},

  reload: async () => {
    stopAll();
    set({ runtimeErrors: {} });
    const mods = await ipc.modsList().catch(() => [] as ModInfo[]);
    set({ mods });
    const grants = granted();
    for (const info of mods) {
      if (info.error || !grantCovers(info, grants[info.id])) continue;
      await start(info, grants[info.id]);
    }
    watch();
  },

  enable: (id, permissions) => {
    useSettingsStore.getState().setUi({ mods: { ...granted(), [id]: permissions } });
    void get().reload();
  },

  disable: (id) => {
    const { [id]: _gone, ...rest } = granted();
    useSettingsStore.getState().setUi({ mods: rest });
    void get().reload();
  },

  runCommand: (modId, commandId) => {
    running.get(modId)?.worker?.postMessage({ kind: "command", id: commandId });
  },

  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
}));
