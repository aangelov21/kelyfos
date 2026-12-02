import { useState } from "react";

import { openPresetTerminal } from "../../lib/openPreset";
import type { Preset } from "../../lib/types";
import { useConnectionsStore } from "../../stores/connections";
import { usePresetsStore } from "../../stores/presets";
import { Modal } from "../common/Modal";
import { PresetDialog } from "./PresetDialog";

interface Props {
  onClose: () => void;
}

/**
 * Presets, managed in one place now that they are no longer a sidebar list.
 * The common case, commands a host runs on login, is the host's own startup
 * commands; a preset is for the rarer recipe (a second way into the same
 * host, a local shell set up a certain way). Each host's presets are also in
 * its right-click menu, and every preset is in Ctrl+P.
 */
export function PresetsDialog({ onClose }: Props) {
  const presets = usePresetsStore((s) => s.presets);
  const remove = usePresetsStore((s) => s.remove);
  const duplicate = usePresetsStore((s) => s.duplicate);
  const connections = useConnectionsStore((s) => s.connections);
  const [editing, setEditing] = useState<Preset | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);

  const hostName = (p: Preset) =>
    p.connectionId ? connections.find((c) => c.id === p.connectionId)?.name ?? "A deleted host" : "This computer";

  const sorted = [...presets].sort((a, b) => a.name.localeCompare(b.name));

  if (creating || editing) {
    return (
      <PresetDialog
        preset={editing}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
      />
    );
  }

  return (
    <Modal
      side
      title="Presets"
      onClose={onClose}
      width={460}
      footer={
        <>
          <button className="btn" onClick={onClose}>Close</button>
          <button className="btn primary" onClick={() => setCreating(true)}>＋ New preset</button>
        </>
      }
    >
      <span className="hint">
        A preset opens a terminal set up a certain way. For commands a host
        should run every time it opens, use the host's own startup commands
        instead (Edit host → Startup commands).
      </span>
      {sorted.length === 0 && <div className="hint" style={{ marginTop: 12 }}>No presets.</div>}
      <div className="preset-list">
        {sorted.map((p) => (
          <div key={p.id} className="preset-row">
            <div className="host-text">
              <span className="item-name">{p.name}</span>
              <span className="host-address">{hostName(p)}</span>
            </div>
            {deleting === p.id ? (
              <div className="form-inline">
                <button
                  className="btn danger"
                  onClick={() => {
                    remove(p.id).catch(() => {});
                    setDeleting(null);
                  }}
                >
                  Delete
                </button>
                <button className="btn" onClick={() => setDeleting(null)}>Cancel</button>
              </div>
            ) : (
              <div className="form-inline">
                <button
                  className="btn"
                  onClick={() => {
                    openPresetTerminal(p).catch(() => {});
                    onClose();
                  }}
                >
                  Open
                </button>
                <button className="btn" onClick={() => setEditing(p)}>Edit</button>
                <button className="btn" onClick={() => duplicate(p.id)}>Duplicate</button>
                <button className="btn" title="Delete this preset" onClick={() => setDeleting(p.id)}>×</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}
