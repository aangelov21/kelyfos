import { useState } from "react";

import type { BackupPreview } from "../../lib/backup";
import { Modal } from "../common/Modal";

interface Props {
  preview: BackupPreview;
  /** Runs the import; a rejection is shown here and the dialog stays open. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/**
 * Shown before a settings file is imported, with everything in it that can do
 * something: the commands its terminals and presets would type, and the hosts
 * they would connect to. Settings, themes and counts follow, since those only
 * change how the app looks and what it lists.
 */
export function ImportPreviewDialog({ preview, onConfirm, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { hosts, commands } = preview;

  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  const counts = [
    preview.workspaces && `${preview.workspaces} workspace${preview.workspaces === 1 ? "" : "s"}`,
    preview.presets && `${preview.presets} preset${preview.presets === 1 ? "" : "s"}`,
    preview.variables && `${preview.variables} global variable${preview.variables === 1 ? "" : "s"}`,
    preview.snippets && `${preview.snippets} snippet${preview.snippets === 1 ? "" : "s"}`,
    ...preview.settings,
  ].filter(Boolean);

  return (
    <Modal
      title="Import settings from file"
      onClose={onClose}
      width={600}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={confirm}>
            {busy ? "Importing…" : commands.length ? "I trust this file, import" : "Import"}
          </button>
        </>
      }
    >
      {commands.length > 0 && (
        <div className="preview-section warn">
          <div className="preview-title">
            {commands.length} command{commands.length === 1 ? "" : "s"} that run when a terminal opens
          </div>
          <span className="hint">
            They are typed into the terminal exactly as written, on this computer or on
            the server it connects to. Import only a file you would run as a script.
          </span>
          <ul className="preview-list">
            {commands.map((c, i) => (
              <li key={i}>
                <span className="hint">{c.where}</span>
                <code className="preview-command">{c.command}</code>
              </li>
            ))}
          </ul>
        </div>
      )}

      {hosts.length > 0 && (
        <div className="preview-section">
          <div className="preview-title">
            {hosts.length} host{hosts.length === 1 ? "" : "s"}
          </div>
          <ul className="preview-list">
            {hosts.map((h) => (
              <li key={h.address}>
                <span>{h.name}</span>
                <span className="hint">
                  {h.address}
                  {h.keyPath && ` · key ${h.keyPath}`}
                </span>
                {h.forwards.length > 0 && (
                  <span className="hint preview-forwards">
                    Opens ports when it connects: {h.forwards.join(", ")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="preview-section">
        <div className="preview-title">Also in this file</div>
        <span className="hint">{counts.length ? counts.join(", ") : "Nothing else."}</span>
        <span className="hint">
          Everything is added next to what you have; nothing is deleted or replaced,
          except the settings themselves.
        </span>
      </div>

      {error && <div className="preview-error">{error}</div>}
    </Modal>
  );
}
