import { useEffect, useMemo, useRef, useState } from "react";

import { parseAddress } from "../../lib/address";
import { hostAddress, hostLine } from "../../lib/hosts";
import { findSavedHost, goToConnection, quickConnect } from "../../lib/openConnection";
import { openPresetTerminal } from "../../lib/openPreset";
import { hostsLabel, runOnTargets, sendSnippet, targetHosts } from "../../lib/snippets";
import { useSnippetsStore } from "../../stores/snippets";
import { useModsStore } from "../../lib/mods";
import { spaceName } from "../../lib/spaces";
import { noAutoAssist } from "../../lib/inputProps";
import { useAgentsStore } from "../../stores/agents";
import { useConnectionsStore } from "../../stores/connections";
import { usePresetsStore } from "../../stores/presets";
import { useTerminalsStore, workspaceStatus } from "../../stores/terminals";
import { useWorkspacesStore } from "../../stores/workspaces";

/** ⌘P on macOS, Ctrl+P elsewhere — Ctrl+P is a shell binding on macOS. */
const isMac = navigator.platform.toLowerCase().includes("mac");
export const QUICK_SEARCH_HINT = isMac ? "⌘P" : "Ctrl P";

/**
 * Opens the palette on the quick search combo. Listening in the capture phase
 * keeps the combo away from xterm, which would otherwise send it to the shell.
 */
export function useQuickSearchHotkey(open: () => void) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "p" || e.altKey || e.shiftKey) return;
      if (isMac ? !e.metaKey : !e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      open();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);
}

interface Item {
  key: string;
  group: string;
  label: string;
  sub?: string;
  /** Status class for the leading dot. Connections and presets have no live
   *  status of their own, so theirs stays the neutral idle grey. */
  status?: string;
  run: () => void | Promise<void>;
  /**
   * Keep the palette open until `run` settles, and show its error if it
   * fails. Only quick connect needs it: it saves a host, which the backend
   * can refuse, and a palette already closed would have nowhere to say so.
   */
  waits?: boolean;
}

interface Props {
  onClose: () => void;
}

/**
 * An address typed into the palette, when it is one: it has to name a user,
 * since a host needs one to be saved and ssh would otherwise guess. Anything
 * that splits to more than a single host token (an ssh command with other
 * options, a sentence) is left as an ordinary search.
 */
function typedAddress(query: string) {
  const q = query.trim();
  if (!q.includes("@")) return null;
  const { host, username, port } = parseAddress(q);
  if (!username || !host || /\s/.test(host)) return null;
  return { host, username, port: port ?? 22 };
}

/**
 * Go-to-anything palette: hosts, spaces and presets, and quick connect
 * when what is typed is an address.
 */
