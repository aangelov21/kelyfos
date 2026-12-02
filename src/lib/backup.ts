import { ipc } from "./ipc";
import type { TagColorMap } from "./tags";
import type { AppTheme } from "./themes";
import type { Connection, PortForward, Preset, Snippet, StartupTask, Variable } from "./types";
import { forwardLabel } from "./hosts";

const BACKUP_TYPE = "kelyfos-backup";
const BACKUP_VERSION = 1;

interface Backup {
  type: string;
  version: number;
  exportedAt: string;
  /** Raw settings map: ui, terminal, customThemes, tagColors. */
  settings: Record<string, unknown>;
  connections: Connection[];
  /** Presets with their own variables inlined, since those travel together. */
  presets: { preset: Preset; variables: Variable[] }[];
  globalVariables: Variable[];
  /** Each entry is a `{ version, workspace }` object from workspace_export. */
  workspaces: unknown[];
  /** Absent from backups written before snippets existed. */
  snippets?: Snippet[];
}

/** Bundle every session setting into one portable JSON string. */
export async function exportAll(): Promise<string> {
  const [settings, connections, presets, globalVariables, workspaces, snippets] = await Promise.all([
    ipc.settingsGetAll(),
    ipc.connectionsList(),
    ipc.presetsList(),
    ipc.variablesList("global", null),
    ipc.workspacesList(),
    ipc.snippetsList(),
  ]);

  const workspaceExports = await Promise.all(
    workspaces.map((w) => ipc.workspaceExport(w.id).then((s) => JSON.parse(s)))
  );

  const presetExports = await Promise.all(
    presets.map(async (preset) => ({
      preset,
      variables: await ipc.variablesList("preset", preset.id),
    }))
  );

  const bundle: Backup = {
    type: BACKUP_TYPE,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings,
    connections,
    presets: presetExports,
    globalVariables,
    workspaces: workspaceExports,
    snippets,
  };
  return JSON.stringify(bundle, null, 2);
}

export type ParsedBackup = Partial<Backup>;

/** Read and check a backup file, without importing anything. */
export function parseBackup(jsonText: string): ParsedBackup {
  let bundle: ParsedBackup;
  try {
    bundle = JSON.parse(jsonText) as ParsedBackup;
  } catch {
    throw new Error("This file is not valid JSON.");
  }
  if (bundle?.type !== BACKUP_TYPE) {
    throw new Error("Not a Kelyfos backup file.");
  }
  if ((bundle.version ?? 0) > BACKUP_VERSION) {
    throw new Error(`Unsupported backup version: ${bundle.version}`);
  }
  return bundle;
}

/** A command a backup would have typed into a terminal, and where. */
export interface PreviewCommand {
  where: string;
  command: string;
}

export interface BackupPreview {
  /** `forwards` is listed because each rule opens a port when the host connects. */
  hosts: { name: string; address: string; keyPath: string | null; forwards: string[] }[];
  /** Every startup command, in the order it would run. */
  commands: PreviewCommand[];
  workspaces: number;
  presets: number;
  variables: number;
  /** Pasted only when clicked, so counted rather than listed with the commands that run on their own. */
  snippets: number;
  /** Which settings groups the file would overwrite or merge. */
  settings: string[];
}

interface ExportedTerminalLike {
  title?: string;
  startupTasks?: StartupTask[];
  connection?: {
    name?: string;
    host?: string;
    port?: number;
    username?: string;
    keyPath?: string | null;
    forwards?: PortForward[];
  } | null;
}

const commandsOf = (tasks: StartupTask[] | undefined) =>
  (tasks ?? []).flatMap((t) => (t.type === "command" ? [t.value] : []));

/**
 * What importing this backup would bring in, for the user to read first.
 *
 * A backup is not just settings. Its presets and its workspaces' terminals
 * carry startup commands, which are typed into a shell the moment such a
 * terminal opens, and its hosts are where those terminals connect. A file
 * someone sent as "my setup" is therefore a script, and it is shown as one:
 * every command, verbatim, with where it would run.
 */
