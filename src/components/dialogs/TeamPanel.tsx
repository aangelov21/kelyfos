import { useEffect, useRef, useState } from "react";

import { noAutoAssist } from "../../lib/inputProps";
import type { AgentRow } from "../../lib/spaces";
import type { Team } from "../../lib/types";
import { useTeamsStore, type TimelineEntry } from "../../stores/teams";
import { Modal } from "../common/Modal";

interface Props {
  team: Team;
  agents: AgentRow[];
  onEdit: () => void;
  onClose: () => void;
}

/** One empty list for every team without a timeline: a selector that builds a
 *  new [] each call reads as a change on every render, and React loops. */
const NO_ENTRIES: TimelineEntry[] = [];

const timeOf = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A team's timeline, and a message box to its members. */
export function TeamPanel({ team, agents, onEdit, onClose }: Props) {
  const timeline = useTeamsStore((s) => s.timelines[team.id] ?? NO_ENTRIES);
  const sendToTeam = useTeamsStore((s) => s.sendToTeam);
  const [to, setTo] = useState<string[]>(team.members.map((m) => m.terminalId));
  const [text, setText] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [timeline.length]);

  const agentOf = (id: string) => agents.find((a) => a.terminalId === id);
  const nameOf = (id: string | null) => {
    if (id === null) return "You";
    const m = team.members.find((x) => x.terminalId === id);
    return m?.role || agentOf(id)?.title || "An agent";
  };

  const headline = (e: TimelineEntry) => {
    switch (e.kind) {
      case "sent":
        return `You → ${e.to.map(nameOf).join(", ")}`;
      case "result":
        return `${nameOf(e.from)} finished`;
      case "forwarded":
        return `${nameOf(e.from)}'s answer → ${e.to.map(nameOf).join(", ")}`;
      case "direct":
        return `${nameOf(e.from)} → ${e.to.map(nameOf).join(", ")}`;
      case "note":
        return "Kelyfos";
    }
  };

  const canSend = to.length > 0 && text.trim().length > 0;
  const submit = () => {
    if (!canSend) return;
    sendToTeam(team.id, to, text);
    setText("");
  };

  return (
    <Modal
      side
      title={team.name}
      onClose={onClose}
      width={560}
      footer={
        <>
          <button className="btn" onClick={onEdit}>Edit team</button>
          <button className="btn primary" onClick={submit} disabled={!canSend}>
            Send
          </button>
        </>
      }
    >
      <div className="team-members">
        {team.members.map((m) => {
          const a = agentOf(m.terminalId);
          return (
            <label key={m.terminalId} className={`team-chip${to.includes(m.terminalId) ? " on" : ""}`}>
              <input
                type="checkbox"
                checked={to.includes(m.terminalId)}
                onChange={() =>
                  setTo((prev) =>
                    prev.includes(m.terminalId)
                      ? prev.filter((x) => x !== m.terminalId)
                      : [...prev, m.terminalId]
                  )
                }
              />
              <span className={`status-dot ${a?.status ?? "idle"}`} />
              <span>{nameOf(m.terminalId)}</span>
            </label>
          );
        })}
      </div>

      <div className="team-timeline">
        {timeline.length === 0 && (
          <div className="hint">
            Nothing yet. Write to the team below; answers appear here as each
            agent finishes, and your rules pass them on. This timeline lasts
            until Kelyfos closes; each agent's transcript keeps the full record.
          </div>
        )}
        {timeline.map((e) => (
          <div key={e.id} className={`team-entry ${e.kind}`}>
            <div className="team-entry-head">
              <span>{headline(e)}</span>
              <span className="team-entry-time">{timeOf(e.at)}</span>
            </div>
            <div className="team-entry-text">{e.text}</div>
          </div>
        ))}
        <div ref={endRef} />
      </div>

      <textarea
        {...noAutoAssist}
        className="snippet-command agent-message"
        rows={4}
        value={text}
        placeholder={to.length ? "Message the ticked members…" : "Tick at least one member above"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submit();
          }
        }}
      />
    </Modal>
  );
}
