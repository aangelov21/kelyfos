import type { Connection, PortForward } from "./types";

/**
 * How a host is shown wherever it is listed: the sidebar and the home screen
 * draw the same avatar, address and grouping, so a host looks like itself in
 * both.
 */

/** `user@host`, with the port only when it is not the default. */
export function hostAddress(c: Pick<Connection, "username" | "host" | "port">) {
  return `${c.username}@${c.host}${c.port !== 22 ? `:${c.port}` : ""}`;
}

/**
 * First letter or digit of the name. One character, not two: the avatar is a
 * landmark, and its colour (the first tag's) does the grouping.
 */
export function hostInitial(name: string) {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
}

/**
 * Hosts by folder, alphabetical at both levels. Hosts without a folder come
 * first, under the empty key, which is how the sidebar has always shown them.
 */
export function groupByFolder(connections: Connection[]): [string, Connection[]][] {
  const map = new Map<string, Connection[]>();
  for (const c of [...connections].sort((a, b) => a.name.localeCompare(b.name))) {
    const key = c.folder || "";
    map.set(key, [...(map.get(key) ?? []), c]);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The hosts `c` is reached through, outermost first, by name. Stops at a
 * missing host or a loop rather than throwing: this is for display, and the
 * backend refuses to open either.
 */
export function jumpPath(c: Connection, all: Connection[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>([c.id]);
  let next = c.jumpHostId;
  while (next && !seen.has(next)) {
    seen.add(next);
    const hop = all.find((x) => x.id === next);
    if (!hop) break;
    names.unshift(hop.name);
    next = hop.jumpHostId;
  }
  return names;
}

/** `user@host`, and the route to it when it goes through jump hosts. */
export function hostLine(c: Connection, all: Connection[]) {
  const via = jumpPath(c, all);
  return via.length ? `${hostAddress(c)} via ${via.join(" › ")}` : hostAddress(c);
}

/**
 * One forwarding rule in a line, from the side the user starts at:
 * "L 5432 → db.internal:5432" is localhost:5432 reaching db.internal:5432 as
 * the server sees it; "R" the other way round; "D" a SOCKS proxy.
 */
export function forwardLabel(f: PortForward) {
  if (f.kind === "dynamic") return `D ${f.listenPort} (SOCKS)`;
  return `${f.kind === "local" ? "L" : "R"} ${f.listenPort} → ${f.targetHost}:${f.targetPort}`;
}
