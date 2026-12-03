import { useEffect, useMemo, useRef, useState } from "react";
import {
  Action,
  Actions,
  DockLocation,
  Layout,
  Model,
  TabNode,
  TabSetNode,
} from "flexlayout-react";
import type {
  DragRectRenderCallback,
  NodeMouseEvent,
  ShowOverflowMenuCallback,
} from "flexlayout-react";
import {
  getDraggedConnection,
  isConnectionDrag,
} from "../../lib/dragConnection";
import { getDraggedPreset, isPresetDrag } from "../../lib/dragPreset";
import { ipc } from "../../lib/ipc";
import { openConnectionTerminal, openHostFiles } from "../../lib/openConnection";
import { useFileTabsStore } from "../../stores/fileTabs";
import { FilesView } from "../files/FilesView";
import { terminalFromPreset } from "../../lib/openPreset";
import { registerWorkspace } from "../../lib/workspaceHandles";
import { spaceName } from "../../lib/spaces";
import type { Connection, TerminalDef, Workspace } from "../../lib/types";
import { useConnectionsStore } from "../../stores/connections";
import { useSettingsStore } from "../../stores/settings";
import { tagColor } from "../../lib/tags";
import { agentTooltip, effectiveStatus, hasClaude } from "../../lib/agentStatus";
import { useAgentsStore } from "../../stores/agents";
import { useTerminalsStore } from "../../stores/terminals";
import { useBroadcastStore } from "../../stores/broadcast";
import { ClaudeMark } from "../common/ClaudeMark";
import { ClaudeSessionsDialog } from "../dialogs/ClaudeSessionsDialog";
import { useWorkspacesStore } from "../../stores/workspaces";
import { TerminalPane } from "./TerminalPane";
import { TabTitle } from "./TabTitle";
import { TerminalCountIcon } from "./TerminalCountIcon";
import { ContextMenu, MenuItem } from "../common/ContextMenu";
import { QUICK_SEARCH_HINT } from "../common/QuickSearch";
import { TerminalDialog } from "../dialogs/TerminalDialog";

/** Keeps a pane from being dragged shut against the edge of the workspace. */
const MIN_PANE_SIZE = 20;

/** Hosts listed under the tabstrip's ＋ before it points at the palette. */
const NEW_TAB_MENU_HOSTS = 12;

const GLOBAL_ATTRS = {
  tabEnableRename: false,
  tabSetEnableMaximize: false,
  tabSetMinWidth: MIN_PANE_SIZE,
  tabSetMinHeight: MIN_PANE_SIZE,
};

const DEFAULT_LAYOUT = {
  global: GLOBAL_ATTRS,
  borders: [],
  layout: {
    type: "row",
    children: [{ type: "tabset", weight: 100, children: [] }],
  },
};

interface Props {
  workspace: Workspace;
  visible: boolean;
}

