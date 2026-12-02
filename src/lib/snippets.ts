import { ipc } from "./ipc";
import { targetTerminal } from "./terminalHandles";
import type { Snippet } from "./types";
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
