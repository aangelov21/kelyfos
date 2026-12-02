import { useEffect, useMemo, useState } from "react";

import { forwardLabel, groupByFolder, hostInitial, hostLine } from "../../lib/hosts";
import { ipc } from "../../lib/ipc";
import { goToConnection, openLocalTerminal } from "../../lib/openConnection";
import { tagColor } from "../../lib/tags";
import { useConnectionsStore } from "../../stores/connections";
import { useSettingsStore } from "../../stores/settings";
import { QUICK_SEARCH_HINT } from "../common/QuickSearch";
import { ConnectionDialog } from "../dialogs/ConnectionDialog";
import { SshConfigImportDialog } from "../dialogs/SshConfigImportDialog";

interface Props {
  onOpenQuickSearch: () => void;
}

/**
 * What the main area shows while nothing is open: the hosts, one click from a
 * session, and the two other ways in. It replaces a "No workspace open"
 * message, which pointed a first-time user at the one concept they had least
 * reason to know about.
 *
 * Not a tab. A permanent "Hosts" tab would have to live in every workspace's
 * layout and be saved with it, and whenever a workspace is open the sidebar
 * already lists the same hosts, with the same click.
 */
export function HomeView({ onOpenQuickSearch }: Props) {
  const connections = useConnectionsStore((s) => s.connections);
  const tagColors = useSettingsStore((s) => s.tagColors);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);

  const groups = useMemo(() => groupByFolder(connections), [connections]);
  const firstRun = connections.length === 0;

  // On a first run the ssh config is where the user's servers most likely
  // already are, so it is looked at up front: with hosts in it, importing
  // them becomes the first choice. Reading it changes nothing.
  const [configHosts, setConfigHosts] = useState(0);
  useEffect(() => {
    if (!firstRun) return;
    ipc
      .sshConfigHosts()
      .then((scan) => setConfigHosts(scan.found ? scan.hosts.length : 0))
      .catch(() => setConfigHosts(0));
  }, [firstRun]);
  // A lone unnamed group needs no heading; it is simply "the hosts".
  const showGroupTitles = groups.length > 1 || groups[0]?.[0] !== "";

  return (
    <div className="home">
      <div className="home-inner">
        <h2>{firstRun ? "Add your first server" : "Connect to a server"}</h2>

        {/* Not an input of its own: it opens the palette, which already does
            search and quick connect, so the two can never behave differently. */}
        <button className="home-search" onClick={onOpenQuickSearch}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <span>
            {firstRun
              ? "Type user@host to connect right away"
              : "Search hosts, or type user@host to connect"}
          </span>
          <span className="home-kbd">{QUICK_SEARCH_HINT}</span>
        </button>

        {firstRun ? (
          <div className="home-choices">
            {configHosts > 0 && (
              <button className="home-choice primary" onClick={() => setImporting(true)}>
                <strong>Import from ~/.ssh/config</strong>
                <span>
                  {configHosts} host{configHosts === 1 ? "" : "s"} found. You pick which.
                </span>
              </button>
            )}
            <button
              className={`home-choice${configHosts > 0 ? "" : " primary"}`}
              onClick={() => setCreating(true)}
            >
              <strong>＋ New host</strong>
              <span>An address and a username are enough.</span>
            </button>
            <button className="home-choice" onClick={() => openLocalTerminal()}>
              <strong>Local terminal</strong>
              <span>Your default shell, in a new tab.</span>
            </button>
          </div>
        ) : (
          <>
            <div className="home-actions">
              <button className="btn primary" onClick={() => setCreating(true)}>
                ＋ New host
              </button>
              <button className="btn" onClick={() => openLocalTerminal()}>
                Local terminal
              </button>
              <button className="btn" onClick={() => setImporting(true)}>
                Import ~/.ssh/config
              </button>
            </div>

            {groups.map(([folder, list]) => (
              <section key={folder || "_root"} className="home-group">
                {showGroupTitles && (
                  <div className="home-group-title">
                    {folder || "No folder"}
                    <span>{list.length}</span>
                  </div>
                )}
                <div className="home-grid">
                  {list.map((c) => (
                    <button
                      key={c.id}
                      className="home-host"
                      // Same rule as the sidebar row: one click connects, and
                      // a double-click's second click is not a second session.
                      onClick={(e) => {
                        if (e.detail <= 1) goToConnection(c);
                      }}
                      title={[
                        c.name,
                        hostLine(c, connections),
                        c.forwards.length ? `Forwards: ${c.forwards.map(forwardLabel).join(", ")}` : "",
                        c.tags.join(", "),
                      ]
                        .filter(Boolean)
                        .join("\n")}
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
                      <span className="host-text">
                        <span className="item-name">{c.name}</span>
                        <span className="host-address">{hostLine(c, connections)}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </>
        )}
      </div>

      {creating && <ConnectionDialog connection={null} onClose={() => setCreating(false)} />}
      {importing && <SshConfigImportDialog onClose={() => setImporting(false)} />}
    </div>
  );
}
