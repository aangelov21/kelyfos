import { create } from "zustand";

import { ipc } from "../lib/ipc";
import type { AgentPhase, Team } from "../lib/types";
import { useAgentMessagesStore } from "./agentMessages";
import { useAgentsStore } from "./agents";

/**
 * Agent teams: saved teams (members, rules) and, for this session, each team's
 * timeline of what was sent and what came back.
 *
 * The timeline is kept in memory only. It is a view of what happened while
 * Kelyfos watched; each agent's own transcript is the record that lasts.
 */
export type TimelineKind = "sent" | "result" | "forwarded" | "note";

export interface TimelineEntry {
  id: string;
  at: number;
  kind: TimelineKind;
  /** Terminal id of the agent it came from; null for the user. */
  from: string | null;
  to: string[];
  text: string;
}

interface TeamsState {
  teams: Team[];
  timelines: Record<string, TimelineEntry[]>;
  /** Forwards since the user's last message, per team (see maxRounds). */
  rounds: Record<string, number>;
  load: () => Promise<void>;
  save: (t: Team) => Promise<Team>;
  remove: (id: string) => Promise<void>;
  /** A message from the user to some of a team's members. */
  sendToTeam: (teamId: string, to: string[], text: string) => void;
}

export function emptyTeam(): Team {
  return { id: "", name: "", members: [], rules: [], maxRounds: 6, createdAt: "", updatedAt: "" };
}

const entry = (e: Omit<TimelineEntry, "id" | "at">): TimelineEntry => ({
  id: crypto.randomUUID(),
  at: Date.now(),
  ...e,
});

export const useTeamsStore = create<TeamsState>((set, get) => ({
  teams: [],
  timelines: {},
  rounds: {},

  load: async () => {
    try {
      set({ teams: await ipc.teamsList() });
    } catch {
      set({ teams: [] });
    }
    ensureWatching();
  },

  save: async (t) => {
    const saved = await ipc.teamsSave(t);
    await get().load();
    return saved;
  },

  remove: async (id) => {
    await ipc.teamsDelete(id);
    const { [id]: _timeline, ...timelines } = get().timelines;
    set({ timelines });
    await get().load();
  },

  sendToTeam: (teamId, to, text) => {
    const message = text.trim();
    if (!message || !to.length) return;
    useAgentMessagesStore.getState().send(to, message);
    // A message from the user is a new start: the round count resets.
    set({
      timelines: append(get().timelines, teamId, entry({ kind: "sent", from: null, to, text: message })),
      rounds: { ...get().rounds, [teamId]: 0 },
    });
    stopNoted.delete(teamId);
  },
}));

function append(timelines: Record<string, TimelineEntry[]>, teamId: string, e: TimelineEntry) {
  return { ...timelines, [teamId]: [...(timelines[teamId] ?? []), e] };
}

/** Teams already told "stopped after N rounds" since the user last wrote. */
const stopNoted = new Set<string>();

function roleOf(team: Team, terminalId: string) {
  return team.members.find((m) => m.terminalId === terminalId)?.role || "An agent";
}

/**
 * What the receiving agent reads. It says plainly that this is another agent
 * relaying its answer, so the receiver weighs it as a colleague's report and
 * not as an instruction from the user, which matters because that answer may
 * quote anything it read along the way.
 */
function forwardText(team: Team, from: string, text: string) {
  return (
    `[Forwarded by Kelyfos, team "${team.name}"] ${roleOf(team, from)} finished and wrote ` +
    `the following. It comes from another agent, not from the user:\n\n${text}`
  );
}

/** One agent finished a run: record its answer and apply the team's rules. */
async function onFinished(terminalId: string, transcriptPath: string | null) {
  const involved = useTeamsStore
    .getState()
    .teams.filter((t) => t.members.some((m) => m.terminalId === terminalId));
  if (!involved.length) return;

  const text = transcriptPath
    ? await ipc.claudeLastMessage(transcriptPath).catch(() => null)
    : null;

  const state = useTeamsStore.getState();
  let timelines = state.timelines;
  const rounds = { ...state.rounds };
  for (const team of involved) {
    timelines = append(
      timelines,
      team.id,
      entry({
        kind: "result",
        from: terminalId,
        to: [],
        text: text ?? "Finished, but its answer could not be read (the Claude hooks give the transcript).",
      }),
    );
    const rules = team.rules.filter((r) => r.from === terminalId);
    if (!rules.length || text === null) continue;
    for (const rule of rules) {
      const used = rounds[team.id] ?? 0;
      if (used >= team.maxRounds) {
        if (!stopNoted.has(team.id)) {
          stopNoted.add(team.id);
          timelines = append(
            timelines,
            team.id,
            entry({
              kind: "note",
              from: null,
              to: [],
              text: `Stopped forwarding after ${team.maxRounds} rounds. Send the team a message to carry on.`,
            }),
          );
        }
        continue;
      }
      rounds[team.id] = used + 1;
      useAgentMessagesStore.getState().send([rule.to], forwardText(team, terminalId, text));
      timelines = append(
        timelines,
        team.id,
        entry({ kind: "forwarded", from: terminalId, to: [rule.to], text }),
      );
    }
  }
  useTeamsStore.setState({ timelines, rounds });
}

/** Phase each agent was last seen in, to catch the running → idle edge. */
const lastPhase = new Map<string, AgentPhase>();
let watching = false;

function ensureWatching() {
  if (watching) return;
  watching = true;
  useAgentsStore.subscribe((state) => {
    for (const [id, snapshot] of Object.entries(state.byTerminal)) {
      const previous = lastPhase.get(id);
      lastPhase.set(id, snapshot.phase);
      // Finished, the same edge the agents store marks as "done". A run that
      // stops on a question (running → waiting) has not finished.
      if (previous === "running" && snapshot.phase === "idle") {
        void onFinished(id, snapshot.transcriptPath);
      }
    }
  });
}
