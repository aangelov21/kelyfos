import { useState } from "react";

import { hostInitial, hostLine } from "../../lib/hosts";
import { noAutoAssist } from "../../lib/inputProps";
import { runOnTargets, targetHosts } from "../../lib/snippets";
import { tagColor } from "../../lib/tags";
import type { Snippet } from "../../lib/types";
import { useConnectionsStore } from "../../stores/connections";
import { useSettingsStore } from "../../stores/settings";
import { emptySnippet, useSnippetsStore } from "../../stores/snippets";
import { Modal } from "../common/Modal";
import { Select } from "../common/Select";

interface Props {
  snippet: Snippet | null; // null = create new
  onClose: () => void;
}

/** A saved command: what it is called, the command itself, and the hosts it
 *  can be run on. */
export function SnippetDialog({ snippet, onClose }: Props) {
  const save = useSnippetsStore((s) => s.save);
  const [s, setS] = useState<Snippet>(snippet ?? emptySnippet());
  const [error, setError] = useState("");
  const patch = (p: Partial<Snippet>) => setS((prev) => ({ ...prev, ...p }));
  const connections = useConnectionsStore((st) => st.connections);
  const tagColors = useSettingsStore((st) => st.tagColors);

  const chosen = targetHosts(s, connections);
  const addable = connections
    .filter((c) => !s.targets.includes(c.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  const submit = async (run: boolean) => {
    try {
      const saved = await save(s);
      onClose();
      // The dialog is the confirmation here: the command and its hosts are
      // both on screen next to the button.
      if (run) await runOnTargets(saved);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <Modal
      side
      title={snippet ? "Edit snippet" : "New snippet"}
      onClose={onClose}
      width={420}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          {chosen.length > 0 && (
            <button className="btn" onClick={() => submit(true)}>Save and run</button>
          )}
          <button className="btn primary" onClick={() => submit(false)}>Save</button>
        </>
      }
    >
      <div className="form-row">
        <label htmlFor="snippet-command">Command</label>
        <textarea
          {...noAutoAssist}
          id="snippet-command"
          className="snippet-command"
          autoFocus
          rows={6}
          value={s.command}
          placeholder={"sudo tail -f /var/log/nginx/error.log"}
          onChange={(e) => patch({ command: e.target.value })}
        />
        <span className="hint">
          Several lines are pasted as one block. {"${NAME}"} is filled from your
          variables when the snippet is sent; anything else is left for the shell.
        </span>
      </div>

      <div className="form-row">
        <label htmlFor="snippet-name">Name</label>
        <input
          {...noAutoAssist}
          id="snippet-name"
          value={s.name}
          placeholder={s.command.split("\n")[0].trim() || "Optional, the first line is used otherwise"}
          onChange={(e) => patch({ name: e.target.value })}
        />
      </div>

      <div className="form-row">
        <label htmlFor="snippet-description">Description</label>
        <input
          {...noAutoAssist}
          id="snippet-description"
          value={s.description}
          placeholder="Optional"
          onChange={(e) => patch({ description: e.target.value })}
        />
      </div>

      <div className="form-row">
        <label>Targets</label>
        {chosen.map((c) => (
          <div key={c.id} className="snippet-target">
            <span
              className={`host-avatar${c.tags.length ? "" : " untagged"}`}
              style={
                c.tags.length
                  ? ({ "--host-color": tagColor(c.tags[0], tagColors) } as React.CSSProperties)
                  : undefined
              }
            >
              {hostInitial(c.name)}
            </span>
            <span className="host-text">
              <span className="item-name">{c.name}</span>
              <span className="host-address">{hostLine(c, connections)}</span>
            </span>
            <button
              className="snippet-target-remove"
              title={`Remove ${c.name}`}
              onClick={() => patch({ targets: s.targets.filter((id) => id !== c.id) })}
            >
              ×
            </button>
          </div>
        ))}
        {addable.length > 0 && (
          <Select
            value=""
            placeholder={chosen.length ? "Add another host…" : "Add a host…"}
            options={addable.map((c) => ({ value: c.id, label: c.name }))}
            onChange={(id) => patch({ targets: [...s.targets, id] })}
          />
        )}
        <span className="hint">
          {connections.length === 0
            ? "Save a host first; a snippet can then be run on it."
            : "Run opens a tab on each host and types the command once the server is ready. A password or host-key question is left for you to answer first."}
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
