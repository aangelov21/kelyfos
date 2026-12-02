import { useState } from "react";

import { noAutoAssist } from "../../lib/inputProps";
import type { Snippet } from "../../lib/types";
import { emptySnippet, useSnippetsStore } from "../../stores/snippets";
import { Modal } from "../common/Modal";

interface Props {
  snippet: Snippet | null; // null = create new
  onClose: () => void;
}

/** A saved command: what it is called, and the command itself. */
export function SnippetDialog({ snippet, onClose }: Props) {
  const save = useSnippetsStore((s) => s.save);
  const [s, setS] = useState<Snippet>(snippet ?? emptySnippet());
  const [error, setError] = useState("");
  const patch = (p: Partial<Snippet>) => setS((prev) => ({ ...prev, ...p }));

  const submit = async () => {
    try {
      await save(s);
      onClose();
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
          <button className="btn primary" onClick={submit}>Save</button>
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

      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
    </Modal>
  );
}
