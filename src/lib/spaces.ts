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
  for (const ch of w.name) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return TAG_COLORS[hash % TAG_COLORS.length].value;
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
  titles: Record<string, string>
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
        place: w.name,
        title: agentTitle(titles[t.id], t.title),
        group:
          status === "ai_waiting" ? "waiting" : status === "ai_running" ? "working" : "idle",
        status,
        tooltip: agentTooltip(
          signals.agents?.[t.id],
          signals.heuristics?.[t.id],
          signals.finished?.[t.id] ?? false
        ),
      });
    }
  }
  return rows;
}
