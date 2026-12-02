import { useEffect, useMemo, useRef, useState } from "react";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";

import { CONNECTION_DRAG_TYPE, setDraggedConnection } from "../../lib/dragConnection";
import { PRESET_DRAG_TYPE, setDraggedPreset } from "../../lib/dragPreset";
import { ipc } from "../../lib/ipc";
import { goToConnection, openConnectionTerminal, openHostFiles } from "../../lib/openConnection";
import { openPresetTerminal } from "../../lib/openPreset";
import { forwardLabel, groupByFolder, hostInitial, hostLine } from "../../lib/hosts";
import { tagColor } from "../../lib/tags";
import { noAutoAssist } from "../../lib/inputProps";
import type { Connection, Preset, Snippet, Team, Workspace } from "../../lib/types";
import { hostsLabel, runOnTargets, sendSnippet, targetHosts } from "../../lib/snippets";
import { aggregateStatus } from "../../lib/agentStatus";
import { pickFolderAsSpace } from "../../lib/newSpace";
import {
  agentRows,
  isSpace,
  pinnedFirst,
  shortAgo,
  spaceColor,
  togglePin,
  type AgentGroup,
  type AgentRow,
} from "../../lib/spaces";
import { useBranches } from "../../lib/useBranches";
import { getWorkspace, whenWorkspaceReady } from "../../lib/workspaceHandles";
import { useSnippetsStore } from "../../stores/snippets";
import { useAgentMessagesStore } from "../../stores/agentMessages";
import { AgentMessageDialog } from "../dialogs/AgentMessageDialog";
import { TeamDialog } from "../dialogs/TeamDialog";
import { TeamPanel } from "../dialogs/TeamPanel";
import { useTeamsStore } from "../../stores/teams";
import { useAgentsStore } from "../../stores/agents";
import { useConnectionsStore } from "../../stores/connections";
import { usePresetsStore } from "../../stores/presets";
import { useSettingsStore } from "../../stores/settings";
import { useTerminalsStore, workspaceStatus } from "../../stores/terminals";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ConfirmDialog, type ConfirmRequest } from "../common/ConfirmDialog";
import { ContextMenu, MenuItem } from "../common/ContextMenu";
import { QUICK_SEARCH_HINT } from "../common/QuickSearch";
import { ScrollArea } from "../common/ScrollArea";
import { TagChip } from "../common/TagChip";
import { ConnectionDialog } from "../dialogs/ConnectionDialog";
import { PresetDialog } from "../dialogs/PresetDialog";
import { SnippetDialog } from "../dialogs/SnippetDialog";
import { SshConfigImportDialog } from "../dialogs/SshConfigImportDialog";
import { WorkspaceDialog } from "../dialogs/WorkspaceDialog";
import type { SectionId } from "../dialogs/SettingsDialog";

/** Section heading glyphs; the terminal one matches the tabstrip overflow icon. */
function WorkspacesIcon() {
  return (
    <svg viewBox="0 -960 960 960" width="14" height="14" fill="currentColor" aria-hidden>
      <path d="M160-440v-295.38q0-27.62 18.5-46.12Q197-800 224.62-800H440v360H160Zm240-40Zm120-320h215.38q27.62 0 46.12 18.5Q800-763 800-735.13V-600H520v-200Zm0 640v-360h280v295.38q0 27.62-18.5 46.12Q763-160 735.38-160H520ZM160-360h280v200H224.62q-27.62 0-46.12-18.5Q160-197 160-224.87V-360Zm240 40Zm160-320Zm0 160Zm-360 0h200v-280H224.62q-10.77 0-17.7 6.92-6.92 6.93-6.92 17.7V-480Zm360-160h200v-95.38q0-10.77-6.92-17.7-6.93-6.92-17.7-6.92H560v120Zm0 160v280h175.38q10.77 0 17.7-6.92 6.92-6.93 6.92-17.7V-480H560ZM200-320v95.38q0 10.77 6.92 17.7 6.93 6.92 17.7 6.92H400v-120H200Z" />
    </svg>
  );
}

function ConnectionsIcon() {
  return (
    <svg viewBox="0 -960 960 960" width="14" height="14" fill="currentColor" aria-hidden>
      <path d="M55.39-150.77v-60h849.22v60H55.39Zm116.92-100q-30.31 0-51.31-21-21-21-21-51.31v-415.38q0-30.31 21-51.31 21-21 51.31-21h615.38q30.31 0 51.31 21 21 21 21 51.31v415.38q0 30.31-21 51.31-21 21-51.31 21H172.31Zm0-60h615.38q4.62 0 8.46-3.84 3.85-3.85 3.85-8.47v-415.38q0-4.62-3.85-8.46-3.84-3.85-8.46-3.85H172.31q-4.62 0-8.46 3.85-3.85 3.84-3.85 8.46v415.38q0 4.62 3.85 8.47 3.84 3.84 8.46 3.84Zm-12.31 0v-440 440Z" />
    </svg>
  );
}

