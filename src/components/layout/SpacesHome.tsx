import { useMemo, useState } from "react";

import { pickFolderAsSpace } from "../../lib/newSpace";
import { openLocalTerminal } from "../../lib/openConnection";
import { isSpace, spaceColor } from "../../lib/spaces";
import { useBranches } from "../../lib/useBranches";
import { useSettingsStore } from "../../stores/settings";
import { useWorkspacesStore } from "../../stores/workspaces";
import { WorkspaceDialog } from "../dialogs/WorkspaceDialog";

/**
 * The main area in spaces mode while no space is open: the way to start one
 * from a project folder, and the spaces there already are. The hosts side has
 * its own (HomeView), shown in hosts mode.
 */
export function SpacesHome() {
  const workspaces = useWorkspacesStore((s) => s.workspaces);
  const openWorkspace = useWorkspacesStore((s) => s.open);
  const tagColors = useSettingsStore((s) => s.tagColors);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  const spaces = useMemo(
    () => workspaces.filter(isSpace).sort((a, b) => a.name.localeCompare(b.name)),
    [workspaces]
  );
  const branches = useBranches(spaces);
  const firstRun = spaces.length === 0;

  const openFolder = () => pickFolderAsSpace().catch((e) => setError(String(e)));

  return (
    <div className="home">
      <div className="home-inner">
        <h2>{firstRun ? "Start with a project" : "Open a space"}</h2>

        {firstRun ? (
          <div className="home-choices">
            <button className="home-choice primary" onClick={openFolder}>
              <strong>Open a folder…</strong>
              <span>A space for the project: its terminals start there, its branch is shown.</span>
            </button>
            <button className="home-choice" onClick={() => setCreating(true)}>
              <strong>＋ Empty space</strong>
              <span>Tabs and layouts without a folder.</span>
            </button>
            <button className="home-choice" onClick={() => openLocalTerminal()}>
              <strong>Local terminal</strong>
              <span>Your default shell, in a new tab.</span>
            </button>
          </div>
        ) : (
          <>
            <div className="home-actions">
              <button className="btn primary" onClick={openFolder}>
                Open a folder…
              </button>
              <button className="btn" onClick={() => setCreating(true)}>
                ＋ Empty space
              </button>
            </div>
            <div className="home-grid">
              {spaces.map((w) => (
                <button
                  key={w.id}
                  className="home-host"
                  onClick={() => openWorkspace(w.id)}
                  title={[w.name, w.folder, branches[w.id]].filter(Boolean).join("\n")}
                >
                  <span
                    className="host-avatar"
                    style={{ "--host-color": spaceColor(w, tagColors) } as React.CSSProperties}
                  >
                    {w.name.trim().charAt(0).toUpperCase() || "?"}
                  </span>
                  <span className="host-text">
                    <span className="item-name">{w.name}</span>
                    <span className="host-address">
                      {[branches[w.id], w.folder].filter(Boolean).join(" · ") || "No folder"}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </>
        )}
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
      </div>

      {creating && <WorkspaceDialog workspace={null} onClose={() => setCreating(false)} />}
    </div>
  );
}
