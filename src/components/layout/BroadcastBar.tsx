import { useBroadcastStore } from "../../stores/broadcast";
import { useTerminalsStore } from "../../stores/terminals";

/**
 * Shown over the terminals while broadcasting: how many receive what is
 * typed, and the one-click way to stop. Members whose terminal has since been
 * closed are not counted.
 */
export function BroadcastBar() {
  const members = useBroadcastStore((s) => s.members);
  const stop = useBroadcastStore((s) => s.stop);
  const byWorkspace = useTerminalsStore((s) => s.byWorkspace);
  const all = Object.values(byWorkspace).flat();
  const live = members.map((id) => all.find((t) => t.id === id)).filter((t) => t !== undefined);
  if (live.length < 2) return null;
  const names = live.map((t) => t.title);
  return (
    <div className="broadcast-bar" role="status">
      <span title={names.join(", ")}>
        ⇉ Typing goes to {live.length} terminals: {names.slice(0, 3).join(", ")}
        {names.length > 3 ? ` and ${names.length - 3} more` : ""}
      </span>
      <button onClick={stop}>Stop</button>
    </div>
  );
}
