import type { Connection } from "./types";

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
