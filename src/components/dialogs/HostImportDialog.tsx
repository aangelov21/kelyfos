import { useEffect, useMemo, useRef, useState } from "react";

import { fromCsv, fromPutty, type CsvImport, type ImportCandidate } from "../../lib/hostImport";
import { noAutoAssist } from "../../lib/inputProps";
import { ipc } from "../../lib/ipc";
import { findSavedHost } from "../../lib/openConnection";
import { emptyConnection, useConnectionsStore } from "../../stores/connections";
import { Modal } from "../common/Modal";

interface Props {
  source: "putty" | "csv";
  onClose: () => void;
}

const FIELD_LABELS: Record<string, string> = {
  name: "name",
  host: "address",
  port: "port",
  username: "user",
  folder: "folder",
  tags: "tags",
  protocol: "protocol",
};

/**
 * Hosts from PuTTY or a CSV file (lib/hostImport), shown before anything is
 * saved, the way Import from ssh config works: nothing goes in until the
 * user has seen the list and pressed the button, and only what they left
 * ticked. Passwords are never imported.
 */
export function HostImportDialog({ source, onClose }: Props) {
  const connections = useConnectionsStore((s) => s.connections);
  const save = useConnectionsStore((s) => s.save);
  const [candidates, setCandidates] = useState<ImportCandidate[] | null>(null);
  const [csv, setCsv] = useState<CsvImport | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [fallbackUser, setFallbackUser] = useState("");
  const [folder, setFolder] = useState(source === "putty" ? "PuTTY" : "");
  const [importing, setImporting] = useState(false);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const fileInput = useRef<HTMLInputElement>(null);

  const offer = (list: ImportCandidate[]) => {
    setCandidates(list);
    const saved = useConnectionsStore.getState().connections;
    setSelected(
      new Set(
        list
          .filter((c) => !(c.username && findSavedHost({ host: c.host, port: c.port, username: c.username }, saved)))
          .map((c) => c.key),
      ),
    );
  };

  useEffect(() => {
    if (source !== "putty") return;
    ipc
      .puttySessions()
      .then((s) => offer(fromPutty(s)))
      .catch((e) => setError(String(e)));
  }, [source]);

  const readFile = async (file: File) => {
    setError("");
    setCsv(null);
    setCandidates(null);
    const result = fromCsv(await file.text());
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setCsv(result);
    offer(result.candidates);
  };

  const rows = useMemo(
    () =>
      (candidates ?? []).map((c) => {
        const username = c.username ?? (fallbackUser.trim() || null);
        const saved = username ? findSavedHost({ host: c.host, port: c.port, username }, connections) : undefined;
        return { c, username, saved };
      }),
    [candidates, fallbackUser, connections],
  );

  const toggle = (key: string) => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };

  const runImport = async () => {
    setImporting(true);
    const failed: Record<string, string> = {};
    // One at a time, as the ssh config import does: the backend checks each
    // host, and one it refuses must not take the others down with it.
    for (const { c, username, saved } of rows) {
      if (!username || saved || !selected.has(c.key)) continue;
      try {
        await save({
          ...emptyConnection(),
          name: c.name,
          host: c.host,
          port: c.port,
          username,
          folder: c.folder || folder.trim(),
          tags: c.tags,
          authMethod: c.keyPath ? "key" : "password",
          keyPath: c.keyPath,
        });
      } catch (e) {
        failed[c.key] = String(e);
      }
    }
    setImporting(false);
    if (Object.keys(failed).length === 0) {
      onClose();
      return;
    }
    setFailures(failed);
    setSelected(new Set(Object.keys(failed)));
  };

  const count = rows.filter((r) => r.username && !r.saved && selected.has(r.c.key)).length;
  const missingUser = rows.some((r) => !r.c.username);

  return (
    <Modal
      title={source === "putty" ? "Import from PuTTY" : "Import from a CSV file"}
      onClose={onClose}
      width={560}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={count === 0 || importing} onClick={runImport}>
            {importing ? "Importing…" : `Import ${count} host${count === 1 ? "" : "s"}`}
          </button>
        </>
      }
    >
      {source === "csv" && (
        <>
          <span className="hint">
            A CSV export from Termius or another client. Columns are recognised by
            their header (Label or Name, Hostname or IP, Port, Username, Group,
            Tags). Passwords in the file are not imported.
          </span>
          <div className="form-inline" style={{ marginTop: 10 }}>
            <button className="btn" onClick={() => fileInput.current?.click()}>Choose a CSV file…</button>
            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) readFile(f);
                e.target.value = "";
              }}
            />
          </div>
        </>
      )}
      {source === "putty" && !candidates && !error && <span className="hint">Reading PuTTY's sessions…</span>}
      {source === "putty" && candidates?.length === 0 && (
        <span className="hint">PuTTY has no saved ssh sessions on this account.</span>
      )}
      {error && <div className="import-error" style={{ marginTop: 8 }}>{error}</div>}

      {csv && (
        <span className="hint" style={{ marginTop: 8 }}>
          Read{" "}
          {Object.entries(csv.understood)
            .filter(([f]) => f !== "password")
            .map(([f, h]) => `${FIELD_LABELS[f] ?? f} from "${h}"`)
            .join(", ")}
          .{csv.skipped > 0 && ` ${csv.skipped} row(s) skipped: not ssh, or no address.`}
          {csv.hadPasswords && " The file has passwords; they were left out."}
        </span>
      )}

      {rows.length > 0 && (
        <>
          <div className="import-list">
            {rows.map(({ c, username, saved }) => {
              const disabled = !username || Boolean(saved);
              return (
                <label key={c.key} className={`import-row${disabled ? " disabled" : ""}`}>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={!disabled && selected.has(c.key)}
                    onChange={() => toggle(c.key)}
                  />
                  <span className="import-row-text">
                    <span className="import-row-name">{c.name}</span>
                    <span className="hint">
                      {username ? `${username}@` : ""}
                      {c.host}
                      {c.port !== 22 ? `:${c.port}` : ""}
                      {!username && " · no user (set one below)"}
                      {c.folder && ` · ${c.folder}`}
                      {c.tags.length > 0 && ` · ${c.tags.join(", ")}`}
                      {saved && ` · already saved as ${saved.name}`}
                    </span>
                    {c.note && <span className="hint">{c.note}</span>}
                    {failures[c.key] && <span className="import-error">{failures[c.key]}</span>}
                  </span>
                </label>
              );
            })}
          </div>
          {missingUser && (
            <div className="form-row">
              <label htmlFor="import-user">User for hosts without one</label>
              <input
                {...noAutoAssist}
                id="import-user"
                value={fallbackUser}
                placeholder="e.g. deploy"
                onChange={(e) => setFallbackUser(e.target.value)}
              />
            </div>
          )}
          <div className="form-row">
            <label htmlFor="import-folder">Folder for hosts without one (optional)</label>
            <input {...noAutoAssist} id="import-folder" value={folder} onChange={(e) => setFolder(e.target.value)} />
          </div>
        </>
      )}
    </Modal>
  );
}
