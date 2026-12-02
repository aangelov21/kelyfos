/**
 * Each mounted terminal publishes a handle here, so code outside the terminal
 * (a snippet in the sidebar, the palette) can put text into it the way a
 * paste would. Mirrors `workspaceHandles`: the xterm instance itself stays
 * local to its view.
 */
export interface TerminalHandle {
  /** Paste as the user would: xterm wraps it in bracketed-paste markers when
   *  the shell asked for them, so several lines arrive as one block instead of
   *  being run one by one. */
  paste: (text: string) => void;
  /** Press Enter in this terminal. */
  enter: () => void;
  focus: () => void;
}

const handles = new Map<string, TerminalHandle>();

/**
 * The terminal the user last typed in. Kept past blur on purpose: clicking a
 * snippet in the sidebar takes the focus away from the terminal, and "the
 * terminal I was just in" is exactly where the snippet should go.
 */
let lastFocused: string | null = null;

export function registerTerminal(id: string, handle: TerminalHandle) {
  handles.set(id, handle);
  return () => {
    // Only drop the entry if it is still ours; a reconnect may have replaced it.
    if (handles.get(id) === handle) handles.delete(id);
    if (lastFocused === id && !handles.has(id)) lastFocused = null;
  };
}

export function noteTerminalFocused(id: string) {
  lastFocused = id;
}

/** The terminal a snippet goes to, or null when none is open. */
export function targetTerminal(): { id: string; handle: TerminalHandle } | null {
  if (lastFocused) {
    const handle = handles.get(lastFocused);
    if (handle) return { id: lastFocused, handle };
  }
  return null;
}

/** The handle of a mounted terminal, or null when its view is not on screen
 *  (a tab never shown, or one in a closed space). */
export function getTerminalHandle(id: string): TerminalHandle | null {
  return handles.get(id) ?? null;
}