export function previewBackup(bundle: ParsedBackup): BackupPreview {
  const hosts: BackupPreview["hosts"] = [];
  const commands: PreviewCommand[] = [];
  const addHost = (c: ExportedTerminalLike["connection"]) => {
    if (!c?.host) return;
    const address = `${c.username ?? ""}@${c.host}${c.port && c.port !== 22 ? `:${c.port}` : ""}`;
    if (hosts.some((h) => h.address === address)) return;
    hosts.push({
      name: c.name || c.host,
      address,
      keyPath: c.keyPath || null,
      forwards: (c.forwards ?? []).map(forwardLabel),
    });
  };

  for (const c of bundle.connections ?? []) addHost(c);

  for (const { preset } of bundle.presets ?? []) {
    for (const command of commandsOf(preset?.startupTasks)) {
      commands.push({ where: `Preset "${preset.name}"`, command });
    }
  }

  for (const entry of bundle.workspaces ?? []) {
    const ws = (entry as { workspace?: { name?: string; terminals?: ExportedTerminalLike[] } })
      ?.workspace;
    for (const t of ws?.terminals ?? []) {
      addHost(t.connection);
      for (const command of commandsOf(t.startupTasks)) {
        commands.push({ where: `${ws?.name ?? "Workspace"} › ${t.title ?? "terminal"}`, command });
      }
    }
  }

  const s = bundle.settings ?? {};
  const settings = [
    s.ui && "appearance",
    s.terminal && "terminal settings",
    Array.isArray(s.customThemes) && s.customThemes.length > 0 && "themes",
    s.tagColors && "tag colours",
  ].filter((x): x is string => Boolean(x));

  return {
    hosts,
    commands,
    workspaces: bundle.workspaces?.length ?? 0,
    presets: bundle.presets?.length ?? 0,
    variables: bundle.globalVariables?.length ?? 0,
    snippets: bundle.snippets?.length ?? 0,
    settings,
  };
}

/**
 * Restore a backup additively: settings and custom themes are merged, while
 * connections, global variables and workspaces are recreated as new entries
 * (re-importing your own backup therefore duplicates them rather than wiping
 * what you have). Takes a parsed bundle, so the caller shows `previewBackup`
 * of the same object and what is imported is exactly what was shown.
 */
export async function importAll(bundle: ParsedBackup): Promise<void> {
  const settings = bundle.settings ?? {};
  if (settings.ui) await ipc.settingsSet("ui", settings.ui);
  if (settings.terminal) await ipc.settingsSet("terminal", settings.terminal);

  // Merge custom themes by id so a restore never drops themes already present.
  if (Array.isArray(settings.customThemes)) {
    const current = ((await ipc.settingsGetAll())["customThemes"] as AppTheme[]) ?? [];
    const byId = new Map(current.map((t) => [t.id, t]));
    for (const t of settings.customThemes as AppTheme[]) byId.set(t.id, t);
    await ipc.settingsSet("customThemes", [...byId.values()]);
  }

  // Tag colours come across with the tags that ride on the imported records.
  // A colour already set locally wins: a tag is identified by its name, so the
  // same name must not end up painted two ways, and the colour this machine is
  // already reading its sidebar by is the one to keep.
  if (settings.tagColors && typeof settings.tagColors === "object") {
    const current = ((await ipc.settingsGetAll())["tagColors"] as TagColorMap) ?? {};
    await ipc.settingsSet("tagColors", {
      ...(settings.tagColors as TagColorMap),
      ...current,
    });
  }

  // Imported connections get fresh ids, so remember the mapping — a preset's
  // connectionId still points at the id the backup was written with.
  const connectionIds = new Map<string, string>();
  const savedById = new Map<string, Connection>();
  for (const c of bundle.connections ?? []) {
    // Saved without its jump host first: that is another host's *old* id,
    // which may not have been created yet, and the backend refuses a jump
    // host it cannot find.
    const saved = await ipc.connectionsSave({ ...c, id: "", jumpHostId: null });
    connectionIds.set(c.id, saved.id);
    savedById.set(c.id, saved);
  }
  // Then each jump host, mapped to the host it became here. One the backup
  // did not contain is dropped, so that host connects directly.
  for (const c of bundle.connections ?? []) {
    const jump = c.jumpHostId ? connectionIds.get(c.jumpHostId) : undefined;
    const saved = savedById.get(c.id);
    if (jump && saved) await ipc.connectionsSave({ ...saved, jumpHostId: jump });
  }

  for (const entry of bundle.presets ?? []) {
    const saved = await ipc.presetsSave({
      ...entry.preset,
      id: "",
      createdAt: "",
      connectionId: entry.preset.connectionId
        ? connectionIds.get(entry.preset.connectionId) ?? null
        : null,
    });
    for (const v of entry.variables) {
      await ipc.variablesSet({ ...v, id: "", scope: "preset", ownerId: saved.id });
    }
  }

  for (const v of bundle.globalVariables ?? []) {
    await ipc.variablesSet({ ...v, id: "", scope: "global", ownerId: null });
  }

  for (const w of bundle.workspaces ?? []) {
    await ipc.workspaceImport(JSON.stringify(w));
  }

  for (const s of bundle.snippets ?? []) {
    await ipc.snippetsSave({
      ...s,
      id: "",
      createdAt: "",
      // Absent before targets existed. A target the file does not carry (or
      // that failed to import) is dropped rather than pointed at nothing.
      targets: (s.targets ?? []).flatMap((id) => {
        const mapped = connectionIds.get(id);
        return mapped ? [mapped] : [];
      }),
    });
  }
}
