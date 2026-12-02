import { useEffect, useState } from "react";

import { ipc } from "../../lib/ipc";
import { noAutoAssist } from "../../lib/inputProps";
import type { AgentRow } from "../../lib/spaces";
import { useAgentMessagesStore } from "../../stores/agentMessages";
import { Modal } from "../common/Modal";

interface Props {
  /** Every agent on screen, to pick recipients from. */
  agents: AgentRow[];
  /** Ticked when the dialog opens: the row the message button was on. */
  initial: string[];
  onClose: () => void;
}

/** Write to one agent or several; see agentMessages for when it is typed. */
export function AgentMessageDialog({ agents, initial, onClose }: Props) {
  const send = useAgentMessagesStore((s) => s.send);
  const [to, setTo] = useState<string[]>(initial);
  const [text, setText] = useState("");
  // Without the hooks there is no idle or waiting to go by, only presence,
  // so a message is typed at once. Said here rather than discovered later.
  const [hooksConnected, setHooksConnected] = useState(true);

  useEffect(() => {
    ipc
      .claudeHealth()
      .then((h) => setHooksConnected(h.connected))
      .catch(() => setHooksConnected(false));
  }, []);

  const toggle = (id: string) =>
    setTo((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const canSend = to.length > 0 && text.trim().length > 0;
  const submit = () => {
    if (!canSend) return;
    send(to, text);
    onClose();
  };

  return (
    <Modal
      side
      title={to.length > 1 ? `Message ${to.length} agents` : "Message an agent"}
      onClose={onClose}
      width={440}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={!canSend}>
            Send
          </button>
        </>
      }
    >
      <div className="form-row">
        <label>To</label>
        <div className="agent-picks">
          {agents.map((a) => (
            <label key={a.terminalId} className="agent-pick">
              <input
                type="checkbox"
                checked={to.includes(a.terminalId)}
                onChange={() => toggle(a.terminalId)}
              />
              <span className={`status-dot ${a.status}`} />
              <span className="host-text">
                <span className="item-name">{a.title}</span>
                <span className="host-address">{a.place}</span>
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="form-row">
        <label htmlFor="agent-message">Message</label>
        <textarea
          {...noAutoAssist}
          id="agent-message"
          className="snippet-command agent-message"
          rows={6}
          autoFocus
          value={text}
          placeholder="What should it do next?"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <span className="hint">
          {hooksConnected
            ? "Typed into the agent's prompt when it is idle. One that is working gets it when it finishes; one waiting for you gets it after you answer. Ctrl+Enter sends."
            : "The Claude hooks are not connected, so Kelyfos cannot tell when an agent is free and types the message at once. Connect them in Settings → Integrations."}
        </span>
      </div>
    </Modal>
  );
}
