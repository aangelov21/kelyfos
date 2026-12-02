import { useEffect, useState } from "react";

import { ipc } from "./ipc";
import type { Workspace } from "./types";

/**
 * How often the spaces' branches are read again while the window has focus.
 * Each read starts `git`, ~30-50 ms on Windows, once per space with a folder;
 * a checkout done in a terminal shows up within this, and switching back to
 * the window from an editor refreshes at once.
 */
const REFRESH_MS = 20_000;

/** The git branch of each space's folder, keyed by space id; absent for a
 *  space with no folder, or a folder that is not a repository. */
export function useBranches(spaces: Workspace[]) {
  const [branches, setBranches] = useState<Record<string, string>>({});
  // A key that changes only when the folders do, so a re-render with the same
  // spaces (any status dot changing) does not start git again.
  const key = spaces
    .filter((w) => w.folder)
    .map((w) => `${w.id}=${w.folder}`)
    .join("|");

  useEffect(() => {
    const targets = key
      ? key.split("|").map((pair) => {
          const at = pair.indexOf("=");
          return { id: pair.slice(0, at), folder: pair.slice(at + 1) };
        })
      : [];
    let cancelled = false;

    const read = async () => {
      if (!targets.length) {
        setBranches({});
        return;
      }
      const found = await Promise.all(
        targets.map(async (t) => [t.id, await ipc.gitBranch(t.folder).catch(() => null)] as const)
      );
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const [id, branch] of found) if (branch) next[id] = branch;
      setBranches(next);
    };

    read();
    const timer = window.setInterval(() => {
      if (document.hasFocus()) read();
    }, REFRESH_MS);
    window.addEventListener("focus", read);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [key]);

  return branches;
}
