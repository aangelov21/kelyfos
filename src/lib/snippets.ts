import { ipc } from "./ipc";
import { openConnectionTerminal } from "./openConnection";
import { targetTerminal } from "./terminalHandles";
import type { Connection, Snippet } from "./types";
import { useConnectionsStore } from "../stores/connections";
import { useTerminalsStore } from "../stores/terminals";

/**
 * `${NAME}` replaced from the variables that apply to this terminal (global,
 * then workspace, then terminal), the same resolution startup tasks get.
 * Names with no variable are left as written, so a shell's own `${HOME}` still
 * reaches the shell.
 */
export function fillVariables(command: string, vars: Record<string, string>) {
  return command.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : whole
  );
}

/**
 * Put a snippet into the terminal the user was last in. Pasted, and only run
 * (Enter pressed) when asked for. Returns false when there is no terminal to
 * send it to, so the caller can say so.
 */
export async function sendSnippet(snippet: Snippet, run: boolean): Promise<boolean> {
  const target = targetTerminal();
  if (!target) return false;

  const workspaceId = useTerminalsStore.getState().get(target.id)?.workspaceId ?? null;
  const vars = await ipc.variablesResolve(workspaceId, target.id).catch(() => ({}));
  target.handle.paste(fillVariables(snippet.command, vars));
  if (run) target.handle.enter();
  target.handle.focus();
  return true;
}

/** A snippet's target hosts that still exist, in the order they were added. */
export function targetHosts(snippet: Snippet, connections: Connection[]) {
  return snippet.targets.flatMap((id) => connections.filter((c) => c.id === id));
}

/**
 * Run a snippet on its target hosts: a new tab per host, which connects and
 * types the command once the server is ready. The waiting, and the refusal to
 * type into a password or host-key question, are the backend's (the run_once
 * argument of pty_open); ${NAME} is filled there from that terminal's own
 * variables. Returns how many tabs it opened.
 */
export async function runOnTargets(snippet: Snippet): Promise<number> {
  const hosts = targetHosts(snippet, useConnectionsStore.getState().connections);
  for (const c of hosts) {
    await openConnectionTerminal(c, {
      title: `${c.name} · ${snippet.name}`,
      runOnce: snippet.command,
    });
  }
  return hosts.length;
}

/** "web-01", "web-01 and db-01", "3 hosts": for a button or a question. */
export function hostsLabel(hosts: Connection[]) {
  if (hosts.length === 1) return hosts[0].name;
  if (hosts.length === 2) return `${hosts[0].name} and ${hosts[1].name}`;
  return `${hosts.length} hosts`;
}
