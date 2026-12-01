import { useEffect, useMemo, useState } from "react";

import { ipc } from "../../lib/ipc";
import { hostAddress } from "../../lib/hosts";
import { noAutoAssist } from "../../lib/inputProps";
import { findSavedHost } from "../../lib/openConnection";
import type { SshConfigHost, SshConfigScan } from "../../lib/types";
import { emptyConnection, useConnectionsStore } from "../../stores/connections";
import { Modal } from "../common/Modal";

interface Props {
  onClose: () => void;
}

/**
 * Pick hosts from ~/.ssh/config to save as connections. Nothing is imported
 * until the user has seen the list and pressed the button, and only what they
 * left ticked.
 *
 * Each host is saved under its `Host` alias, not its HostName: opening it runs
 * `ssh user@alias`, which ssh resolves through the same config, so ProxyJump,
 * IdentityFile and every other option the app has no field for still apply.
 */
export function SshConfigImportDialog({ onClose }: Props) {
  const connections = useConnectionsStore((s) => s.connections);
  const save = useConnectionsStore((s) => s.save);

  const [scan, setScan] = useState<SshConfigScan | null>(null);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [folder, setFolder] = useState("");
  const [importing, setImporting] = useState(false);
  const [failures, setFailures] = useState<Record<string, string>>({});

  /** The fields a host would be saved with; null when it has no username. */
  const targetOf = (h: SshConfigHost, localUser: string | null) => {
    const username = h.user ?? localUser;
    return username ? { host: h.alias, username, port: h.port ?? 22 } : null;
  };

  const rows = useMemo(() => {
    if (!scan) return [];
    return scan.hosts.map((h) => {
      const target = targetOf(h, scan.localUser);
      return {
        host: h,
        target,
        saved: target ? findSavedHost(target, connections) : undefined,
      };
    });
  }, [scan, connections]);

  useEffect(() => {
    ipc
      .sshConfigHosts()
      .then((result) => {
        setScan(result);
        // Ticked by default: everything that is not already saved and can be.
        const fresh = result.hosts.filter((h) => {
          const target = targetOf(h, result.localUser);
          return target && !findSavedHost(target, useConnectionsStore.getState().connections);
        });
        setSelected(new Set(fresh.map((h) => h.alias)));
      })
      .catch((e) => setLoadError(String(e)));
  }, []);

  const toggle = (alias: string) => {
    const next = new Set(selected);
    if (next.has(alias)) next.delete(alias);
    else next.add(alias);
    setSelected(next);
  };

  const runImport = async () => {
    if (!scan) return;
    setImporting(true);
    const failed: Record<string, string> = {};
    // One at a time: each save is validated by the backend on its own, and a
    // host it refuses must not take the others down with it.
    for (const { host, target } of rows) {
      if (!target || !selected.has(host.alias)) continue;
      try {
        await save({
          ...emptyConnection(),
          name: host.alias,
          host: target.host,
          username: target.username,
          port: target.port,
          folder: folder.trim(),
        });
      } catch (e) {
        failed[host.alias] = String(e);
      }
    }
    setImporting(false);
    if (Object.keys(failed).length === 0) {
      onClose();
      return;
    }
    // Keep only the failures ticked, so fixing the file and importing again
    // does not offer the ones that already went in.
    setFailures(failed);
    setSelected(new Set(Object.keys(failed)));
  };

  const count = rows.filter((r) => r.target && !r.saved && selected.has(r.host.alias)).length;

  return (
    <Modal
      title="Import from ssh config"
      onClose={onClose}
      width={560}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button
            className="btn primary"
            disabled={count === 0 || importing}
            onClick={runImport}
          >
            {importing ? "Importing…" : `Import ${count} host${count === 1 ? "" : "s"}`}
          </button>
        </>
      }
    >
      {loadError && <div className="import-error">{loadError}</div>}
      {!scan && !loadError && <span className="hint">Reading your ssh config…</span>}

      {scan && !scan.found && (
        <span className="hint">There is no ssh config at {scan.path}.</span>
      )}
      {scan?.found && scan.hosts.length === 0 && (
        <span className="hint">
          {scan.path} has no hosts to import. Patterns such as <code>Host *</code> apply
          to many hosts and are not imported themselves.
        </span>
      )}

      {rows.length > 0 && (
        <>
          <span className="hint">
            From {scan?.path}. Each host is saved under its alias, so ssh still reads
            ProxyJump, IdentityFile and the rest from that file when it connects.
          </span>
          <div className="import-list">
            {rows.map(({ host, target, saved }) => {
              const disabled = !target || Boolean(saved);
              return (
                <label
                  key={host.alias}
                  className={`import-row${disabled ? " disabled" : ""}`}
                >
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={!disabled && selected.has(host.alias)}
                    onChange={() => toggle(host.alias)}
                  />
                  <span className="import-row-text">
                    <span className="import-row-name">{host.alias}</span>
                    <span className="hint">
                      {target
                        ? hostAddress({ ...target, host: host.hostName ?? host.alias })
                        : "No User, and no local account name to fall back on"}
                      {saved && ` · already saved as ${saved.name}`}
                      {!host.user && target && " · user is your local account"}
                    </span>
                    {failures[host.alias] && (
                      <span className="import-error">{failures[host.alias]}</span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
          <div className="form-row">
            <label htmlFor="import-folder">Folder (optional)</label>
            <input
              {...noAutoAssist}
              id="import-folder"
              value={folder}
              placeholder="e.g. ssh config"
              onChange={(e) => setFolder(e.target.value)}
            />
          </div>
        </>
      )}
    </Modal>
  );
}
