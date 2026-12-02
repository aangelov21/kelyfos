import { useState } from "react";

import { noAutoAssist } from "../../lib/inputProps";
import type { AgentRow } from "../../lib/spaces";
import type { Team, TeamMember, TeamRule } from "../../lib/types";
import { emptyTeam, useTeamsStore } from "../../stores/teams";
import { Modal } from "../common/Modal";
import { Select } from "../common/Select";

interface Props {
  team: Team | null; // null = new
  /** Agents on screen, to pick members from. */
  agents: AgentRow[];
  onClose: () => void;
  onSaved?: (t: Team) => void;
}

/** A team: its agents with their roles, and who passes results to whom. */
export function TeamDialog({ team, agents, onClose, onSaved }: Props) {
  const save = useTeamsStore((s) => s.save);
  const [t, setT] = useState<Team>(team ?? emptyTeam());
  const [error, setError] = useState("");
  const patch = (p: Partial<Team>) => setT((prev) => ({ ...prev, ...p }));

  const agentOf = (id: string) => agents.find((a) => a.terminalId === id);
  const nameOf = (m: TeamMember) => m.role || agentOf(m.terminalId)?.title || "Agent";
  const isMember = (id: string) => t.members.some((m) => m.terminalId === id);

  // Members no longer running Claude stay listed: a team outlives one session.
  const offline = t.members.filter((m) => !agentOf(m.terminalId));

  const toggleMember = (id: string) =>
    patch(
      isMember(id)
        ? {
            members: t.members.filter((m) => m.terminalId !== id),
            rules: t.rules.filter((r) => r.from !== id && r.to !== id),
          }
        : { members: [...t.members, { terminalId: id, role: "" }] }
    );

  const setRole = (id: string, role: string) =>
    patch({ members: t.members.map((m) => (m.terminalId === id ? { ...m, role } : m)) });

  const setRule = (i: number, p: Partial<TeamRule>) =>
    patch({ rules: t.rules.map((r, j) => (j === i ? { ...r, ...p } : r)) });

  const memberOptions = t.members.map((m) => ({ value: m.terminalId, label: nameOf(m) }));

  const submit = async () => {
    try {
      const saved = await save(t);
      onSaved?.(saved);
      onClose();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <Modal
      side
      title={team ? "Edit team" : "New team"}
      onClose={onClose}
      width={480}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={!t.name.trim()}>
            Save
          </button>
        </>
      }
    >
      <div className="form-row">
        <label htmlFor="team-name">Name</label>
        <input
          {...noAutoAssist}
          id="team-name"
          autoFocus
          value={t.name}
          placeholder="Port the cart to billing-api"
          onChange={(e) => patch({ name: e.target.value })}
        />
      </div>

      <div className="form-row">
        <label>Members</label>
        {agents.length === 0 && offline.length === 0 && (
          <span className="hint">Start Claude in a terminal and it can join a team.</span>
        )}
        <div className="agent-picks">
          {agents.map((a) => (
            <div key={a.terminalId} className="team-member">
              <label className="agent-pick">
                <input
                  type="checkbox"
                  checked={isMember(a.terminalId)}
                  onChange={() => toggleMember(a.terminalId)}
                />
                <span className={`status-dot ${a.status}`} />
                <span className="host-text">
                  <span className="item-name">{a.title}</span>
                  <span className="host-address">{a.place}</span>
                </span>
              </label>
              {isMember(a.terminalId) && (
                <input
                  {...noAutoAssist}
                  className="team-role"
                  value={t.members.find((m) => m.terminalId === a.terminalId)?.role ?? ""}
                  placeholder="Role, e.g. Reviewer"
                  onChange={(e) => setRole(a.terminalId, e.target.value)}
                />
              )}
            </div>
          ))}
          {offline.map((m) => (
            <div key={m.terminalId} className="team-member">
              <label className="agent-pick">
                <input type="checkbox" checked onChange={() => toggleMember(m.terminalId)} />
                <span className="status-dot idle" />
                <span className="host-text">
                  <span className="item-name">{nameOf(m)}</span>
                  <span className="host-address">Not running now</span>
                </span>
              </label>
            </div>
          ))}
        </div>
      </div>

      <div className="form-row">
        <label>When one finishes</label>
        {t.rules.map((r, i) => (
          <div key={i} className="team-rule">
            <Select value={r.from} options={memberOptions} onChange={(from) => setRule(i, { from })} />
            <span className="team-rule-arrow">→ send its answer to</span>
            <Select value={r.to} options={memberOptions} onChange={(to) => setRule(i, { to })} />
            <button
              className="snippet-target-remove"
              title="Remove this rule"
              onClick={() => patch({ rules: t.rules.filter((_, j) => j !== i) })}
            >
              ×
            </button>
          </div>
        ))}
        {t.members.length >= 2 && (
          <button
            className="btn"
            onClick={() =>
              patch({
                rules: [
                  ...t.rules,
                  { from: t.members[0].terminalId, to: t.members[1].terminalId },
                ],
              })
            }
          >
            ＋ Add a rule
          </button>
        )}
        <span className="hint">
          The answer is read from the agent's transcript when it finishes, and
          sent marked as coming from another agent.
        </span>
      </div>

      <div className="form-row">
        <label htmlFor="team-rounds">Rounds before it stops</label>
        <input
          {...noAutoAssist}
          id="team-rounds"
          type="number"
          min={1}
          max={50}
          value={t.maxRounds}
          onChange={(e) => patch({ maxRounds: Math.max(1, Math.min(50, Number(e.target.value) || 1)) })}
          style={{ width: 90 }}
        />
        <span className="hint">
          Forwards allowed after each message from you, so agents passing work
          back and forth cannot go on forever.
        </span>
      </div>

      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
    </Modal>
  );
}
