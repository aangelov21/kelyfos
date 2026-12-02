import { useEffect, useState } from "react";

import { ipc } from "../../lib/ipc";
import { noAutoAssist } from "../../lib/inputProps";
import { pickFolder } from "../../lib/newSpace";
import { syncNow, useSyncStore } from "../../lib/sync";
import { useSettingsStore } from "../../stores/settings";

/**
 * Settings → Sync: a folder the user already syncs, and the passphrase that
 * encrypts what Kelyfos puts there. The passphrase goes straight to the
 * system keychain and is never shown again.
 */
export function SyncSettings() {
  const folder = useSettingsStore((s) => s.ui.syncFolder ?? "");
  const setUi = useSettingsStore((s) => s.setUi);
  const status = useSyncStore((s) => s.status);
  const [hasPass, setHasPass] = useState(false);
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  // Changing a saved passphrase shows the two fields again.
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    ipc.syncHasPassphrase().then(setHasPass).catch(() => setHasPass(false));
  }, []);

  const savePass = async () => {
    setError("");
    if (pass !== again) {
      setError("The two passphrases are different.");
      return;
    }
    try {
      await ipc.syncSetPassphrase(pass);
      setPass("");
      setAgain("");
      setHasPass(true);
      setEditing(false);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <>
      <span className="hint">
        Keeps your hosts and snippets the same on each computer, through a
        folder you already sync (Google Drive, OneDrive, Dropbox, iCloud).
        Kelyfos writes one encrypted file there; the cloud only ever sees
        ciphertext. Use the same passphrase on every computer. A forgotten
        passphrase cannot be recovered. Spaces and private keys are not synced.
      </span>

      <div className="form-row" style={{ marginTop: 10 }}>
        <label htmlFor="sync-folder">Folder</label>
        <div className="form-inline">
          <input
            {...noAutoAssist}
            id="sync-folder"
            value={folder}
            placeholder="A folder your cloud app keeps in sync"
            onChange={(e) => setUi({ syncFolder: e.target.value })}
            style={{ flex: 1 }}
          />
          <button
            className="btn"
            onClick={async () => {
              const picked = await pickFolder();
              if (picked) setUi({ syncFolder: picked });
            }}
          >
            Browse…
          </button>
        </div>
      </div>

      <div className="form-row">
        <label htmlFor="sync-pass">Passphrase</label>
        {hasPass && !editing ? (
          <div className="form-inline">
            <span className="hint">Saved in this computer's keychain.</span>
            <button className="btn" onClick={() => setEditing(true)}>Change</button>
            <button
              className="btn"
              onClick={() => ipc.syncForgetPassphrase().then(() => setHasPass(false)).catch((e) => setError(String(e)))}
            >
              Forget
            </button>
          </div>
        ) : (
          <>
            <input
              {...noAutoAssist}
              id="sync-pass"
              type="password"
              value={pass}
              placeholder="At least 12 characters"
              onChange={(e) => setPass(e.target.value)}
            />
            <input
              {...noAutoAssist}
              type="password"
              value={again}
              placeholder="The same again"
              onChange={(e) => setAgain(e.target.value)}
              style={{ marginTop: 6 }}
            />
            <div className="form-inline" style={{ marginTop: 6 }}>
              <button className="btn" onClick={savePass} disabled={pass.trim().length < 12}>
                Save passphrase
              </button>
            </div>
          </>
        )}
      </div>

      <div className="form-inline">
        <button className="btn primary" onClick={() => syncNow()} disabled={!folder || !hasPass}>
          Sync now
        </button>
        <span className="hint">{status}</span>
      </div>
      {error && <div className="form-error">{error}</div>}
    </>
  );
}