export function QuickSearch({ onClose }: Props) {
  const workspaces = useWorkspacesStore((s) => s.workspaces);
  const activeId = useWorkspacesStore((s) => s.activeId);
  const openWorkspace = useWorkspacesStore((s) => s.open);
  const connections = useConnectionsStore((s) => s.connections);
  const presets = usePresetsStore((s) => s.presets);
  const snippets = useSnippetsStore((s) => s.snippets);
  const modCommands = useModsStore((s) => s.commands);
  const runModCommand = useModsStore((s) => s.runCommand);
  const byWorkspace = useTerminalsStore((s) => s.byWorkspace);
  const statuses = useTerminalsStore((s) => s.statuses);
  const agents = useAgentsStore((s) => s.byTerminal);
  const heuristics = useAgentsStore((s) => s.byTerminalHeuristic);
  const finished = useAgentsStore((s) => s.finished);
  const activity = useTerminalsStore((s) => s.activity);

  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const items = useMemo<Item[]>(() => {
    // Hosts first, as in the sidebar: they are what the palette is mostly
    // opened for. A host behaves exactly as a click on it there does: its tab
    // if it has one, otherwise a new terminal in the focused pane.
    const out: Item[] = [...connections]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => ({
        key: `c:${c.id}`,
        group: "Hosts",
        label: c.name,
        sub: hostLine(c, connections),
        run: () => goToConnection(c),
      }));

    out.push(...workspaces.filter((w) => w.kind !== "hosts").map((w) => ({
      key: `w:${w.id}`,
      group: "Spaces",
      label: spaceName(w),
      sub:
        w.id === activeId
          ? "Active"
          : byWorkspace[w.id]?.length
            ? `${byWorkspace[w.id].length} terminals`
            : w.tags.join(", ") || undefined,
      status: workspaceStatus(byWorkspace[w.id], statuses, {
        agents,
        heuristics,
        finished,
        activity,
      }),
      run: () => openWorkspace(w.id),
    })));

    // A snippet is pasted into the terminal the user was last in, as a click
    // on it in the sidebar does. With no terminal to send it to, the palette
    // stays open and says so.
    for (const s of [...snippets].sort((a, b) => a.name.localeCompare(b.name))) {
      out.push({
        key: `s:${s.id}`,
        group: "Snippets",
        label: s.name,
        sub: s.command.split("\n")[0],
        run: async () => {
          if (!(await sendSnippet(s, false))) {
            throw new Error("Click into a terminal first, then pick the snippet.");
          }
        },
        waits: true,
      });
      // Run on its hosts. Picked by name from a typed search, which is
      // deliberate enough not to ask again (the sidebar's button does ask).
      const hosts = targetHosts(s, connections);
      if (hosts.length) {
        out.push({
          key: `sr:${s.id}`,
          group: "Snippets",
          label: `Run ${s.name}`,
          sub: `on ${hostsLabel(hosts)}`,
          run: () => {
            runOnTargets(s).catch(() => {});
          },
        });
      }
    }

    // Commands mods registered, run inside the mod's own worker.
    for (const c of modCommands) {
      out.push({
        key: `m:${c.modId}:${c.id}`,
        group: "Mods",
        label: c.title,
        sub: c.modName,
        run: () => runModCommand(c.modId, c.id),
      });
    }

    // A preset opens the same way, with its settings copied onto the terminal.
    for (const p of presets) {
      out.push({
        key: `p:${p.id}`,
        group: "Presets",
        label: p.name,
        sub: p.tags.join(", ") || undefined,
        run: () => openPresetTerminal(p),
      });
    }
    return out;
  }, [workspaces, connections, presets, snippets, modCommands, runModCommand, byWorkspace, statuses, agents, heuristics, finished, activity, activeId, openWorkspace]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const matches = items.filter((i) =>
      `${i.label} ${i.sub ?? ""}`.toLowerCase().includes(q)
    );

    // Quick connect goes first, so Enter on a typed address connects. When the
    // address is already saved it says which host it is, and Enter goes there
    // rather than saving a duplicate.
    const target = typedAddress(query);
    if (!target) return matches;
    const saved = findSavedHost(target, connections);
    const connect: Item = {
      key: "quick-connect",
      group: "Connect",
      label: `Connect to ${hostAddress(target)}`,
      sub: saved ? `Saved as ${saved.name}` : "Saves it as a new host",
      run: () => quickConnect(target),
      waits: true,
    };
    // The saved host would also match the text; one row for it is enough.
    return [connect, ...matches.filter((i) => !saved || i.key !== `c:${saved.id}`)];
  }, [items, query, connections]);

  // A shrinking result list must not leave the cursor past its end, and an
  // error belongs to the query that caused it.
  useEffect(() => {
    setIndex(0);
    setError("");
  }, [query]);

  useEffect(() => {
    listRef.current
      ?.querySelector(".quick-search-item.active")
      ?.scrollIntoView({ block: "nearest" });
  }, [index, filtered]);

  const choose = async (item: Item | undefined) => {
    if (!item || busy) return;
    if (!item.waits) {
      onClose();
      item.run();
      return;
    }
    setBusy(true);
    try {
      await item.run();
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setIndex((i) => (i + step + filtered.length) % filtered.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(filtered[index]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  let lastGroup = "";

  return (
    <div className="quick-search-backdrop" onMouseDown={onClose}>
      <div className="quick-search" onMouseDown={(e) => e.stopPropagation()}>
        <input
          {...noAutoAssist}
          autoFocus
          className="quick-search-input"
          placeholder="Go to a host, or type user@host to connect…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {error && (
          <div className="quick-search-error" role="alert">
            {error}
          </div>
        )}
        <div className="quick-search-list" ref={listRef}>
          {filtered.length === 0 && (
            <div className="quick-search-empty">No matches</div>
          )}
          {filtered.map((item, i) => {
            const heading = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.key}>
                {heading && <div className="quick-search-group">{heading}</div>}
                <div
                  className={`quick-search-item${i === index ? " active" : ""}`}
                  onMouseEnter={() => setIndex(i)}
                  onClick={() => choose(item)}
                >
                  <span className={`status-dot ${item.status ?? "idle"}`} />
                  <span className="quick-search-label">{item.label}</span>
                  {item.sub && <span className="quick-search-sub">{item.sub}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
