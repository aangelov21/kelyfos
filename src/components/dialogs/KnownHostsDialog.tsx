import { useCallback, useEffect, useMemo, useState } from "react";

import { ipc } from "../../lib/ipc";
import { noAutoAssist } from "../../lib/inputProps";
import type { KnownHostsFile } from "../../lib/types";
import { Modal } from "../common/Modal";

interface Props {
  onClose: () => void;
  /** Open on one host's keys, found the way ssh finds them (hashed or not). */
  focus?: { host: string; port: number };
}

/**
 * ~/.ssh/known_hosts without a text editor (modules/known_hosts): every key
 * OpenSSH has accepted, with the fingerprint as ssh prints it, and the means
 * to remove the ones that are stale. The usual reason to be here is a server
 * that was rebuilt: ssh refuses it ("REMOTE HOST IDENTIFICATION HAS
 * CHANGED") until its old key is gone.
 */
export function KnownHostsDialog({ onClose, focus }: Props) {
  const [file, setFile] = useState<KnownHostsFile | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState(focus?.host ?? "");
  /** Lines ssh-keygen -F matched for the query, which catches hashed names. */
  const [found, setFound] = useState<number[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");

  const load = useCallback(async () => {
    try {
      setFile(await ipc.knownHostsList());
      setError("");
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const lookUp = useCallback(async (host: string, port: number) => {
    try {
      const lines = await ipc.knownHostsFind(host, port);
      setFound(lines);
      return lines;
    } catch (e) {
      setError(String(e));
      return [];
    }
  }, []);

  useEffect(() => {
    load().then(async () => {
      if (focus) setSelected(new Set(await lookUp(focus.host, focus.port)));
    });
  }, [load, lookUp, focus]);

  const q = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const entries = file?.entries ?? [];
    if (!q) return entries;
    return entries.filter(
      (e) =>
        found?.includes(e.line) ||
        e.hosts.some((h) => h.toLowerCase().includes(q)) ||
        e.fingerprint.toLowerCase().includes(q),
    );
  }, [file, q, found]);

  const hashedCount = file?.entries.filter((e) => e.hashed).length ?? 0;

  const toggle = (line: number) => {
    const next = new Set(selected);
    if (next.has(line)) next.delete(line);
    else next.add(line);
    setSelected(next);
    setConfirming(false);
  };

  const remove = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const lines = file.entries.filter((e) => selected.has(e.line)).map((e) => ({ line: e.line, text: e.text }));
      const n = await ipc.knownHostsRemove(lines);
      setDone(`Removed ${n} key${n === 1 ? "" : "s"}. The previous file is kept as known_hosts.old.`);
      setSelected(new Set());
      setFound(null);
      await load();
    } catch (e) {
      setError(String(e));
      await load();
    }
    setConfirming(false);
    setBusy(false);
  };

  /** "host" or "host:2222" → ssh-keygen -F for it. */
  const findTyped = () => {
    const m = query.trim().match(/^\[?([^\]\s]+?)\]?(?::(\d+))?$/);
    if (m) lookUp(m[1], m[2] ? Number(m[2]) : 22);
  };

  return (
    <Modal
      side
      title="Known hosts"
      onClose={onClose}
      width={560}
      footer={
        <>
          <button className="btn" onClick={onClose}>Close</button>
          {confirming ? (
            <button className="btn danger" disabled={busy} onClick={remove}>
              {busy ? "Removing…" : `Remove ${selected.size} key${selected.size === 1 ? "" : "s"}`}
            </button>
          ) : (
            <button className="btn primary" disabled={!selected.size} onClick={() => setConfirming(true)}>
              Remove selected…
            </button>
          )}
        </>
      }
    >
      <span className="hint">
        The keys ssh has accepted, from {file?.path ?? "~/.ssh/known_hosts"}. Remove a
        host's old key when its server was rebuilt and ssh refuses it; the next
        connection asks you to accept the new one.
      </span>
      {confirming && (
        <div className="known-hosts-warning">
          ssh will ask about these hosts again on the next connection, and you
          should compare the fingerprint it shows before saying yes.
        </div>
      )}

      <div className="form-inline" style={{ marginTop: 12 }}>
        <input
          {...noAutoAssist}
          style={{ flex: 1 }}
          value={query}
          placeholder="Filter by host or fingerprint"
          onChange={(e) => {
            setQuery(e.target.value);
            setFound(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && findTyped()}
        />
        {hashedCount > 0 && (
          <button className="btn" disabled={!q} onClick={findTyped} title="Ask OpenSSH which lines are this host's, hashed names included">
            Find host
          </button>
        )}
      </div>
      {hashedCount > 0 && (
        <span className="hint">
          {hashedCount} name{hashedCount === 1 ? " is" : "s are"} hashed and cannot be read. Type a
          host (or host:port) and press Find host to see which are its.
        </span>
      )}

      {error && <div className="import-error" style={{ marginTop: 8 }}>{error}</div>}
      {done && <div className="hint" style={{ marginTop: 8 }}>{done}</div>}
      {file && !file.exists && <div className="hint" style={{ marginTop: 12 }}>There is no known_hosts file yet.</div>}
      {file && file.exists && rows.length === 0 && (
        <div className="hint" style={{ marginTop: 12 }}>{q ? "No key matches." : "No keys."}</div>
      )}

      <div className="import-list">
        {rows.map((e) => (
          <label key={e.line} className="import-row known-host-row">
            <input type="checkbox" checked={selected.has(e.line)} onChange={() => toggle(e.line)} />
            <span className="import-row-text">
              <span className="import-row-name">
                {e.hashed ? <em className="known-host-hashed">Hashed name</em> : e.hosts.join(", ")}
                {e.marker && <span className="known-host-marker">{e.marker.slice(1)}</span>}
              </span>
              <span className="hint known-host-key">
                {e.keyType} · {e.fingerprint} · line {e.line}
              </span>
            </span>
          </label>
        ))}
      </div>
      {file && file.skipped > 0 && (
        <span className="hint">{file.skipped} line(s) could not be read and are left as they are.</span>
      )}
    </Modal>
  );
}
