/**
 * Hosts from other apps, as rows to preview before anything is saved: PuTTY's
 * saved sessions (read by modules/putty) and CSV files (Termius and most
 * other clients can produce one).
 *
 * Termius does not publish its CSV columns, so columns are recognised by name
 * rather than position, from the names such files use. The preview says which
 * columns were understood. Passwords are never imported, even when a file has
 * them: Kelyfos keeps passwords only in the system keychain, per host, saved
 * by the user (Edit host).
 */

export interface ImportCandidate {
  key: string;
  name: string;
  host: string;
  port: number;
  username: string | null;
  folder: string;
  tags: string[];
  /** An OpenSSH key file to use; .ppk files are not (see note). */
  keyPath: string | null;
  /** Something the user should know about this row. */
  note: string | null;
}

/** RFC 4180-ish: quoted fields, doubled quotes, commas and newlines in quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim()));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Header names each field is recognised by, compared without case or punctuation. */
const COLUMNS: Record<string, string[]> = {
  name: ["label", "name", "alias", "title", "displayname", "sessionname"],
  host: ["hostnameip", "hostname", "host", "address", "ip", "ipaddress", "server", "hostip"],
  port: ["port", "sshport"],
  username: ["username", "user", "login", "sshusername"],
  folder: ["group", "groups", "folder", "parentgroup", "path", "directory"],
  tags: ["tags", "tag"],
  protocol: ["protocol", "type"],
  password: ["password", "pass", "sshpassword"],
};

export interface CsvImport {
  candidates: ImportCandidate[];
  /** Field → the header it was read from. */
  understood: Record<string, string>;
  /** Rows skipped for not being ssh, or having no address. */
  skipped: number;
  hadPasswords: boolean;
}

export function fromCsv(text: string): CsvImport | { error: string } {
  const rows = parseCsv(text);
  if (rows.length < 2) return { error: "The file has no rows below its header." };
  const header = rows[0].map(norm);
  const index: Record<string, number> = {};
  const understood: Record<string, string> = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    // First by the preferred order of names, so "Hostname/IP" wins over "Host".
    for (const n of names) {
      const i = header.indexOf(n);
      if (i >= 0 && !Object.values(index).includes(i)) {
        index[field] = i;
        understood[field] = rows[0][i].trim();
        break;
      }
    }
  }
  if (index.host === undefined) {
    return {
      error: `No column for the address was found. The header row reads: ${rows[0].join(", ")}. Name it Hostname, Host or IP.`,
    };
  }
  const cell = (r: string[], f: string) => (index[f] !== undefined ? (r[index[f]] ?? "").trim() : "");
  let skipped = 0;
  let hadPasswords = false;
  const candidates: ImportCandidate[] = [];
  rows.slice(1).forEach((r, i) => {
    const protocol = cell(r, "protocol").toLowerCase();
    let host = cell(r, "host");
    if (!host || (protocol && protocol !== "ssh")) {
      skipped++;
      return;
    }
    if (cell(r, "password")) hadPasswords = true;
    let username = cell(r, "username") || null;
    // user@host in the address column.
    const at = host.lastIndexOf("@");
    if (at > 0) {
      username = username ?? host.slice(0, at);
      host = host.slice(at + 1);
    }
    const port = Number(cell(r, "port")) || 22;
    candidates.push({
      key: `csv-${i}`,
      name: cell(r, "name") || host,
      host,
      port: port > 0 && port < 65536 ? port : 22,
      username,
      folder: cell(r, "folder"),
      tags: cell(r, "tags")
        .split(/[;,|]/)
        .map((t) => t.trim())
        .filter(Boolean),
      keyPath: null,
      note: null,
    });
  });
  return { candidates, understood, skipped, hadPasswords };
}

export interface PuttySession {
  name: string;
  host: string;
  port: number;
  username: string | null;
  keyFile: string | null;
}

export function fromPutty(sessions: PuttySession[]): ImportCandidate[] {
  return sessions.map((s, i) => {
    const ppk = s.keyFile?.toLowerCase().endsWith(".ppk") ?? false;
    return {
      key: `putty-${i}`,
      name: s.name,
      host: s.host,
      port: s.port,
      username: s.username,
      folder: "",
      tags: [],
      keyPath: s.keyFile && !ppk ? s.keyFile : null,
      note: ppk
        ? "Its key is in PuTTY's .ppk format, which OpenSSH cannot read. In PuTTYgen, load it and use Conversions → Export OpenSSH key, then set that file on the host."
        : null,
    };
  });
}
