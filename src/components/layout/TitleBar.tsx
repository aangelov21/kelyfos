import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

import logoUrl from "../../assets/kelyfos-logo.png";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspacesStore } from "../../stores/workspaces";
import { useHostFilesStore } from "../../stores/hostFiles";
import { useTerminalsStore } from "../../stores/terminals";
import { getWorkspace } from "../../lib/workspaceHandles";

const platform = navigator.platform.toLowerCase();
/** Only macOS overlays its window controls on the bar and needs room for them. */
const isMac = platform.includes("mac");
/** Windows runs with decorations off, so the buttons are ours to draw. */
const isWindows = platform.includes("win");

/**
 * The window's own title bar, on both platforms, because neither shows a native
 * one: macOS is configured with titleBarStyle "Overlay" and a hidden title,
 * Windows has its decorations removed in lib.rs.
 *
 * What differs is who draws the buttons. macOS still draws the traffic lights
 * itself and only needs the space they sit in reserved — see the padding on
 * .titlebar.mac. Windows draws nothing, so the three below stand in for the
 * caption buttons and have to behave like them.
 *
 * data-tauri-drag-region makes the strip draggable, and double-clicking it
 * zooms the window, as a native title bar would. Tauri only treats the element
 * the pointer actually landed on as a handle, which is why the logo opts in
 * explicitly and the buttons, by saying nothing, stay clickable.
 */
/** Changes and Files, beside the window controls, for a space with a folder. */
function PanelButtons() {
  const activeId = useWorkspacesStore((s) => s.activeId);
  const space = useWorkspacesStore((s) =>
    s.workspaces.find((w) => w.id === activeId && w.kind !== "hosts" && w.folder)
  );
  const panel = useSettingsStore((s) => s.ui.spacePanel ?? null);
  const setUi = useSettingsStore((s) => s.setUi);
  const mode = useWorkspacesStore((s) => s.mode);
  const filesOpen = useHostFilesStore((s) => s.open);
  if (mode === "hosts") {
    // The host of the tab in front, when there is one; otherwise the panel
    // opens on its host picker.
    const toggleFiles = () => {
      if (filesOpen) return useHostFilesStore.getState().close();
      const tab = getWorkspace(activeId)?.activeTerminal() ?? null;
      const def = activeId ? useTerminalsStore.getState().byWorkspace[activeId]?.find((t) => t.id === tab) : undefined;
      const current = useHostFilesStore.getState().connectionId;
      useHostFilesStore.getState().show(def?.connectionId ?? current);
    };
    return (
      <div className="titlebar-panels">
        <button className={filesOpen ? "active" : ""} onClick={toggleFiles} title="Browse a host's files">
          Files
        </button>
      </div>
    );
  }
  if (!space) return null;
  const toggle = (k: "changes" | "files") => setUi({ spacePanel: panel === k ? null : k });
  return (
    <div className="titlebar-panels">
      <button className={panel === "changes" ? "active" : ""} onClick={() => toggle("changes")} title="What changed in this space's folder">
        Changes
      </button>
      <button className={panel === "files" ? "active" : ""} onClick={() => toggle("files")} title="This space's files">
        Files
      </button>
    </div>
  );
}

export function TitleBar() {
  return (
    <div
      className={`titlebar${isMac ? " mac" : ""}${isWindows ? " win" : ""}`}
      data-tauri-drag-region
    >
      <img className="titlebar-logo" src={logoUrl} alt="Kelyfos" data-tauri-drag-region />
      <PanelButtons />
      {isWindows && <WindowControls />}
    </div>
  );
}

/**
 * The Tauri window, or null when the UI is being served on its own — a plain
 * `npm run dev` opened in a browser has no IPC, and `getCurrentWindow` throws
 * rather than returning nothing. Resolved per call rather than once at render:
 * a throw during render takes the whole title bar down with it, and no button
 * here is worth that.
 */
function appWindow() {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

/**
 * Minimise, maximise/restore and close, in the order and at the metrics Windows
 * uses, because muscle memory for the top-right corner is the whole point of
 * matching it. The middle button swaps its icon with the window's state — a
 * restore glyph on a maximised window is the only cue that the button will
 * shrink it rather than grow it.
 */
function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = appWindow();
    if (!win) return;
    const sync = () => {
      win.isMaximized().then(setMaximized).catch(() => {});
    };
    sync();
    // onResized covers every route into and out of maximised — the button, a
    // double-click on the strip, the keyboard, and aero snap, which no click
    // handler here would ever hear about.
    const pending = win.onResized(sync);
    return () => {
      pending.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  return (
    <div className="window-controls">
      <button
        className="window-control"
        title="Minimise"
        aria-label="Minimise"
        onClick={() => appWindow()?.minimize().catch(() => {})}
      >
        <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden>
          <path d="M0 5h10" stroke="currentColor" strokeWidth="1" shapeRendering="crispEdges" />
        </svg>
      </button>
      <button
        className="window-control"
        title={maximized ? "Restore" : "Maximise"}
        aria-label={maximized ? "Restore" : "Maximise"}
        onClick={() => appWindow()?.toggleMaximize().catch(() => {})}
      >
        <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1" shapeRendering="crispEdges" aria-hidden>
          {maximized ? (
            <>
              <rect x="0.5" y="2.5" width="7" height="7" />
              <path d="M2.5 2.5v-2h7v7h-2" />
            </>
          ) : (
            <rect x="0.5" y="0.5" width="9" height="9" />
          )}
        </svg>
      </button>
      <button
        className="window-control close"
        title="Close"
        aria-label="Close"
        onClick={() => appWindow()?.close().catch(() => {})}
      >
        <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden>
          <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1.1" />
        </svg>
      </button>
    </div>
  );
}