function PresetsIcon() {
  return (
    <svg viewBox="0 -960 960 960" width="14" height="14" fill="currentColor" aria-hidden>
      <path d="M584.62-120q-27.62 0-46.12-18.5Q520-157 520-184.62v-150.76q0-27.62 18.5-46.12Q557-400 584.62-400h230.76q27.62 0 46.12 18.5Q880-363 880-335.38v150.76q0 27.62-18.5 46.12Q843-120 815.38-120H584.62Zm0-40h230.76q10.77 0 17.7-6.92 6.92-6.93 6.92-17.7v-150.76q0-10.77-6.92-17.7-6.93-6.92-17.7-6.92H584.62q-10.77 0-17.7 6.92-6.92 6.93-6.92 17.7v150.76q0 10.77 6.92 17.7 6.93 6.92 17.7 6.92ZM443.85-386q-28.39-10.92-46.66-36.15-18.27-25.23-18.27-57.85 0-41.85 29.08-70.92Q437.08-580 478.92-580q40.48 0 69.09 27.54 28.61 27.54 30.91 67.08h-9.69q-8.69.76-15.88 1.88-7.2 1.12-14.66 3.35v-1.62Q537.92-506 520.54-523q-17.39-17-42-17-24.62 0-42.12 17.5-17.5 17.5-17.5 42.25 0 20.79 11.73 36.14 11.73 15.34 29.43 21.11-5.85 8.54-9.77 17.54-3.93 9-6.46 19.46Zm35.07-94Zm-73.54 360-14.46-115.69q-19.15-5.77-41.42-18.16-22.27-12.38-37.88-26.53L204.92-235l-74.61-130 92.23-69.54q-1.77-10.84-2.92-22.34-1.16-11.5-1.16-21.97 0-10.46 1.16-21.57 1.15-11.12 2.92-25.04L130.31-595l74.61-128.46 105.93 44.61q17.92-14.92 38.77-26.92 20.84-12 40.53-18.54L405.38-840h149.24l14.46 116.46q23 8.08 40.65 18.54 17.65 10.46 36.35 26.15l109-44.61L829.69-595l-95.31 71.85q3.31 12.38 3.7 22.73.38 10.34.38 20.42h-41.54q-.23-17.46-2.23-30.81-2-13.34-6-27.88L777.77-606 738-674l-102.08 42.77q-18.15-19.92-47.73-37.35-29.57-17.42-55.96-23.11L520-800h-79.77l-12.46 107.54q-30.23 6.46-55.58 20.81-25.34 14.34-50.42 39.42L222-674l-39.77 68L269-541.23q-5 13.46-7 29.23t-2 32.56q0 15.81 2 30.62 2 14.82 6.23 29.05l-86 65.77L222-286l99-42q24 24.23 54.38 40.08 30.39 15.84 64.62 23.15V-120h-34.62Zm73.54-360ZM700-260Z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      className="sidebar-search-icon"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

/** A prompt: a saved command. */
function SnippetsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m7 10 3 2-3 2M12 15h5" />
    </svg>
  );
}

/** Three dots: more for a section, in a menu. */
function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

/** A folder: open a project folder as a space. */
function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </svg>
  );
}

/** A spark: the agents at work in the spaces. */
function AgentsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.5 2.5M15.2 15.2l2.5 2.5M6.3 17.7l2.5-2.5M15.2 8.8l2.5-2.5" />
    </svg>
  );
}

/** A pin: this row stays at the top of its list. */
function PinIcon() {
  return (
    <svg className="pin-mark" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-label="Pinned">
      <path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z" />
    </svg>
  );
}

/** Three heads: agents working together. */
function TeamsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="8" r="3" />
      <circle cx="5" cy="10" r="2.2" />
      <circle cx="19" cy="10" r="2.2" />
      <path d="M7 19a5 5 0 0 1 10 0M1.5 18a3.6 3.6 0 0 1 5-3.2M22.5 18a3.6 3.6 0 0 0-5-3.2" />
    </svg>
  );
}

/** A speech bubble: write to an agent. */
function MessageIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12Z" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .32 1.77l.06.06a1.9 1.9 0 1 1-2.7 2.7l-.05-.06a1.6 1.6 0 0 0-1.78-.32 1.6 1.6 0 0 0-.97 1.47V21a1.9 1.9 0 0 1-3.8 0v-.1a1.6 1.6 0 0 0-1.04-1.46 1.6 1.6 0 0 0-1.77.32l-.06.06a1.9 1.9 0 1 1-2.7-2.7l.06-.06a1.6 1.6 0 0 0 .32-1.77 1.6 1.6 0 0 0-1.47-.98H3a1.9 1.9 0 0 1 0-3.8h.1a1.6 1.6 0 0 0 1.46-1.03 1.6 1.6 0 0 0-.32-1.78l-.06-.05a1.9 1.9 0 1 1 2.7-2.7l.06.06a1.6 1.6 0 0 0 1.77.32H9a1.6 1.6 0 0 0 .97-1.47V3a1.9 1.9 0 1 1 3.8 0v.1a1.6 1.6 0 0 0 .97 1.47 1.6 1.6 0 0 0 1.78-.32l.05-.06a1.9 1.9 0 1 1 2.7 2.7l-.06.06a1.6 1.6 0 0 0-.32 1.77V9a1.6 1.6 0 0 0 1.47.97H21a1.9 1.9 0 0 1 0 3.8h-.1a1.6 1.6 0 0 0-1.47.97Z" />
    </svg>
  );
}

/** Waiting first: it is the one group that stays stuck until somebody acts. */
const AGENT_GROUPS: { group: AgentGroup | "pinned"; label: string }[] = [
  { group: "waiting", label: "Waiting for you" },
  { group: "working", label: "Working" },
  { group: "idle", label: "Idle" },
];

/** One shared empty list for the pin selectors; see NO_ENTRIES in TeamPanel. */
const NO_PINS: string[] = [];

/** Statuses worth a dot on the other mode's switch: something over there is
 *  waiting to be looked at. */
const NOTICE: string[] = ["ai_waiting", "ai_done", "error"];

/** Points the way the panel would move, so it reads as its own action. */
function ChevronIcon({ dir }: { dir: "left" | "right" }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={dir === "left" ? "m14 7-5 5 5 5" : "m10 7 5 5-5 5"} />
    </svg>
  );
}

/**
 * Alphabetical throughout the sidebar: the lists come back in insertion order,
 * which is the one order the user cannot predict from the row itself. Every
 * caller sorts a filter() copy, so the stores' own arrays are never touched.
 */
const byName = <T extends { name: string }>(a: T, b: T) =>
  a.name.localeCompare(b.name);

/** How a host's dot reads in its tooltip, by the status it shows. */
const HOST_STATE: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  error: "Could not connect, or dropped,",
  disconnected: "Ended",
};

interface Menu {
  x: number;
  y: number;
  items: MenuItem[];
}

interface Props {
  onOpenQuickSearch: () => void;
  /** Opens Settings, at the given section (Terminal when none). */
  onOpenSettings: (section?: SectionId) => void;
}

