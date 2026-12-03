import {
  agentTooltip,
  effectiveStatus,
  hasClaude,
  type Signals,
} from "./agentStatus";
import { TAG_COLORS, tagColor, type TagColorMap } from "./tags";
import type { TerminalDef, TerminalStatus, Workspace } from "./types";
import type { StatusEntry } from "../stores/terminals";

/**
 * The app has two halves. Spaces are projects: a folder, its tabs, and the
 * agents working in it; they are the main list. Hosts mode is the ssh side:
 * hosts, snippets and presets, whose sessions all open in one hosts area.
 * Both are rows of the same `workspaces` table, told apart by `kind`.
 */
export const isSpace = (w: Workspace) => w.kind !== "hosts";

/**
 * A space's colour: its first tag's, or one picked from its name, so each
 * space keeps the same colour without anyone having to choose one.
 */
export function spaceColor(w: Workspace, colors: TagColorMap) {
  if (w.tags.length) return tagColor(w.tags[0], colors);
  let hash = 0;
  // An unnamed space keeps its colour while its name follows its folder.
  for (const ch of w.name || w.id) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return TAG_COLORS[hash % TAG_COLORS.length].value;
}

/** A space the user has not named: it follows its terminal (lib/followSpaces). */
export function isAutoSpace(w: Workspace) {
  return w.kind !== "hosts" && !w.name.trim();
}

/** What a space is called: its name, or its folder's, as Herdr does. */
export function spaceName(w: Workspace) {
  return w.name.trim() || (w.folder ? folderName(w.folder) : "") || "New space";
}

/** The last part of a path, for naming a space after the folder it is for. */
export function folderName(path: string) {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

export type AgentGroup = "working" | "waiting" | "idle";

export interface AgentRow {
  terminalId: string;
  workspaceId: string;
  /** The space (or "Hosts") the terminal is in. */
  place: string;
  /** What Claude is doing there, from its terminal title when it set one. */
  title: string;
  group: AgentGroup;
  /** The terminal's dot, resolved by `effectiveStatus` like everywhere else. */
  status: TerminalStatus;
  tooltip: string | null;
  /** When it entered its current phase, if known. */
  since: number | null;
}

/**
 * Claude Code titles its terminal with the task it is on, after a spinner
 * glyph ("✳ Fix the login form"). That is the best name an agent row can
 * have; until it sets one, or when it is only "Claude Code", the tab's own
 * title stands in.
 */
export function agentTitle(raw: string | undefined, fallback: string) {
  const title = (raw ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return title && !/^claude( code)?$/i.test(title) ? title : fallback;
}

/**
 * Every terminal running Claude, in workspaces that are open (a closed one has
 * no sessions). Grouped by the dot `effectiveStatus` gives it, so the list can
 * never disagree with the tab: blocked on the user is "waiting", working is
 * "working", and everything else, a finished run included, is "idle".
 */
export function agentRows(
  workspaces: Workspace[],
  openIds: string[],
  byWorkspace: Record<string, TerminalDef[]>,
  statuses: Record<string, StatusEntry>,
  signals: Signals,
  titles: Record<string, string>,
  since: Record<string, number> = {}
): AgentRow[] {
  const rows: AgentRow[] = [];
  for (const id of openIds) {
    const w = workspaces.find((x) => x.id === id);
    if (!w) continue;
    for (const t of byWorkspace[id] ?? []) {
      if (!hasClaude(t.id, signals.agents ?? {}, signals.heuristics)) continue;
      const status = effectiveStatus(t.id, statuses[t.id]?.status ?? "connected", signals);
      rows.push({
        terminalId: t.id,
        workspaceId: id,
        place: spaceName(w),
        title: agentTitle(titles[t.id], t.title),
        group:
          status === "ai_waiting" ? "waiting" : status === "ai_running" ? "working" : "idle",
        status,
        tooltip: agentTooltip(
          signals.agents?.[t.id],
          signals.heuristics?.[t.id],
          signals.finished?.[t.id] ?? false
        ),
        since: since[t.id] ?? null,
      });
    }
  }
  return rows;
}

/**
 * Pinned items first, in the order they were pinned, then the rest in the
 * order given. A pin whose item is gone (a deleted space, a closed terminal)
 * is skipped, not shown empty, and comes back into effect if the item does.
 */
export function pinnedFirst<T>(items: T[], pinned: string[], idOf: (item: T) => string) {
  const byId = new Map(items.map((item) => [idOf(item), item]));
  const head = pinned.flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
  const pinnedSet = new Set(pinned);
  return { pinned: head, rest: items.filter((item) => !pinnedSet.has(idOf(item))) };
}

/** The list with `id` added at the end, or removed if it was there. */
export function togglePin(pinned: string[], id: string) {
  return pinned.includes(id) ? pinned.filter((x) => x !== id) : [...pinned, id];
}

/** "just now", "4m", "2h": how long ago, short enough for a sidebar row. */
export function shortAgo(since: number | null, now = Date.now()) {
  if (since === null) return "";
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