export function WorkspaceView({ workspace, visible }: Props) {
  const terminals = useTerminalsStore((s) => s.byWorkspace[workspace.id]);
  const broadcastMembers = useBroadcastStore((s) => s.members);
  const statuses = useTerminalsStore((s) => s.statuses);
  const loadTerminals = useTerminalsStore((s) => s.load);
  const removeTerminal = useTerminalsStore((s) => s.remove);
  const saveTerminal = useTerminalsStore((s) => s.save);
  const reconnect = useTerminalsStore((s) => s.reconnect);
  const connections = useConnectionsStore((s) => s.connections);
  const tagColors = useSettingsStore((s) => s.tagColors);
  const saveLayout = useWorkspacesStore((s) => s.saveLayout);
  const allFileTabs = useFileTabsStore((s) => s.tabs);
  const fileTabs = useMemo(
    () => allFileTabs.filter((t) => t.workspaceId === workspace.id),
    [allFileTabs, workspace.id]
  );
  const closeFileTab = useFileTabsStore((s) => s.close);

  const setCwd = useTerminalsStore((s) => s.setCwd);
  const clearError = useTerminalsStore((s) => s.clearError);
  const activity = useTerminalsStore((s) => s.activity);
  const clearActivity = useTerminalsStore((s) => s.clearActivity);
  const agents = useAgentsStore((s) => s.byTerminal);
  const heuristics = useAgentsStore((s) => s.byTerminalHeuristic);
  const finished = useAgentsStore((s) => s.finished);
  const claudeInstalled = useAgentsStore((s) => s.installed);
  const clearAttention = useAgentsStore((s) => s.clearAttention);
  const clearFinished = useAgentsStore((s) => s.clearFinished);
  const [resuming, setResuming] = useState<TerminalDef | null>(null);

  const [editing, setEditing] = useState<TerminalDef | null>(null);
  const [dropTarget, setDropTarget] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(
    null
  );
  /** Tabset the next terminal should open in, set by that tabset's + button. */
  const pendingTabsetRef = useRef<string | null>(null);

  const model = useMemo(() => {
    const json =
      workspace.layout && typeof workspace.layout === "object" && (workspace.layout as any).layout
        ? (workspace.layout as any)
        : DEFAULT_LAYOUT;
    let m: Model;
    try {
      m = Model.fromJson(json);
    } catch {
      m = Model.fromJson(DEFAULT_LAYOUT);
    }
    // Also applies to layouts saved before these globals changed.
    m.doAction(Actions.updateModelAttributes(GLOBAL_ATTRS));
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  useEffect(() => {
    loadTerminals(workspace.id);
  }, [workspace.id, loadTerminals]);

  const tabName = (t: TerminalDef) =>
    t.title || connections.find((c) => c.id === t.connectionId)?.name || "Terminal";
  const filesTabName = (connectionId: string) =>
    `${connections.find((c) => c.id === connectionId)?.name ?? "Host"} · files`;

  /**
   * New terminals open as a full tab in the active tabset — splitting is left
   * to the user via drag & drop.
   * Note: ids declared in the layout JSON end up detached after
   * Model.fromJson normalization, so always target a live tabset node.
   */
  const addTab = (json: { type: "tab"; id: string; name: string; component: string }, select: boolean) => {
    // A + button names its own tabset, which is not necessarily the focused
    // one; anything else lands in the active tabset as before.
    const requested = pendingTabsetRef.current
      ? model.getNodeById(pendingTabsetRef.current)
      : undefined;
    pendingTabsetRef.current = null;
    const target =
      (requested instanceof TabSetNode ? requested : undefined) ??
      model.getActiveTabset() ??
      model.getFirstTabSet();
    if (!target) return;
    model.doAction(Actions.addNode(json, target.getId(), DockLocation.CENTER, -1, select));
  };

  // Keep layout in sync with terminal defs and Files tabs (prune what
  // neither owns, add what is missing). A Files tab left in a saved layout
  // from the last run is pruned here: those last a session (stores/fileTabs).
  useEffect(() => {
    if (!terminals) return;
    const ids = new Set([...terminals.map((t) => t.id), ...fileTabs.map((t) => t.id)]);
    const stale: string[] = [];
    model.visitNodes((node) => {
      if (node.getType() === "tab" && !ids.has(node.getId())) stale.push(node.getId());
    });
    stale.forEach((id) => model.doAction(Actions.deleteTab(id)));
    for (const t of terminals) {
      if (!model.getNodeById(t.id))
        addTab({ type: "tab", id: t.id, name: tabName(t), component: "terminal" }, true);
    }
    for (const f of fileTabs) {
      if (!model.getNodeById(f.id))
        addTab({ type: "tab", id: f.id, name: filesTabName(f.connectionId), component: "files" }, true);
    }
    if (stale.length > 0) {
      saveLayout(workspace.id, model.toJson());
      remeasureTabStrips();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminals, fileTabs, model]);

  // Resolve ${VARS} in titles and apply them to the layout tabs.
  useEffect(() => {
    if (!terminals) return;
    for (const t of terminals) {
      const raw = tabName(t);
      const apply = (name: string) => {
        const node = model.getNodeById(t.id) as TabNode | undefined;
        if (node && node.getName() !== name) {
          model.doAction(Actions.renameTab(t.id, name));
        }
      };
      if (raw.includes("${")) {
        ipc.variablesResolve(workspace.id, t.id).then((vars) => {
          apply(raw.replace(/\$\{([^}]+)\}/g, (m, k) => vars[k] ?? m));
        });
      } else {
        apply(raw);
      }
    }
    for (const f of fileTabs) {
      const node = model.getNodeById(f.id) as TabNode | undefined;
      const name = filesTabName(f.connectionId);
      if (node && node.getName() !== name) model.doAction(Actions.renameTab(f.id, name));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminals, fileTabs, connections, model]);

  if (import.meta.env.DEV) (window as any).__model = model;

  const factory = (node: TabNode) => {
    if (node.getComponent() === "files") {
      const f = fileTabs.find((t) => t.id === node.getId());
      const c = f && connections.find((x) => x.id === f.connectionId);
      if (!c) return <div className="empty-state">This host is no longer saved.</div>;
      return <FilesView connection={c} />;
    }
    const terminal = terminals?.find((t) => t.id === node.getId());
    if (!terminal) return <div className="empty-state">Terminal not found</div>;
    return <TerminalPane terminal={terminal} />;
  };

  /**
   * A connection dropped on the layout becomes a terminal in this workspace.
   * The tab id is generated here so the node FlexLayout inserts at the drop
   * location already matches the terminal def that is saved right after
   * (terminals_save honours a supplied id).
   */
  const createTerminalForConnection = (c: Connection, id: string) =>
    saveTerminal({
      id,
      workspaceId: workspace.id,
      connectionId: c.id,
      title: c.name,
      startupTasks: [],
      sortOrder: 0,
      shell: "",
    });

  /**
   * The + button opens a plain local terminal straight away — no dialog. It
   * starts in the directory `fromTerminalId` is currently in; when that can't
   * be read (or there is no terminal to inherit from) the shell opens in ~.
   */
  const openLocalTerminal = async (fromTerminalId?: string, tabsetId?: string) => {
    pendingTabsetRef.current = tabsetId ?? null;
    const id = crypto.randomUUID();
    if (fromTerminalId) {
      // Where the shell says it is first: PowerShell's cd never reaches the
      // process, so asking the process would open the new tab where the old
      // one started.
      const cwd =
        useTerminalsStore.getState().liveCwds[fromTerminalId] ??
        (await ipc.ptyCwd(fromTerminalId).catch(() => null));
      if (cwd) setCwd(id, cwd);
    }
    await saveTerminal({
      id,
      workspaceId: workspace.id,
      connectionId: null,
      title: "Terminal",
      startupTasks: [],
      sortOrder: 0,
      shell: "",
    });
  };

  /**
   * Spaces are local and the hosts area is ssh: a space's tabs are its
   * project's shells, and every session on a server lives in hosts mode. So
   * the ＋ in a space opens a local terminal straight away, and in the hosts
   * area it offers only the hosts. An ssh tab already in a space (from before
   * the two were split) keeps working; nothing here adds another.
   */
  const isHostsArea = workspace.kind === "hosts";

  /**
   * What the hosts area's ＋ offers: the hosts, so a new session on a server
   * is one click from where the tab will appear rather than a trip to the
   * sidebar. The list is capped so the menu stays on screen; the palette has
   * the rest.
   */
  const newTabMenu = (tabsetId: string): MenuItem[] => {
    const hosts = [...useConnectionsStore.getState().connections].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const items: MenuItem[] = [];
    if (!hosts.length) {
      items.push({ label: "No hosts yet: add one in the sidebar", muted: true });
    }
    for (const c of hosts.slice(0, NEW_TAB_MENU_HOSTS)) {
      items.push({
        label: c.name,
        // Always a new session: the ＋ is a request for another tab, unlike a
        // click on the host itself, which goes to the one already open.
        onClick: () => {
          pendingTabsetRef.current = tabsetId;
          createTerminalForConnection(c, crypto.randomUUID());
        },
      });
    }
    if (hosts.length > NEW_TAB_MENU_HOSTS) {
      items.push({ label: `All hosts: ${QUICK_SEARCH_HINT}`, muted: true });
    }
    return items;
  };

  /**
   * Both sidebar drags produce a terminal; only the source of its settings
   * differs. A preset is copied in full (connection, shell, startup tasks and
   * variables), a connection contributes just itself.
   */
  const draggedItem = (dataTransfer: DataTransfer | null) => {
    // Hosts and presets are dragged from hosts mode, and land in the hosts
    // area only; a space takes local terminals (see `isHostsArea`).
    if (!isHostsArea) return undefined;
    if (isConnectionDrag(dataTransfer)) {
      const c = getDraggedConnection();
      if (c) return { name: c.name, create: (id: string) => createTerminalForConnection(c, id) };
    }
    if (isPresetDrag(dataTransfer)) {
      const p = getDraggedPreset();
      if (p) return { name: p.name, create: (id: string) => terminalFromPreset(p, workspace.id, id) };
    }
    return undefined;
  };

  const onExternalDrag = (event: React.DragEvent<HTMLElement>) => {
    const item = draggedItem(event.dataTransfer);
    if (!item) return undefined;
    const id = crypto.randomUUID();
    return {
      json: { type: "tab", id, name: item.name, component: "terminal" },
      onDrop: (node?: unknown) => {
        // node is undefined when the drag was cancelled, so nothing was added.
        if (!node) return;
        item.create(id).catch(() => {
          model.doAction(Actions.deleteTab(id));
        });
      },
    };
  };

  // The layout is not mounted while the workspace is empty, so the empty state
  // takes the drop itself; the sync effect then places the tab.
  const onEmptyDrop = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDropTarget(false);
    draggedItem(event.dataTransfer)?.create(crypto.randomUUID());
  };

  /** Right-clicking a tab exposes the per-terminal actions. */
  const tabContextMenu: NodeMouseEvent = (node, event) => {
    if (node.getType() !== "tab") return;
    const files = fileTabs.find((x) => x.id === node.getId());
    if (files) {
      const c = connections.find((x) => x.id === files.connectionId);
      event.preventDefault();
      setMenu({
        x: event.clientX,
        y: event.clientY,
        items: [
          ...(c ? [{ label: `Open a terminal on ${c.name}`, onClick: () => openConnectionTerminal(c) }] : []),
          { separator: true, label: "" },
          { label: "Close files", danger: true, onClick: () => closeFileTab(files.id) },
        ],
      });
      return;
    }
    const t = terminals?.find((x) => x.id === node.getId());
    if (!t) return;
    // "Close others" acts on the pane the tab lives in, not the whole
    // workspace, so terminals split off into other panes are left alone.
    const siblingIds = new Set(
      (node.getParent()?.getChildren() ?? [])
        .filter((c) => c.getType() === "tab" && c.getId() !== t.id)
        .map((c) => c.getId())
    );
    const siblings = (terminals ?? []).filter((x) => siblingIds.has(x.id));
    const sshHost = t.connectionId ? connections.find((c) => c.id === t.connectionId) : undefined;
    event.preventDefault();
    setMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        { label: "Reconnect", onClick: () => reconnect(t.id) },
        { label: "Terminal settings…", onClick: () => setEditing(t) },
        ...(sshHost ? [{ label: "Browse files (SFTP)", onClick: () => openHostFiles(sshHost) }] : []),
        { separator: true, label: "" },
        {
          label: broadcastMembers.includes(t.id) ? "Remove from broadcast" : "Add to broadcast",
          onClick: () => useBroadcastStore.getState().toggle(t.id),
        },
        ...((terminals ?? []).length > 1
          ? [
              {
                label: `Broadcast to all ${(terminals ?? []).length} tabs here`,
                onClick: () => useBroadcastStore.getState().set((terminals ?? []).map((x) => x.id)),
              },
            ]
          : []),
        ...(broadcastMembers.length
          ? [{ label: "Stop broadcasting", onClick: () => useBroadcastStore.getState().stop() }]
          : []),
        // Hidden entirely without Claude Code: an action that can only ever say
        // "nothing here" is worse than no action at all.
        ...(claudeInstalled
          ? [{ label: "Resume Claude session…", onClick: () => setResuming(t) }]
          : []),
        { separator: true, label: "" },
        // Closing goes through the store, not Actions.deleteTab: a direct
        // model action bypasses the Layout's onAction, so the terminal def
        // would survive and the sync effect would put the tab straight back.
        ...(siblings.length > 0
          ? [
              {
                label: `Close others (${siblings.length})`,
                danger: true,
                onClick: () => siblings.forEach((x) => removeTerminal(x)),
              },
            ]
          : []),
        {
          label: "Close terminal",
          danger: true,
          onClick: () => removeTerminal(t),
        },
      ],
    });
  };

  /**
   * The overflow button lists every terminal of the tabset, not just the ones
   * that don't fit, so it doubles as a switcher. The heading row has no action
   * and only dismisses the menu, which makes closing it a matter of clicking
   * the same spot twice.
   */
  const overflowMenu: ShowOverflowMenuCallback = (node, event) => {
    const tabs = node.getChildren().filter((c) => c.getType() === "tab") as TabNode[];
    const selectedId = node.getSelectedNode()?.getId();
    event.preventDefault();
    setMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        { label: "All terminals", muted: true },
        { separator: true, label: "" },
        ...tabs.map((t) => ({
          label: t.getName(),
          selected: t.getId() === selectedId,
          onClick: () => model.doAction(Actions.selectTab(t.getId())),
        })),
      ],
    });
  };

  /**
   * Dragging a tab to another pane shows the same faded, dashed ghost as
   * dragging a connection out of the sidebar; the styling lives on
   * .flexlayout__drag_rect, so only the contents are supplied here.
   */
  const renderDragRect: DragRectRenderCallback = (content, node) => {
    if (!node || node.getType() !== "tab") return content;
    return (
      <>
        <span className="dot" />
        {(node as TabNode).getName()}
      </>
    );
  };

  /**
   * FlexLayout (0.10.1) only remeasures a tabstrip on resize, scroll or a
   * change of selected tab, so closing a tab that was none of those leaves the
   * overflow button showing and the sticky + button docked to the far right.
   * A scroll event is the cheapest way to make it measure again.
   */
  const remeasureTabStrips = () => {
    requestAnimationFrame(() => {
      document
        .querySelectorAll(".flexlayout__tabset_tabbar_inner")
        .forEach((el) => el.dispatchEvent(new Event("scroll")));
    });
  };

  /**
   * Publish this workspace's grid to the quick search palette. Re-registered
   * on every render so the handle always closes over the current callbacks.
   */
  useEffect(() =>
    registerWorkspace(workspace.id, {
      focusTerminal: (terminalId) => {
        const node = model.getNodeById(terminalId);
        if (!node) return;
        model.doAction(Actions.selectTab(terminalId));
        const parent = node.getParent();
        if (parent instanceof TabSetNode) {
          model.doAction(Actions.setActiveTabset(parent.getId()));
        }
      },
      openTerminal: () => {
        const selected = model.getActiveTabset()?.getSelectedNode() as
          | TabNode
          | undefined;
        openLocalTerminal(selected?.getId());
      },
      activeTerminal: () => {
        const selected = (model.getActiveTabset() ?? model.getFirstTabSet())
          ?.getSelectedNode() as TabNode | undefined;
        return selected?.getId() ?? null;
      },
      closeActiveTerminal: () => {
        // No active tabset yet (nothing has been clicked since the workspace
        // opened) still leaves a selected tab to close in the first pane.
        const selected = (model.getActiveTabset() ?? model.getFirstTabSet())
          ?.getSelectedNode() as TabNode | undefined;
        const files = fileTabs.find((x) => x.id === selected?.getId());
        if (files) {
          closeFileTab(files.id);
          remeasureTabStrips();
          return true;
        }
        const t = terminals?.find((x) => x.id === selected?.getId());
        if (!t) return false;
        // Same reason as the context menu: the store owns removal, a bare
        // deleteTab would leave the def behind and the tab would come back.
        removeTerminal(t);
        remeasureTabStrips();
        return true;
      },
    })
  );

  const onAction = (action: Action) => {
    if (action.type === Actions.DELETE_TAB) {
      const t = terminals?.find((x) => x.id === action.data.node);
      if (t) removeTerminal(t);
      if (fileTabs.some((x) => x.id === action.data.node)) closeFileTab(action.data.node);
      remeasureTabStrips();
    }
    // Looking at the tab is what the error dot was waiting for. It reports
    // "something failed while you were elsewhere", so clearing it on arrival is
    // the whole point — and it keeps a chatty non-zero exit (a fruitless grep,
    // a failing test loop) from souring the indicator permanently.
    if (action.type === Actions.SELECT_TAB) {
      clearError(action.data.tabNode);
      clearAttention(action.data.tabNode);
      // Bringing the tab forward is the user looking at the result, whether or
      // not they then click into the terminal itself.
      clearFinished(action.data.tabNode);
      clearActivity(action.data.tabNode);
    }
    return action;
  };

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: visible ? "block" : "none",
      }}
    >
      {(!terminals || terminals.length + fileTabs.length === 0) && (
        <div
          className={`empty-state${dropTarget ? " drop-target" : ""}`}
          onDragOver={(e) => {
            if (!isHostsArea) return;
            if (!isConnectionDrag(e.dataTransfer) && !isPresetDrag(e.dataTransfer)) return;
            e.preventDefault();
            // "move" matches the effectAllowed set in the sidebar; "copy"
            // would put a + badge on the cursor.
            e.dataTransfer.dropEffect = "move";
            setDropTarget(true);
          }}
          onDragLeave={() => setDropTarget(false)}
          onDrop={onEmptyDrop}
        >
          <h2>{spaceName(workspace)}</h2>
          {isHostsArea ? (
            <>
              <span>No sessions yet. Pick a host, or drag one here.</span>
              <button
                className="btn primary"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ x: r.left, y: r.bottom + 4, items: newTabMenu("") });
                }}
              >
                + Open a host
              </button>
            </>
          ) : (
            <>
              <span>
                {workspace.folder
                  ? `No terminals yet. A new one starts in ${workspace.folder}.`
                  : "No terminals yet."}
              </span>
              <button className="btn primary" onClick={() => openLocalTerminal()}>
                + New terminal
              </button>
            </>
          )}
        </div>
      )}
      {terminals && terminals.length + fileTabs.length > 0 && (
        <Layout
          model={model}
          factory={factory}
          // Resize the panes (and their terminals) live while dragging a
          // splitter, instead of only moving the splitter line.
          realtimeResize
          onExternalDrag={onExternalDrag}
          onAction={onAction}
          onModelChange={(m) => saveLayout(workspace.id, m.toJson())}
          onContextMenu={tabContextMenu}
          onShowOverflowMenu={overflowMenu}
          onRenderDragRect={renderDragRect}
          icons={{
            more: (node) => (
              <TerminalCountIcon
                count={node.getChildren().filter((c) => c.getType() === "tab").length}
              />
            ),
          }}
          onRenderTab={(node, renderValues) => {
            const id = node.getId();
            const files = fileTabs.find((x) => x.id === id);
            if (files) {
              const tag = connections.find((c) => c.id === files.connectionId)?.tags[0];
              renderValues.leading = (
                <span className="tab-leading">
                  <span className="tab-files-icon" title="Files">
                    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M1.5 3.5h4l1.5 1.5h7.5v8h-13z" fill="currentColor" />
                    </svg>
                  </span>
                  {tag && <span className="tab-tag" style={{ background: tagColor(tag, tagColors) }} title={tag} />}
                </span>
              );
              renderValues.content = <TabTitle name={node.getName()} />;
              return;
            }
            const status = effectiveStatus(id, statuses[id]?.status ?? "idle", {
              agents,
              heuristics,
              finished,
              activity,
            });
            const hint =
              agentTooltip(agents[id], heuristics[id], finished[id]) ??
              statuses[id]?.message ??
              (activity[id] ? "New output since you last looked" : undefined);
            // A host tab carries its host's first tag as a stripe, so a
            // production tab looks different from a staging one at a glance.
            // The tag's own colour, the one its chips use everywhere else.
            const def = terminals?.find((t) => t.id === id);
            const host = def?.connectionId ? connections.find((c) => c.id === def.connectionId) : undefined;
            const tag = host?.tags[0];
            renderValues.leading = (
              <span className="tab-leading">
                <span className={`status-dot ${status}`} title={hint} />
                {tag && <span className="tab-tag" style={{ background: tagColor(tag, tagColors) }} title={tag} />}
              </span>
            );
            renderValues.content = <TabTitle name={node.getName()} />;
            // Trailing, before the close button: the badge names the tab's
            // occupant, which reads after the title rather than ahead of it.
            if (broadcastMembers.includes(id)) {
              renderValues.buttons.push(
                <span key="broadcast" className="broadcast-badge" title="Typing in any broadcast tab also types here">
                  ⇉
                </span>
              );
            }
            if (hasClaude(id, agents, heuristics)) {
              renderValues.buttons.push(
                <ClaudeMark key="claude" title={hint ?? "Claude is open"} />
              );
            }
          }}
          onRenderTabSet={(node, renderValues) => {
            // Reconnect and settings live in the tab's context menu; the
            // tabstrip only keeps the sticky + button.
            const selected =
              node.getType() === "tabset"
                ? ((node as TabSetNode).getSelectedNode() as TabNode | undefined)
                : undefined;
            renderValues.stickyButtons.push(
              <button
                key="add"
                className="tabset-btn"
                title={isHostsArea ? "New session on a host" : "New terminal"}
                onClick={(e) => {
                  if (!isHostsArea) {
                    openLocalTerminal(selected?.getId(), node.getId());
                    return;
                  }
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ x: r.left, y: r.bottom + 4, items: newTabMenu(node.getId()) });
                }}
              >
                ＋
              </button>
            );
          }}
        />
      )}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {resuming && (
        <ClaudeSessionsDialog
          terminalId={resuming.id}
          onClose={() => setResuming(null)}
        />
      )}
      {editing && (
        <TerminalDialog
          workspaceId={workspace.id}
          terminal={editing}
          onClose={() => setEditing(null)}
          onSaved={(t) => {
            const node = model.getNodeById(t.id);
            if (node) model.doAction(Actions.renameTab(t.id, tabName(t)));
          }}
        />
      )}
    </div>
  );
}