/** Bring a terminal forward wherever it is: its workspace, then its tab. */
function goToTerminal(row: Pick<AgentRow, "workspaceId" | "terminalId">) {
  useWorkspacesStore.getState().open(row.workspaceId);
  const handle = getWorkspace(row.workspaceId);
  if (handle) handle.focusTerminal(row.terminalId);
  else whenWorkspaceReady(row.workspaceId, (h) => h.focusTerminal(row.terminalId));
}

export function Sidebar({ onOpenQuickSearch, onOpenSettings }: Props) {
  const workspaces = useWorkspacesStore((s) => s.workspaces);
  const mode = useWorkspacesStore((s) => s.mode);
  const setMode = useWorkspacesStore((s) => s.setMode);
  const titles = useAgentsStore((s) => s.titles);
  const agentSince = useAgentsStore((s) => s.since);
  // Re-render twice a minute so "working 3m" keeps counting.
  const [, setClock] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setClock((c) => c + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const claudeInstalled = useAgentsStore((s) => s.installed);
  const wsSearch = useWorkspacesStore((s) => s.search);
  const setWsSearch = useWorkspacesStore((s) => s.setSearch);
  const openWorkspace = useWorkspacesStore((s) => s.open);
  const activeId = useWorkspacesStore((s) => s.activeId);
  const openIds = useWorkspacesStore((s) => s.openIds);
  const removeWorkspace = useWorkspacesStore((s) => s.remove);
  const duplicateWorkspace = useWorkspacesStore((s) => s.duplicate);

  const connections = useConnectionsStore((s) => s.connections);
  const removeConnection = useConnectionsStore((s) => s.remove);
  const duplicateConnection = useConnectionsStore((s) => s.duplicate);

  const presets = usePresetsStore((s) => s.presets);
  const removePreset = usePresetsStore((s) => s.remove);
  const duplicatePreset = usePresetsStore((s) => s.duplicate);

  const snippets = useSnippetsStore((s) => s.snippets);
  const removeSnippet = useSnippetsStore((s) => s.remove);
  const duplicateSnippet = useSnippetsStore((s) => s.duplicate);

  const byWorkspace = useTerminalsStore((s) => s.byWorkspace);
  const statuses = useTerminalsStore((s) => s.statuses);
  const agents = useAgentsStore((s) => s.byTerminal);
  const heuristics = useAgentsStore((s) => s.byTerminalHeuristic);
  const finished = useAgentsStore((s) => s.finished);
  const activity = useTerminalsStore((s) => s.activity);

  const collapsedFolders = useSettingsStore((s) => s.ui.collapsedFolders);
  const collapsed = useSettingsStore((s) => s.ui.sidebarCollapsed ?? false);
  const setUi = useSettingsStore((s) => s.setUi);
  const tagColors = useSettingsStore((s) => s.tagColors);

  // The element handed to setDragImage() has to stay in the document while the
  // drag runs (the browser rasterizes it on the next frame), so it is parked
  // off-screen and torn down on dragend.
  const dragImageRef = useRef<HTMLDivElement | null>(null);

  const makeDragImage = (name: string) => {
    dragImageRef.current?.remove();
    const el = document.createElement("div");
    el.className = "connection-drag-image";
    const dot = document.createElement("span");
    dot.className = "dot";
    el.append(dot, document.createTextNode(name));
    document.body.appendChild(el);
    dragImageRef.current = el;
    return el;
  };

  const [menu, setMenu] = useState<Menu | null>(null);
  const [confirming, setConfirming] = useState<ConfirmRequest | null>(null);
  const [editWorkspace, setEditWorkspace] = useState<Workspace | null>(null);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [editConnection, setEditConnection] = useState<Connection | null>(null);
  const [creatingConnection, setCreatingConnection] = useState(false);
  const [importingConfig, setImportingConfig] = useState(false);
  const [editPreset, setEditPreset] = useState<Preset | null>(null);
  const [creatingPreset, setCreatingPreset] = useState(false);
  const [editSnippet, setEditSnippet] = useState<Snippet | null>(null);
  // Recipients ticked when the message dialog opens; null when it is closed.
  const [messaging, setMessaging] = useState<string[] | null>(null);
  const queuedMessages = useAgentMessagesStore((s) => s.queued);
  const pinnedSpaces = useSettingsStore((s) => s.ui.pinnedSpaces ?? NO_PINS);
  const pinnedAgents = useSettingsStore((s) => s.ui.pinnedAgents ?? NO_PINS);
  const teams = useTeamsStore((s) => s.teams);
  const removeTeam = useTeamsStore((s) => s.remove);
  const [editTeam, setEditTeam] = useState<Team | null>(null);
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [openTeamId, setOpenTeamId] = useState<string | null>(null);
  const [creatingSnippet, setCreatingSnippet] = useState(false);
  // Said under the section for a moment when there is no terminal to send to;
  // a snippet that silently does nothing reads as broken.
  const [snippetNotice, setSnippetNotice] = useState("");
  const noticeTimer = useRef<number | undefined>(undefined);

  const filteredWorkspaces = useMemo(() => {
    // The rail has no search field, so a query left behind before collapsing
    // would hide workspaces with nothing on screen explaining why.
    const q = collapsed ? "" : wsSearch.toLowerCase();
    return workspaces
      .filter(isSpace)
      .filter(
        (w) =>
          w.name.toLowerCase().includes(q) ||
          w.folder.toLowerCase().includes(q) ||
          w.tags.some((t) => t.toLowerCase().includes(q))
      )
      .sort(byName);
  }, [workspaces, wsSearch, collapsed]);

  const branches = useBranches(filteredWorkspaces);

  // Claude, wherever it runs: the spaces' terminals and the hosts area's.
  const agentList = useMemo(
    () =>
      agentRows(workspaces, openIds, byWorkspace, statuses, { agents, heuristics, finished, activity }, titles, agentSince),
    [workspaces, openIds, byWorkspace, statuses, agents, heuristics, finished, activity, titles, agentSince]
  );

  const hostsAreaWs = workspaces.find((w) => w.kind === "hosts");

  const filteredConnections = useMemo(() => {
    const q = wsSearch.toLowerCase();
    return connections
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.host.toLowerCase().includes(q) ||
          c.username.toLowerCase().includes(q) ||
          c.tags.some((t) => t.toLowerCase().includes(q))
      )
      .sort(byName);
  }, [connections, wsSearch]);

  // Tabs per host that are on screen, and the state of the best of them. Only
  // open workspaces count: a terminal saved in a closed one has no session
  // behind it. Since the session is ssh itself, its status is the
  // connection's: connected, still connecting, or ended (an ssh failure is
  // "error"). One working tab is what matters, so a live one outranks a
  // failed one, and a failed one outranks a clean end.
  const openHosts = useMemo(() => {
    const rank: Record<string, number> = { connected: 4, busy: 4, connecting: 3, error: 2 };
    const hosts: Record<string, { count: number; status: string }> = {};
    for (const id of openIds) {
      for (const t of byWorkspace[id] ?? []) {
        if (!t.connectionId) continue;
        const raw = statuses[t.id]?.status ?? "connecting";
        const status = raw === "busy" ? "connected" : raw;
        const prev = hosts[t.connectionId];
        hosts[t.connectionId] = {
          count: (prev?.count ?? 0) + 1,
          status:
            prev && (rank[prev.status] ?? 1) >= (rank[status] ?? 1) ? prev.status : status,
        };
      }
    }
    return hosts;
  }, [openIds, byWorkspace, statuses]);

  const filteredSnippets = useMemo(() => {
    const q = wsSearch.toLowerCase();
    return snippets
      .filter(
        (s) =>
          s.name.toLowerCase().includes(q) || s.command.toLowerCase().includes(q)
      )
      .sort(byName);
  }, [snippets, wsSearch]);

  const runSnippet = async (s: Snippet, run: boolean) => {
    if (await sendSnippet(s, run)) return;
    setSnippetNotice("Click into a terminal first, then the snippet.");
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setSnippetNotice(""), 3500);
  };

  const filteredPresets = useMemo(() => {
    const q = wsSearch.toLowerCase();
    return presets
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.tags.some((t) => t.toLowerCase().includes(q))
      )
      .sort(byName);
  }, [presets, wsSearch]);

  const connectionFolders = useMemo(
    () => groupByFolder(filteredConnections),
    [filteredConnections]
  );

  // While searching, every folder opens: a hidden match reads as "no results".
  const isCollapsed = (folder: string) =>
    !wsSearch && collapsedFolders.includes(folder);

  const toggleFolder = (folder: string) =>
    setUi({
      collapsedFolders: collapsedFolders.includes(folder)
        ? collapsedFolders.filter((f) => f !== folder)
        : [...collapsedFolders, folder],
    });

  const exportWorkspace = async (w: Workspace) => {
    const json = await ipc.workspaceExport(w.id);
    const path = await saveFileDialog({
      defaultPath: `${w.name.toLowerCase().replace(/\s+/g, "-")}.workspace.json`,
      filters: [{ name: "Space", extensions: ["json"] }],
    });
    if (path) await writeTextFile(path, json);
  };

  const workspaceMenu = (e: React.MouseEvent, w: Workspace) => {
    e.preventDefault();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Open", onClick: () => openWorkspace(w.id) },
        {
          label: pinnedSpaces.includes(w.id) ? "Unpin" : "Pin to top",
          onClick: () => setUi({ pinnedSpaces: togglePin(pinnedSpaces, w.id) }),
        },
        { label: "Edit…", onClick: () => setEditWorkspace(w) },
        { label: "Duplicate", onClick: () => duplicateWorkspace(w.id) },
        { label: "Export…", onClick: () => exportWorkspace(w) },
        { separator: true, label: "" },
        {
          label: "Delete",
          danger: true,
          onClick: () =>
            setConfirming({
              title: "Delete space",
              message: `Delete space "${w.name}"?`,
              detail: byWorkspace[w.id]?.length
                ? `Its ${byWorkspace[w.id].length} terminal(s) and its variables are deleted too.`
                : "Its variables are deleted too.",
              onConfirm: () => removeWorkspace(w.id),
            }),
        },
      ],
    });
  };

  const connectionMenu = (e: React.MouseEvent, c: Connection) => {
    e.preventDefault();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Connect", onClick: () => goToConnection(c) },
        { label: "Open new session", onClick: () => openConnectionTerminal(c) },
        { label: "Open files (sftp)", onClick: () => openHostFiles(c) },
        { label: "Edit…", onClick: () => setEditConnection(c) },
        { label: "Duplicate", onClick: () => duplicateConnection(c.id) },
        { separator: true, label: "" },
        {
          label: "Delete",
          danger: true,
          onClick: () => {
            const affected = presets.filter((p) => p.connectionId === c.id);
            // The database clears their reference (ON DELETE SET NULL); said
            // here so the change in how they connect is not a surprise later.
            const through = connections.filter((x) => x.jumpHostId === c.id);
            const details = [
              affected.length
                ? `${affected.length} preset(s) built on it are deleted too: ${affected
                    .map((p) => p.name)
                    .join(", ")}.`
                : "",
              through.length
                ? `${through.map((x) => x.name).join(", ")} ${
                    through.length === 1 ? "connects" : "connect"
                  } through it, and will connect directly instead.`
                : "",
            ].filter(Boolean);
            setConfirming({
              title: "Delete host",
              message: `Delete host "${c.name}"?`,
              detail: details.length ? details.join(" ") : undefined,
              onConfirm: () => removeConnection(c.id),
            });
          },
        },
      ],
    });
  };

  const presetMenu = (e: React.MouseEvent, p: Preset) => {
    e.preventDefault();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Open terminal", onClick: () => openPresetTerminal(p) },
        { label: "Edit…", onClick: () => setEditPreset(p) },
        { label: "Duplicate", onClick: () => duplicatePreset(p.id) },
        { separator: true, label: "" },
        {
          label: "Delete",
          danger: true,
          onClick: () =>
            setConfirming({
              title: "Delete preset",
              message: `Delete preset "${p.name}"?`,
              detail: "Terminals already opened from it are not affected.",
              onConfirm: () => removePreset(p.id),
            }),
        },
      ],
    });
  };

  // Running on hosts always asks first, naming them and the command: it
  // connects to servers and executes there, so it is a step further than even
  // "Paste and run", which at least lands in a terminal the user is looking at.
  const askRunOnTargets = (s: Snippet) => {
    const hosts = targetHosts(s, connections);
    if (!hosts.length) return;
    const lines = s.command.split("\n");
    setConfirming({
      title: "Run snippet",
      message: `Run "${s.name}" on ${hosts.map((c) => c.name).join(", ")}?`,
      detail: `Each host opens in a new tab and runs: ${lines[0]}${
        lines.length > 1 ? ` (and ${lines.length - 1} more line${lines.length > 2 ? "s" : ""})` : ""
      }`,
      confirmLabel: "Run",
      onConfirm: () => {
        runOnTargets(s).catch(() => {});
      },
    });
  };

  const snippetMenu = (e: React.MouseEvent, s: Snippet) => {
    e.preventDefault();
    const hosts = targetHosts(s, connections);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Paste", onClick: () => runSnippet(s, false) },
        { label: "Paste and run", onClick: () => runSnippet(s, true) },
        ...(hosts.length
          ? [{ label: `Run on ${hostsLabel(hosts)}…`, onClick: () => askRunOnTargets(s) }]
          : []),
        { label: "Edit…", onClick: () => setEditSnippet(s) },
        { label: "Duplicate", onClick: () => duplicateSnippet(s.id) },
        { separator: true, label: "" },
        {
          label: "Delete",
          danger: true,
          onClick: () =>
            setConfirming({
              title: "Delete snippet",
              message: `Delete snippet "${s.name}"?`,
              onConfirm: () => removeSnippet(s.id),
            }),
        },
      ],
    });
  };

  const workspaceDot = (w: Workspace) =>
    workspaceStatus(byWorkspace[w.id], statuses, {
      agents,
      heuristics,
      finished,
      activity,
    });

  const toggleCollapsed = () => setUi({ sidebarCollapsed: !collapsed });

  // A dot on the switch for the side that is not in front, when something
  // there wants looking at: an agent waiting or finished, or an error. Without
  // it, Claude asking a question in a space goes unseen from hosts mode.
  const noticeOf = (ids: string[]) => {
    const status = aggregateStatus(
      ids.map((id) =>
        workspaceStatus(byWorkspace[id], statuses, { agents, heuristics, finished, activity })
      )
    );
    return NOTICE.includes(status) ? status : null;
  };
  const spacesNotice = noticeOf(openIds.filter((id) => id !== hostsAreaWs?.id));
  const hostsNotice =
    hostsAreaWs && openIds.includes(hostsAreaWs.id) ? noticeOf([hostsAreaWs.id]) : null;

  const agentQuery = wsSearch.toLowerCase();
  // Pinned spaces lead, then the rest alphabetically (filteredWorkspaces is
  // sorted by name already). The rail shows the same order.
  const spaceOrder = pinnedFirst(filteredWorkspaces, pinnedSpaces, (w) => w.id);
  const orderedSpaces = [...spaceOrder.pinned, ...spaceOrder.rest];

  const allFolders = groupByFolder(connections)
    .map(([folder]) => folder)
    .filter(Boolean);

  const hostsMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({
      x: r.left,
      y: r.bottom + 4,
      items: [
        { label: "Import from ~/.ssh/config…", onClick: () => setImportingConfig(true) },
        ...(allFolders.length
          ? [
              { label: "Collapse all folders", onClick: () => setUi({ collapsedFolders: allFolders }) },
              { label: "Expand all folders", onClick: () => setUi({ collapsedFolders: [] }) },
            ]
          : []),
        { separator: true, label: "" },
        { label: "Default SSH key and shell…", onClick: () => onOpenSettings("terminal") },
        { label: "Backup and restore…", onClick: () => onOpenSettings("advanced") },
      ],
    });
  };

  const agentMenu = (e: React.MouseEvent, r: AgentRow) => {
    e.preventDefault();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Go to its tab", onClick: () => goToTerminal(r) },
        { label: "Message…", onClick: () => setMessaging([r.terminalId]) },
        {
          label: pinnedAgents.includes(r.terminalId) ? "Unpin" : "Pin to top",
          onClick: () => setUi({ pinnedAgents: togglePin(pinnedAgents, r.terminalId) }),
        },
      ],
    });
  };

  const teamMenu = (e: React.MouseEvent, t: Team) => {
    e.preventDefault();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Open", onClick: () => setOpenTeamId(t.id) },
        { label: "Edit…", onClick: () => setEditTeam(t) },
        { separator: true, label: "" },
        {
          label: "Delete",
          danger: true,
          onClick: () =>
            setConfirming({
              title: "Delete team",
              message: `Delete team "${t.name}"?`,
              detail: "Its agents and their terminals are not touched.",
              onConfirm: () => {
                removeTeam(t.id).catch(() => {});
              },
            }),
        },
      ],
    });
  };

  const shownAgents = agentQuery
    ? agentList.filter(
        (r) =>
          r.title.toLowerCase().includes(agentQuery) || r.place.toLowerCase().includes(agentQuery)
      )
    : agentList;

  const openFolder = () => {
    pickFolderAsSpace().catch(() => {});
  };

  // Spaces mode: the projects, then whatever Claude is doing in them. The
  // agents section exists only where Claude does: a machine that has never
  // heard of it sees spaces and nothing else.
  const spacesContent = (
    <>
      <div className="sidebar-section-title">
        <span className="section-label">
          <WorkspacesIcon />
          Spaces
        </span>
        <span className="section-actions">
          <button title="Open a folder as a space" onClick={openFolder}>
            <FolderIcon />
          </button>
          <button title="New space" onClick={() => setCreatingWorkspace(true)}>＋</button>
        </span>
      </div>
      {orderedSpaces.map((w) => {
        const count = byWorkspace[w.id]?.length ?? 0;
        return (
          <div
            key={w.id}
            className={`sidebar-item space-item${w.id === activeId ? " active" : ""}`}
            onClick={() => openWorkspace(w.id)}
            onContextMenu={(e) => workspaceMenu(e, w)}
            title={[
              w.name,
              w.folder,
              branches[w.id] ? `On ${branches[w.id]}` : "",
              w.tags.join(", "),
            ]
              .filter(Boolean)
              .join("\n")}
          >
            <span
              className="host-avatar"
              style={{ "--host-color": spaceColor(w, tagColors) } as React.CSSProperties}
            >
              {w.name.trim().charAt(0).toUpperCase() || "?"}
            </span>
            <span className="item-name">{w.name}</span>
            {pinnedSpaces.includes(w.id) && <PinIcon />}
            {branches[w.id] && <span className="space-branch">{branches[w.id]}</span>}
            {/* Only a space with terminals open has a state worth a dot. */}
            {count > 0 && <span className={`status-dot ${workspaceDot(w)}`} />}
          </div>
        );
      })}
      {filteredWorkspaces.length === 0 &&
        (wsSearch ? (
          <div className="sidebar-item sidebar-empty">No matching spaces</div>
        ) : (
          <button className="sidebar-cta" onClick={openFolder}>
            ＋ Open a project folder
          </button>
        ))}

      {(claudeInstalled || agentList.length > 0) && (
        <>
          <div className="sidebar-section-title">
            <span className="section-label">
              <AgentsIcon />
              Agents
            </span>
            {agentList.length > 0 && (
              <button title="Message agents…" onClick={() => setMessaging([])}>
                <MessageIcon />
              </button>
            )}
          </div>
          {shownAgents.length === 0 && (
            <div className="sidebar-item sidebar-empty">
              {agentQuery ? "No matching agents" : "No Claude sessions running"}
            </div>
          )}
          {[{ group: "pinned" as const, label: "Pinned" }, ...AGENT_GROUPS].map(({ group, label }) => {
            const agentOrder = pinnedFirst(shownAgents, pinnedAgents, (r) => r.terminalId);
            const list =
              group === "pinned"
                ? agentOrder.pinned
                : agentOrder.rest.filter((r) => r.group === group);
            if (!list.length) return null;
            return (
              <div key={group}>
                <div className="agent-group">
                  {label}
                  <span>{list.length}</span>
                </div>
                {list.map((r) => (
                  <div
                    key={r.terminalId}
                    className="sidebar-item agent-item"
                    onClick={() => goToTerminal(r)}
                    onContextMenu={(e) => agentMenu(e, r)}
                    title={[r.tooltip, `${r.title}\n${r.place}`].filter(Boolean).join("\n")}
                  >
                    <span className={`status-dot ${r.status}`} />
                    <span className="host-text">
                      <span className="item-name">{r.title}</span>
                      <span className="host-address">
                        {queuedMessages[r.terminalId]?.length
                          ? `${r.place} · ${queuedMessages[r.terminalId].length} message${
                              queuedMessages[r.terminalId].length > 1 ? "s" : ""
                            } waiting`
                          : [r.place, shortAgo(r.since)].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                    <button
                      className="agent-msg"
                      title="Message this agent…"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMessaging([r.terminalId]);
                      }}
                    >
                      <MessageIcon />
                    </button>
                  </div>
                ))}
              </div>
            );
          })}
        </>
      )}

      {/* Teams: agents across spaces working on one task. Shown where Claude
          is, like the agents list. */}
      {(claudeInstalled || teams.length > 0) && (
        <>
          <div className="sidebar-section-title">
            <span className="section-label">
              <TeamsIcon />
              Teams
            </span>
            <button title="New team" onClick={() => setCreatingTeam(true)}>＋</button>
          </div>
          {teams.map((t) => {
            const statuses = t.members.flatMap((m) =>
              agentList.filter((a) => a.terminalId === m.terminalId).map((a) => a.status)
            );
            return (
              <div
                key={t.id}
                className="sidebar-item agent-item"
                onClick={() => setOpenTeamId(t.id)}
                onContextMenu={(e) => teamMenu(e, t)}
                title={t.members.map((m) => m.role || "Agent").join(", ")}
              >
                <span className={`status-dot ${statuses.length ? aggregateStatus(statuses) : "idle"}`} />
                <span className="host-text">
                  <span className="item-name">{t.name}</span>
                  <span className="host-address">
                    {t.members.length} agent{t.members.length === 1 ? "" : "s"}
                    {t.rules.length ? ` · ${t.rules.length} rule${t.rules.length === 1 ? "" : "s"}` : ""}
                  </span>
                </span>
              </div>
            );
          })}
          {teams.length === 0 && (
            <div className="sidebar-item sidebar-empty">
              Group agents that work on one task
            </div>
          )}
        </>
      )}
    </>
  );

  // The switch between the two halves. Each side remembers what it had in
  // front (see `setMode`), and sessions on the other side keep running.
  const modeSwitch = (
    <div className="mode-switch" role="tablist" aria-label="Mode">
      <button
        role="tab"
        aria-selected={mode === "spaces"}
        className={mode === "spaces" ? "active" : ""}
        onClick={() => setMode("spaces")}
        title="Spaces: your projects and their agents"
      >
        <WorkspacesIcon />
        <span className="mode-label">Spaces</span>
        {mode !== "spaces" && spacesNotice && <span className={`status-dot ${spacesNotice}`} />}
      </button>
      <button
        role="tab"
        aria-selected={mode === "hosts"}
        className={mode === "hosts" ? "active" : ""}
        onClick={() => setMode("hosts")}
        title="Hosts: SSH hosts, snippets and presets"
      >
        <ConnectionsIcon />
        <span className="mode-label">Hosts</span>
        {mode !== "hosts" && hostsNotice && <span className={`status-dot ${hostsNotice}`} />}
      </button>
    </div>
  );

  // Menus and dialogs belong to both layouts: the rail keeps the workspace
  // context menu, so it needs the same editors behind it.
  const overlays = (
    <>
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {confirming && (
        <ConfirmDialog request={confirming} onClose={() => setConfirming(null)} />
      )}
      {(creatingWorkspace || editWorkspace) && (
        <WorkspaceDialog
          workspace={editWorkspace}
          onClose={() => {
            setCreatingWorkspace(false);
            setEditWorkspace(null);
          }}
        />
      )}
      {importingConfig && <SshConfigImportDialog onClose={() => setImportingConfig(false)} />}
      {(creatingConnection || editConnection) && (
        <ConnectionDialog
          connection={editConnection}
          onClose={() => {
            setCreatingConnection(false);
            setEditConnection(null);
          }}
        />
      )}
      {(creatingTeam || editTeam) && (
        <TeamDialog
          team={editTeam}
          agents={agentList}
          onSaved={(t) => setOpenTeamId(t.id)}
          onClose={() => {
            setCreatingTeam(false);
            setEditTeam(null);
          }}
        />
      )}
      {openTeamId && !editTeam && teams.some((t) => t.id === openTeamId) && (
        <TeamPanel
          team={teams.find((t) => t.id === openTeamId)!}
          agents={agentList}
          onEdit={() => setEditTeam(teams.find((t) => t.id === openTeamId) ?? null)}
          onClose={() => setOpenTeamId(null)}
        />
      )}
      {messaging && (
        <AgentMessageDialog
          agents={agentList}
          initial={messaging}
          onClose={() => setMessaging(null)}
        />
      )}
      {(creatingSnippet || editSnippet) && (
        <SnippetDialog
          snippet={editSnippet}
          onClose={() => {
            setCreatingSnippet(false);
            setEditSnippet(null);
          }}
        />
      )}
      {(creatingPreset || editPreset) && (
        <PresetDialog
          preset={editPreset}
          onClose={() => {
            setCreatingPreset(false);
            setEditPreset(null);
          }}
        />
      )}
    </>
  );

  if (collapsed) {
    return (
      <div className="sidebar collapsed">
        {/* No field fits at this width, so search becomes the one thing it can
            still be here: the way into the go-to-anything palette. */}
        <button
          className="rail-btn"
          title={`Go to anything (${QUICK_SEARCH_HINT})`}
          onClick={onOpenQuickSearch}
        >
          <SearchIcon />
        </button>
        {modeSwitch}
        <div className="rail-divider" />

        <ScrollArea className="rail-content">
          {mode === "hosts" ? (
            filteredConnections.map((c) => (
              <button
                key={c.id}
                className="rail-btn rail-host"
                title={`${c.name}\n${hostLine(c, connections)}`}
                onClick={() => goToConnection(c)}
                onContextMenu={(e) => connectionMenu(e, c)}
              >
                <span
                  className={`host-avatar${c.tags.length ? "" : " untagged"}`}
                  style={
                    c.tags.length
                      ? ({ "--host-color": tagColor(c.tags[0], tagColors) } as React.CSSProperties)
                      : undefined
                  }
                >
                  {hostInitial(c.name)}
                </span>
                {openHosts[c.id] && <span className={`status-dot ${openHosts[c.id].status}`} />}
              </button>
            ))
          ) : (
          <>
          {orderedSpaces.map((w) => (
            <div
              key={w.id}
              className={`rail-item${w.id === activeId ? " active" : ""}`}
              onClick={() => openWorkspace(w.id)}
              onContextMenu={(e) => workspaceMenu(e, w)}
              title={w.tags.length ? `${w.name}\n${w.tags.join(", ")}` : w.name}
              // The pill takes the colour of its first tag, which is the only
              // colour a workspace has now; untagged ones fall back to the accent.
              style={
                w.tags.length
                  ? ({ "--rail-color": tagColor(w.tags[0], tagColors) } as React.CSSProperties)
                  : undefined
              }
            >
              {byWorkspace[w.id]?.length ? (
                <span className="rail-count">{byWorkspace[w.id].length}</span>
              ) : null}
              <span className="rail-name">{w.name}</span>
              <span className={`status-dot ${workspaceDot(w)}`} />
            </div>
          ))}
          <button
            className="rail-btn rail-add"
            title="Open a folder as a space"
            onClick={openFolder}
          >
            ＋
          </button>
          </>
          )}
        </ScrollArea>

        <button className="rail-btn" title="Settings" onClick={() => onOpenSettings()}>
          <GearIcon />
        </button>
        <button
          className="rail-btn rail-toggle"
          title="Expand sidebar"
          onClick={toggleCollapsed}
        >
          <ChevronIcon dir="right" />
        </button>

        {overlays}
      </div>
    );
  }

  return (
    <div className="sidebar">
      {modeSwitch}
      <div className="sidebar-search">
        <SearchIcon />
        <input
          {...noAutoAssist}
          placeholder={mode === "spaces" ? "Search spaces…" : "Search hosts…"}
          value={wsSearch}
          onChange={(e) => setWsSearch(e.target.value)}
        />
        {/* The field filters the lists below; the badge is the way into the
            go-to-anything palette, which the same combo also opens. */}
        <button
          className="sidebar-search-hint"
          title="Go to anything"
          onClick={onOpenQuickSearch}
        >
          {QUICK_SEARCH_HINT}
        </button>
      </div>

      <ScrollArea className="sidebar-content">
        {mode === "spaces" ? (
          spacesContent
        ) : (
        <>
        {/* Hosts mode: the ssh side. Hosts first, since reaching a server is
            what this side is for; snippets and presets are ways of working
            with them afterwards. */}
        <div className="sidebar-section-title">
          <span className="section-label">
            <ConnectionsIcon />
            Hosts
          </span>
          <span className="section-actions">
            {/* One menu for everything about hosts that is not a host, so the
                heading keeps two buttons however many of these there get to be. */}
            <button title="More for hosts" onClick={hostsMenu}>
              <MoreIcon />
            </button>
            <button title="New host" onClick={() => setCreatingConnection(true)}>＋</button>
          </span>
        </div>
        {connectionFolders.map(([folder, list]) => (
          <div key={folder || "_root"}>
            {folder && (
              <div
                className="sidebar-folder"
                onClick={() => toggleFolder(folder)}
                title={isCollapsed(folder) ? "Expand" : "Collapse"}
              >
                <span className="folder-caret">
                  {isCollapsed(folder) ? "▸" : "▾"}
                </span>
                {folder}
                <span className="folder-count">{list.length}</span>
              </div>
            )}
            {!isCollapsed(folder) && list.map((c) => {
              const open = openHosts[c.id];
              return (
                <div
                  key={c.id}
                  className="sidebar-item host-item"
                  draggable
                  onDragStart={(e) => {
                    setDraggedConnection(c);
                    // "move" (not "copy") so no platform + badge rides along;
                    // it also matches the dropEffect FlexLayout sets on hover.
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData(CONNECTION_DRAG_TYPE, c.id);
                    e.dataTransfer.setData("text/plain", c.name);
                    e.dataTransfer.setDragImage(makeDragImage(c.name), 16, 18);
                  }}
                  onDragEnd={() => {
                    setDraggedConnection(null);
                    dragImageRef.current?.remove();
                    dragImageRef.current = null;
                  }}
                  // One click connects. The second click of a double-click is
                  // dropped: opening used to take a double-click, and the first
                  // click's terminal is not saved yet when the second lands, so
                  // the habit would otherwise open the host twice.
                  onClick={(e) => {
                    if (e.detail <= 1) goToConnection(c);
                  }}
                  onContextMenu={(e) => connectionMenu(e, c)}
                  title={[
                    c.name,
                    hostLine(c, connections),
                    c.forwards.length ? `Forwards: ${c.forwards.map(forwardLabel).join(", ")}` : "",
                    c.tags.length ? c.tags.join(", ") : "",
                    open
                      ? `${HOST_STATE[open.status] ?? "Open"} in ${open.count} tab${open.count > 1 ? "s" : ""}`
                      : "",
                  ]
                    .filter(Boolean)
                    .join("\n")}
                  style={folder ? { paddingLeft: 24 } : undefined}
                >
                  {/* Tags no longer get a line of chips here: the first one
                      colours the avatar, all of them are in the tooltip and
                      the search, and the row stays one host tall. */}
                  <span
                    className={`host-avatar${c.tags.length ? "" : " untagged"}`}
                    style={
                      c.tags.length
                        ? ({ "--host-color": tagColor(c.tags[0], tagColors) } as React.CSSProperties)
                        : undefined
                    }
                  >
                    {hostInitial(c.name)}
                  </span>
                  <span className="host-text">
                    <span className="item-name">{c.name}</span>
                    <span className="host-address">{hostLine(c, connections)}</span>
                  </span>
                  {open && <span className={`status-dot ${open.status}`} />}
                </div>
              );
            })}
          </div>
        ))}
        {filteredConnections.length === 0 &&
          (wsSearch ? (
            <div className="sidebar-item sidebar-empty">No matching hosts</div>
          ) : (
            <button className="sidebar-cta" onClick={() => setCreatingConnection(true)}>
              ＋ Add your first host
            </button>
          ))}

        <div className="sidebar-section-title">
          <span className="section-label">
            <SnippetsIcon />
            Snippets
          </span>
          <button title="New snippet" onClick={() => setCreatingSnippet(true)}>＋</button>
        </div>
        {filteredSnippets.map((s) => (
          <div
            key={s.id}
            className="sidebar-item host-item snippet-item"
            // Pastes, never runs: a click in a list is too easy to make by
            // accident for the command to execute on it. Running is in the
            // context menu, one deliberate step further.
            onClick={(e) => {
              if (e.detail <= 1) runSnippet(s, false);
            }}
            onContextMenu={(e) => snippetMenu(e, s)}
            title={[s.name, s.command, s.description, "Click to paste into the terminal you were in; right-click to run it."]
              .filter(Boolean)
              .join("\n\n")}
          >
            <span className="host-avatar untagged snippet-glyph">{"›_"}</span>
            <span className="host-text">
              <span className="item-name">{s.name}</span>
              <span className="host-address snippet-line">{s.command.split("\n")[0]}</span>
            </span>
            {targetHosts(s, connections).length > 0 && (
              <button
                className="snippet-run"
                title={`Run on ${hostsLabel(targetHosts(s, connections))}…`}
                onClick={(e) => {
                  e.stopPropagation();
                  askRunOnTargets(s);
                }}
              >
                ▶
              </button>
            )}
          </div>
        ))}
        {filteredSnippets.length === 0 && wsSearch && (
          <div className="sidebar-item sidebar-empty">No matching snippets</div>
        )}
        {snippetNotice && (
          <div className="sidebar-item sidebar-empty" role="status">{snippetNotice}</div>
        )}

        <div className="sidebar-section-title">
          <span className="section-label">
            <PresetsIcon />
            Presets
          </span>
          <button title="New preset" onClick={() => setCreatingPreset(true)}>＋</button>
        </div>
        {filteredPresets.map((p) => (
          <div
            key={p.id}
            className={`sidebar-item${p.tags.length ? " has-tags" : ""}`}
            draggable
            onDragStart={(e) => {
              setDraggedPreset(p);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData(PRESET_DRAG_TYPE, p.id);
              e.dataTransfer.setData("text/plain", p.name);
              e.dataTransfer.setDragImage(makeDragImage(p.name), 16, 18);
            }}
            onDragEnd={() => {
              setDraggedPreset(null);
              dragImageRef.current?.remove();
              dragImageRef.current = null;
            }}
            onDoubleClick={() => openPresetTerminal(p)}
            onContextMenu={(e) => presetMenu(e, p)}
            title={p.name}
          >
            <span className="item-main">
              <span className="dot" />
              <span className="item-name">{p.name}</span>
            </span>
            {p.tags.length > 0 && (
              <span className="item-tags">
                {p.tags.map((t) => (
                  <TagChip key={t} tag={t} />
                ))}
              </span>
            )}
          </div>
        ))}
        {filteredPresets.length === 0 && wsSearch && (
          <div className="sidebar-item sidebar-empty">No matching presets</div>
        )}
        </>
        )}
      </ScrollArea>

      {/* Settings where production apps keep them, bottom left: the gear in
          the title bar read as decoration and was easy to miss. */}
      <div className="sidebar-footer">
        <button className="sidebar-settings" onClick={() => onOpenSettings()}>
          <GearIcon />
          Settings
        </button>
        <button
          className="rail-btn rail-toggle"
          title="Collapse sidebar"
          onClick={toggleCollapsed}
        >
          <ChevronIcon dir="left" />
        </button>
      </div>

      {overlays}
    </div>
  );
}
