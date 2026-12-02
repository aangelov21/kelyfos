import { useState } from "react";

import { ipc } from "../../lib/ipc";
import { PERMISSION_TEXT, grantCovers, useModsStore } from "../../lib/mods";
import type { ModInfo } from "../../lib/types";
import { useSettingsStore } from "../../stores/settings";

/** One shared empty grant list: a fresh {} per selector call loops React. */
const NO_GRANTS: Record<string, string[]> = {};

/**
 * The Mods part of Settings: what is in the mods folder, and which are on.
 * Turning one on shows exactly what it may do first; the grant is stored with
 * it, and a mod that later asks for more is off until it is turned on again.
 */
export function ModsSettings() {
  const mods = useModsStore((s) => s.mods);
  const runtimeErrors = useModsStore((s) => s.runtimeErrors);
  const reload = useModsStore((s) => s.reload);
  const enable = useModsStore((s) => s.enable);
  const disable = useModsStore((s) => s.disable);
  const grants = useSettingsStore((s) => s.ui.mods ?? NO_GRANTS);
  const [asking, setAsking] = useState<ModInfo | null>(null);
  const [error, setError] = useState("");

  return (
    <>
      <span className="hint">
        Mods are code you add to Kelyfos, from the mods folder. Each runs apart
        from the app and can only do what you allow it here. Add mods only from
        people you trust. How to write one is in docs/MODS.md.
      </span>
      <div className="form-inline" style={{ margin: "8px 0 12px" }}>
        <button className="btn" onClick={() => ipc.modsOpenFolder().catch((e) => setError(String(e)))}>
          Open mods folder
        </button>
        <button className="btn" onClick={() => reload()}>
          Reload mods
        </button>
      </div>
      {error && <div className="form-error">{error}</div>}
      {mods.length === 0 && <span className="hint">No mods yet. Put one in the mods folder and reload.</span>}
      <div className="mod-list">
        {mods.map((m) => {
          const grant = grants[m.id];
          const on = grant !== undefined && !m.error && grantCovers(m, grant);
          const needsRegrant = grant !== undefined && !m.error && !grantCovers(m, grant);
          return (
            <div key={m.id} className={`mod-row${on ? " on" : ""}`}>
              <div className="mod-head">
                <span className="mod-name">{m.name}</span>
                {m.version && <span className="mod-version">{m.version}</span>}
                <button
                  role="switch"
                  aria-checked={on}
                  className={`switch${on ? " on" : ""}`}
                  disabled={!!m.error}
                  title={m.error ?? (on ? "Turn off" : "Turn on")}
                  onClick={() => (on ? disable(m.id) : m.permissions.length ? setAsking(m) : enable(m.id, []))}
                />
              </div>
              {m.description && <div className="mod-desc">{m.description}</div>}
              <div className="mod-perms">
                {m.hasStyle && <span className="mod-perm">Changes how Kelyfos looks</span>}
                {m.permissions.map((p) => (
                  <span key={p} className="mod-perm" title={p}>
                    {PERMISSION_TEXT[p] ?? p}
                  </span>
                ))}
              </div>
              {m.error && <div className="form-error">{m.error}</div>}
              {needsRegrant && (
                <div className="form-error">It now asks for more than it was given. Turn it on again to review.</div>
              )}
              {on && runtimeErrors[m.id] && <div className="form-error">{runtimeErrors[m.id]}</div>}
              {asking?.id === m.id && (
                <div className="mod-ask">
                  <strong>Allow "{m.name}" to:</strong>
                  <ul>
                    {m.permissions.map((p) => (
                      <li key={p}>{PERMISSION_TEXT[p] ?? p}</li>
                    ))}
                  </ul>
                  <div className="form-inline">
                    <button
                      className="btn primary"
                      onClick={() => {
                        enable(m.id, m.permissions);
                        setAsking(null);
                      }}
                    >
                      Allow and turn on
                    </button>
                    <button className="btn" onClick={() => setAsking(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** Mods' notifications, bottom right, each gone after a few seconds. */
export function ModToasts() {
  const toasts = useModsStore((s) => s.toasts);
  const dismiss = useModsStore((s) => s.dismissToast);
  if (!toasts.length) return null;
  return (
    <div className="mod-toasts" role="status">
      {toasts.map((t) => (
        <div key={t.id} className="mod-toast" onClick={() => dismiss(t.id)}>
          <span className="mod-toast-from">{t.modName}</span>
          {t.text}
        </div>
      ))}
    </div>
  );
}
