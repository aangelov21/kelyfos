import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import { WebglAddon } from "@xterm/addon-webgl";
import { Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";

import { ipc } from "../../lib/ipc";
import { createOutputHighlighter } from "../../lib/outputHighlight";
import { noteTerminalFocused, registerTerminal } from "../../lib/terminalHandles";
import { getTheme, resolveTerminalTheme } from "../../lib/themes";
import { useAgentsStore } from "../../stores/agents";
import { useConnectionsStore } from "../../stores/connections";
import { useSettingsStore } from "../../stores/settings";
import { takeRunOnce, useTerminalsStore } from "../../stores/terminals";
import { pathFromOsc7 } from "../../lib/followSpaces";
import { broadcastTargets } from "../../stores/broadcast";
import { useWorkspacesStore } from "../../stores/workspaces";
import type { TerminalStatus } from "../../lib/types";

/**
 * The font picker stores a single family, but a terminal needs a fallback for
 * glyphs that family lacks (box drawing, powerline). Append the generic
 * monospace keyword unless the value is already a stack ending in one.
 */
function fontStack(family: string): string {
  return /(^|,)\s*(monospace|ui-monospace)\s*$/.test(family)
    ? family
    : `${family}, monospace`;
}

/**
 * Every live terminal's WebGL addon, so an atlas rebuild can reach all of them.
 *
 * The WebGL glyph atlas is *shared between terminals*: the addon keeps a
 * module-level cache keyed by font/colors/DPR, and every terminal with the same
 * settings draws from one texture. `clearTextureAtlas()` wipes that shared
 * texture but only redraws its own terminal — the siblings keep vertex data
 * pointing into the wiped texture, and the next thing that makes one redraw
 * (clicking into it, new output) paints the whole pane as garbled fragments.
 * So a rebuild is only safe done globally: wipe through every addon, and let
 * each one's self-queued full redraw re-rasterise. The wipes run synchronously
 * here while the redraws land next frame, so no redraw can be invalidated by a
 * later wipe. A hidden terminal defers its redraw until it is shown again
 * (xterm pauses rendering via IntersectionObserver), which also covers the
 * old "rebuild owed while hidden" case with no bookkeeping of ours.
 */
const liveWebgls = new Set<{ current: WebglAddon | null }>();

/** How long a terminal stays hidden before giving its WebGL context back. */
const WEBGL_RELEASE_MS = 15_000;

function refreshAtlases() {
  for (const ref of liveWebgls) ref.current?.clearTextureAtlas();
}

/**
 * Get a real "this font is ready" signal for an *installed* font.
 *
 * WebKit loads installed fonts into the canvas rasteriser lazily, silently
 * drawing the fallback in the meantime — the brief wrong-font blink on zoom
 * and on cold start. `document.fonts` has the native answer (`load()` resolves
 * when a font is usable) but only tracks fonts registered in it, which
 * installed fonts never are. So register each chosen family once as a
 * FontFace with a `local()` source: same font data, but now the set knows it
 * and `load()` genuinely waits for it. A family that doesn't exist ends up an
 * errored face, which font matching skips — the stack's fallback still
 * applies and nothing here throws.
 *
 * The face is registered under a *probe alias*, never the real family name.
 * A family with any registered face is resolved from those faces alone —
 * installed faces are shadowed — and a `local()` face carries no weight
 * variants (it defaults to 400 and resolves to the Regular face), so
 * registering "Source Code Pro" itself made every weight render as Regular.
 * The alias loads the same underlying font data, which is all the readiness
 * signal needs, while the terminal keeps matching the untouched installed
 * family with all its weights.
 */
const registeredFaces = new Set<string>();
const probeAlias = (family: string) => `${family} kelyfos-probe`;
async function loadFonts(stack: string, size: number): Promise<void> {
  const families = stack
    .split(",")
    .map((f) => f.trim().replace(/^['"]|['"]$/g, ""))
    .filter((f) => f && !/^(ui-)?(monospace|sans-serif|serif)$/i.test(f));
  for (const fam of families) {
    if (registeredFaces.has(fam)) continue;
    registeredFaces.add(fam);
    try {
      document.fonts.add(new FontFace(probeAlias(fam), `local("${fam}")`));
    } catch {
      /* name FontFace rejects: leave it to CSS matching as before */
    }
  }
  await Promise.allSettled(
    families.map((f) => document.fonts.load(`${size}px "${probeAlias(f)}"`))
  );
}

const atlasRetries: number[] = [];

/**
 * Rebuild now and again a few times over the next seconds.
 *
 * A family the canvas rasteriser has not used yet can take WebKit a moment to
 * make available; glyphs drawn before that are rasterised in the fallback font
 * and then cached under the *correct* config, so they never fix themselves —
 * that was the cold-start "default font", repaired only by anything that
 * happened to rebuild later (workspace switch, reconnect). There is no event to
 * wait on — `document.fonts` only tracks @font-face, not installed fonts — so
 * retry on a short schedule instead. Each pass is just re-rasterising the
 * visible glyphs; invisible when nothing changed.
 */
function refreshAtlasesSoon() {
  while (atlasRetries.length) clearTimeout(atlasRetries.pop());
  refreshAtlases();
  for (const ms of [100, 300, 1200, 3000]) {
    atlasRetries.push(window.setTimeout(refreshAtlases, ms));
  }
}

/** One character per byte, the form the highlighter works in. */
function latin1ToBytes(bin: string): Uint8Array {
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * The inverse of `latin1ToBytes`. Not `TextDecoder("latin1")`: the Encoding
 * standard maps that label to windows-1252, which rewrites 0x80–0x9f and would
 * corrupt the UTF-8 continuation bytes passing through. Sliced, because one
 * `fromCharCode` call over a whole 64 KiB read can exceed the engine's limit on
 * argument count.
 */
function bytesToLatin1(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x2000) {
    const slice = bytes.subarray(i, i + 0x2000);
    text += String.fromCharCode.apply(null, slice as unknown as number[]);
  }
  return text;
}

/**
 * Flow-control watermarks, in bytes handed to xterm but not yet parsed (see
 * `Flow` in pty/mod.rs). xterm parses several MB/s at the very least, so the
 * high mark is well under a tenth of a second of work: enough slack that a
 * fast program never stalls on the pause/resume round trip, little enough
 * that Ctrl+C on a runaway `cat` stops it within a screenful or two rather
 * than after megabytes that were already queued.
 */
const HIGH_WATER = 512 * 1024;
const LOW_WATER = 128 * 1024;

interface Props {
  terminalId: string;
  connectionId: string | null;
  workspaceId: string;
  /** Per-terminal shell override; empty falls back to the global setting. */
  shell?: string;
}

export function XtermView({ terminalId, connectionId, workspaceId, shell }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");

  const terminalSettings = useSettingsStore((s) => s.terminal);
  const themeId = useSettingsStore((s) => s.ui.themeId);
  const accent = useSettingsStore((s) => s.ui.accent);
  const setStatus = useTerminalsStore((s) => s.setStatus);
  const connectionName = useConnectionsStore((s) =>
    connectionId ? s.connections.find((c) => c.id === connectionId)?.name : undefined
  );

  // Set once the session's process has exited, on its own: the pane then shows
  // a card offering to start it again. The ref is the same fact for the input
  // handler, which is registered once and would otherwise see a stale value.
  const [ended, setEnded] = useState<{ code: number | null } | null>(null);
  const endedRef = useRef(false);
  const restart = () => useTerminalsStore.getState().reconnect(terminalId);

  // A plain terminal runs a local shell; a saved connection runs the ssh client
  // itself, with no shell around it (see pty/mod.rs). Either way the session
  // ends when that process does.
  // `prepare` turns each chunk of output into what xterm is handed. Returns
  // the function that detaches this view from the session's output.
  const connect = (
    prepare: (bytes: Uint8Array) => Uint8Array
  ): (() => void) | undefined => {
    const term = termRef.current;
    if (!term) return;
    const chosenShell =
      shell || useSettingsStore.getState().terminal.shell || null;
    // Set when this terminal was opened from another one, to start in the same
    // directory; otherwise a local terminal starts in its space's folder, and
    // with neither the backend uses the home directory (it also falls back to
    // home when the folder is gone). An ssh session's directory is the
    // server's, so a connection gets none.
    const spaceFolder = connectionId
      ? ""
      : useWorkspacesStore.getState().workspaces.find((w) => w.id === workspaceId)?.folder ?? "";
    const cwd = useTerminalsStore.getState().cwds[terminalId] ?? (spaceFolder || null);

    // A channel of its own per session, created before the call so not even
    // the shell's first bytes can arrive with nobody listening. The counters
    // live here too: a write callback still due from a previous session must
    // not unbalance this one's.
    let pending = 0;
    let paused = false;
    const output = new Channel<ArrayBuffer>();
    output.onmessage = (buffer) => {
      const data = prepare(new Uint8Array(buffer));
      const size = data.length;
      pending += size;
      term.write(data, () => {
        pending -= size;
        if (paused && pending <= LOW_WATER) {
          paused = false;
          ipc.ptyResume(terminalId).catch(() => {});
        }
      });
      if (!paused && pending >= HIGH_WATER) {
        paused = true;
        ipc.ptyPause(terminalId).catch(() => {});
      }
    };

    // Only the first open of a terminal made by "run on targets" has one.
    const runOnce = takeRunOnce(terminalId);

    setStatus(terminalId, { status: "connecting" });
    ipc
      .ptyOpen(
        terminalId,
        connectionId,
        workspaceId,
        chosenShell,
        cwd,
        term.cols,
        term.rows,
        output,
        runOnce
      )
      .catch((e) => {
        setStatus(terminalId, { status: "error", message: String(e) });
        // No shell started, so the pane is otherwise blank; say why in it, the
        // way a status event's error is painted below. Covers a connection
        // `pty_open` refused as well as a PTY that could not be allocated.
        // Control characters are stripped: the message quotes the connection's
        // name, which an imported file chose, and xterm would act on an escape
        // sequence hidden in it.
        const message = String(e).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
        term.writeln(`\x1b[31m✖ ${message}\x1b[0m`);
      });

    // The channel outlives this view: the reader keeps sending until the
    // shell is actually dead, and what it sent is still in flight after that.
    // Those last bytes must not reach a disposed xterm, mark activity on a
    // closed tab, or — worst — call `ptyPause` under this terminal's id once a
    // reconnect has opened a new session there, which would freeze the new
    // one until `MAX_PAUSE` gave up on it. The channel itself unregisters when
    // the backend drops its end.
    return () => {
      output.onmessage = () => {};
    };
  };

  // Create the terminal once.
  useEffect(() => {
    if (!hostRef.current) return;
    const s = useSettingsStore.getState().terminal;
    const theme = getTheme(useSettingsStore.getState().ui.themeId);

    // Fire-and-forget: registration alone starts WebKit loading the family,
    // and the warm-up rebuild below repaints whatever the first frames drew
    // before it finished.
    loadFonts(fontStack(s.fontFamily), s.fontSize);
    const term = new Terminal({
      fontFamily: fontStack(s.fontFamily),
      fontSize: s.fontSize,
      fontWeight: s.fontWeight,
      fontWeightBold: s.fontWeightBold,
      lineHeight: s.lineHeight,
      cursorStyle: s.cursorStyle,
      cursorBlink: s.cursorBlink,
      scrollback: s.scrollback,
      allowProposedApi: true,
      theme: resolveTerminalTheme(theme, s, useSettingsStore.getState().ui.accent),
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    // Without a handler the addon calls window.open, which in a webview is the
    // app opening a window of its own on whatever a program printed. Links go
    // to the system browser through the opener plugin instead, and only web
    // ones: the addon's pattern is http(s) today, and the check keeps it that
    // way if the pattern ever widens.
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        if (/^https?:\/\//i.test(uri)) openUrl(uri).catch(() => {});
      })
    );
    term.open(hostRef.current);

    // The WebGL renderer draws block-element and box-drawing characters itself
    // rather than taking them from the font (xterm's `customGlyphs`, on by
    // default but inert on the DOM renderer). Without it those glyphs are only
    // as tall as the font's em box, so with a line height above 1 they cannot
    // touch — block art like Claude Code's banner comes out striped, and box
    // drawing shows hairline seams. It also renders faster.
    //
    // Must be loaded after open(): it needs the canvas the terminal creates.
    //
    // Attached while the terminal is on screen, released once it has been
    // hidden for WEBGL_RELEASE_MS, attached again when it is shown. Chromium
    // (so WebView2 too) keeps about 16 WebGL contexts and takes the oldest
    // away from whoever has it beyond that; with one per terminal, the 17th
    // tab used to cost a visible one its renderer for good. Released, a hidden
    // terminal falls back to the DOM renderer, which costs nothing while it is
    // display:none, and only terminals actually on screen hold a context.
    // `webglBroken` stops the retries on a machine where WebGL fails.
    let webglBroken = false;
    const attachWebgl = () => {
      if (webglRef.current || webglBroken) return;
      try {
        const addon = new WebglAddon();
        // A lost context is not recoverable in place. Dropping the addon falls
        // back to the DOM renderer, which looks worse but keeps the terminal
        // working — going blank because a GPU hiccuped would be far worse.
        addon.onContextLoss(() => {
          addon.dispose();
          if (webglRef.current === addon) webglRef.current = null;
          webglBroken = true;
        });
        term.loadAddon(addon);
        webglRef.current = addon;
      } catch {
        // No WebGL on this machine (a VM, or a locked-down driver). The DOM
        // renderer is already in place and needs no action.
        webglBroken = true;
      }
    };
    const releaseWebgl = () => {
      const addon = webglRef.current;
      if (!addon) return;
      webglRef.current = null;
      addon.dispose();
    };
    attachWebgl();
    liveWebgls.add(webglRef);

    fit.fit();

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    // The atlas filled during open() can predate the family being usable by
    // the rasteriser; the retries in refreshAtlasesSoon replace those glyphs
    // once it is. First pass after a frame, when the initial layout has run.
    const warmup = requestAnimationFrame(refreshAtlasesSoon);

    term.onData((data) => {
      // Typing here makes this the terminal a snippet goes to.
      noteTerminalFocused(terminalId);
      // An ended session has nothing to write to. Enter starts it again, as
      // the card over the pane says; any other key is dropped.
      if (endedRef.current) {
        if (data === "\r") restart();
        return;
      }
      ipc.ptyWrite(terminalId, data).catch(() => {});
      // Broadcast: the same bytes to the other members, as if typed there.
      for (const other of broadcastTargets(terminalId)) {
        ipc.ptyWrite(other, data).catch(() => {});
      }
    });

    // Which terminal has the keyboard, so a command that fails in front of the
    // user does not also raise a flag telling them it failed.
    const setFocused = useTerminalsStore.getState().setFocused;
    const onFocus = () => {
      setFocused(terminalId);
      noteTerminalFocused(terminalId);
      useAgentsStore.getState().clearAttention(terminalId);
      useAgentsStore.getState().clearFinished(terminalId);
      useTerminalsStore.getState().clearActivity(terminalId);
    };
    const onBlur = () => {
      if (useTerminalsStore.getState().focusedId === terminalId) setFocused(null);
    };
    term.textarea?.addEventListener("focus", onFocus);
    term.textarea?.addEventListener("blur", onBlur);
    // A click into the pane marks it too. The focus event alone is not enough:
    // a window that is not in the foreground gets none, and then a snippet
    // would find no terminal although one was plainly clicked.
    const hostEl = hostRef.current;
    const markActive = () => noteTerminalFocused(terminalId);
    hostEl.addEventListener("mousedown", markActive);

    // What a snippet needs from this terminal. Enter goes through the same
    // path as a typed one, so an ended session's card still gets it.
    const unregisterHandle = registerTerminal(terminalId, {
      paste: (text) => term.paste(text),
      enter: () => {
        if (endedRef.current) restart();
        else ipc.ptyWrite(terminalId, "\r").catch(() => {});
      },
      focus: () => term.focus(),
    });

    // Fallback signals, for the cases the backend cannot see — chiefly an SSH
    // session, where whatever is running lives on the far end. The bell is how
    // a program asks for the user; the title is how Claude names itself.
    term.onBell(() => {
      const agents = useAgentsStore.getState();
      if (useTerminalsStore.getState().focusedId !== terminalId) {
        agents.ringBell(terminalId);
      }
    });
    term.onTitleChange((title) => {
      useAgentsStore.getState().setTitleHint(terminalId, title);
    });
    // The shell says where it is at every prompt (OSC 7, shell_integration).
    term.parser.registerOscHandler(7, (data) => {
      const path = pathFromOsc7(data);
      if (path) useTerminalsStore.getState().setLiveCwd(terminalId, path, true);
      return true;
    });
    term.onResize(({ cols, rows }) => {
      ipc.ptyResize(terminalId, cols, rows).catch(() => {});
    });

    // Ctrl/Cmd+C copies when there is a selection, Ctrl/Cmd+V pastes,
    // Ctrl/Cmd+F opens search. Everything else goes to the shell.
    term.attachCustomKeyEventHandler((e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.type === "keydown") {
        if (e.key === "c" && term.hasSelection()) {
          navigator.clipboard.writeText(term.getSelection());
          return false;
        }
        if (e.key === "v") {
          // preventDefault, or Windows pastes twice. Returning false only stops
          // xterm's own key handling; the keydown's default action still runs,
          // and the browser paste event it produces reaches xterm's textarea
          // listener, which writes the text a second time. macOS never showed
          // this because the native Edit menu's accelerator (see menu.rs) eats
          // Cmd+V before the webview sees a keydown at all — this branch is
          // dead there, which is also why it went unnoticed.
          e.preventDefault();
          navigator.clipboard
            .readText()
            .then((text) => {
              // term.paste, not a raw write: it brackets the text when the
              // program asked for bracketed paste, so a multi-line paste is
              // offered for editing instead of each line executing as it
              // arrives, and it folds the clipboard's CRLFs down to CR.
              if (text) term.paste(text);
            })
            .catch(() => {});
          return false;
        }
        if (e.key === "f") {
          setSearchOpen(true);
          return false;
        }
      }
      return true;
    });

    // The shell's banner and first prompt arrive milliseconds after connecting.
    // A terminal opened into a workspace the user immediately switched away
    // from would otherwise announce its own greeting as new output.
    const quietUntil = Date.now() + 1200;

    // One parser per terminal, fed every chunk whether or not colouring is on:
    // it tracks the SGR and screen state, which would be stale by the time the
    // setting was turned back on if the stream had been skipped meanwhile.
    const highlight = createOutputHighlighter();

    const prepareOutput = (bytes: Uint8Array): Uint8Array => {
      const enabled = useSettingsStore.getState().terminal.highlightOutput;
      const text = bytesToLatin1(bytes);
      const coloured = highlight(text, enabled);

      // "Was anyone looking when this arrived?" An unselected tab — and every
      // terminal of a workspace that is not the open one — is display:none and
      // measures 0×0, which is the same fact the resize handler below relies
      // on. A visible pane in an unfocused window counts as unwatched too: the
      // user is in another application.
      const el = hostRef.current;
      const watched =
        document.hasFocus() && !!el && el.clientWidth > 0 && el.clientHeight > 0;
      if (!watched && Date.now() > quietUntil) {
        useTerminalsStore.getState().noteActivity(terminalId);
      }

      // Colouring only ever inserts sequences, so an unchanged length means an
      // unchanged chunk: hand xterm the bytes as they came and skip the copy
      // back. That is every chunk with colouring off, and most with it on.
      return coloured.length === text.length ? bytes : latin1ToBytes(coloured);
    };
    const unlistenStatus = listen<{
      status: TerminalStatus;
      message?: string;
      /** The session's process exited; see `emit_ended` in pty/mod.rs. */
      ended?: boolean;
      exitCode?: number;
    }>(`pty:status:${terminalId}`, (event) => {
      const { status, message, ended, exitCode } = event.payload;
      setStatus(terminalId, { status, message, ended });
      if (ended) {
        // The card says why and offers the restart; the line marks where in
        // the output it happened, which the card would otherwise cover.
        endedRef.current = true;
        setEnded({ code: exitCode ?? null });
        term.writeln(
          `\r\n\x1b[90m— ${connectionId ? "connection closed" : "shell exited"} —\x1b[0m`
        );
      } else if (status === "error" && message) {
        term.writeln(`\r\n\x1b[31m✖ ${message}\x1b[0m`);
      }
    });

    // An unselected tab is display:none, so its host measures 0×0. Fitting then
    // is worse than useless: FitAddon clamps to its 2×1 minimum, which resizes
    // the PTY and rebuilds the renderer at that size — and with WebGL the next
    // frame after the tab is shown again is that tiny grid scaled up, which is
    // the flash of huge letters. Ignore zero-size reports.
    let wasHidden = false;
    let releaseTimer: number | undefined;
    const observer = new ResizeObserver(() => {
      const el = hostRef.current;
      if (!el) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) {
        if (!wasHidden) {
          // Not at once: flicking between two tabs should not rebuild a
          // renderer on every switch.
          window.clearTimeout(releaseTimer);
          releaseTimer = window.setTimeout(releaseWebgl, WEBGL_RELEASE_MS);
        }
        wasHidden = true;
        return;
      }
      window.clearTimeout(releaseTimer);
      try {
        fit.fit();
      } catch {
        /* renderer not ready */
      }
      if (wasHidden) {
        wasHidden = false;
        // After the fit, so the renderer is built at the real size: built while
        // hidden it would be the 2×1 minimum: the flash of huge letters above.
        attachWebgl();
        // Coming back into view is the user looking, whether or not they then
        // click into the pane — which they never do for a log they are only
        // keeping an eye on.
        useTerminalsStore.getState().clearActivity(terminalId);
      }
    });
    observer.observe(hostRef.current);

    // Unconditional: a terminal with no connection is still a local shell.
    const detach = connect(prepareOutput);

    return () => {
      detach?.();
      cancelAnimationFrame(warmup);
      observer.disconnect();
      term.textarea?.removeEventListener("focus", onFocus);
      term.textarea?.removeEventListener("blur", onBlur);
      unregisterHandle();
      hostEl.removeEventListener("mousedown", markActive);
      unlistenStatus.then((fn) => fn());
      ipc.ptyClose(terminalId).catch(() => {});
      term.dispose();
      termRef.current = null;
      window.clearTimeout(releaseTimer);
      liveWebgls.delete(webglRef);
      webglRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId, connectionId]);

  // Click to move the shell cursor: only on the prompt line, only when the
  // remote app isn't capturing the mouse itself (vim, htop, …).
  useEffect(() => {
    const term = termRef.current;
    const host = hostRef.current;
    if (!term || !host) return;

    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || term.hasSelection()) return;
      if (term.modes.mouseTrackingMode !== "none") return;
      const dims = (term as any)._core?._renderService?.dimensions?.css?.cell;
      if (!dims?.width || !dims?.height) return;
      const rect = host.getBoundingClientRect();
      const col = Math.round((e.clientX - rect.left) / dims.width);
      const row = Math.floor((e.clientY - rect.top) / dims.height);
      const buf = term.buffer.active;
      // Only act on the row the cursor is already on.
      if (row !== buf.cursorY) return;
      const delta = col - buf.cursorX;
      if (delta === 0) return;
      const key = delta > 0 ? "\x1b[C" : "\x1b[D";
      ipc.ptyWrite(terminalId, key.repeat(Math.abs(delta))).catch(() => {});
    };

    host.addEventListener("click", onClick);
    return () => host.removeEventListener("click", onClick);
  }, [terminalId]);

  // Apply live settings/theme changes to the existing terminal.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const theme = getTheme(themeId);
    term.options.cursorStyle = terminalSettings.cursorStyle;
    term.options.cursorBlink = terminalSettings.cursorBlink;
    // Lowering it trims history already kept, which is the point: memory comes
    // back from the terminals already open, not only from new ones.
    term.options.scrollback = terminalSettings.scrollback;
    term.options.theme = resolveTerminalTheme(theme, terminalSettings, accent);

    // The font options wait for the family to be usable at the new size, so
    // xterm never rasterises a frame in the fallback — that was the blink on
    // zoom. Resolved within the same tick when the font is already in, which
    // it is for every zoom step after the first at a given size.
    let stale = false;
    const stack = fontStack(terminalSettings.fontFamily);
    loadFonts(stack, terminalSettings.fontSize).then(() => {
      if (stale || termRef.current !== term) return;
      term.options.fontFamily = stack;
      term.options.fontSize = terminalSettings.fontSize;
      term.options.fontWeight = terminalSettings.fontWeight;
      term.options.fontWeightBold = terminalSettings.fontWeightBold;
      term.options.lineHeight = terminalSettings.lineHeight;
      // Same rule as the observer: never fit a hidden pane. The one it is
      // showing will be re-fitted by the observer as soon as it is displayed.
      const el = hostRef.current;
      if (el && el.clientWidth > 0 && el.clientHeight > 0) fitRef.current?.fit();
      // xterm refreshes itself on a font option change; the extra passes cover
      // what load() cannot promise for a local() face on every platform.
      refreshAtlasesSoon();
    });
    return () => {
      stale = true;
    };
  }, [terminalSettings, themeId, accent]);

  const hostBackground =
    resolveTerminalTheme(getTheme(themeId), terminalSettings, accent).background ??
    "var(--bg)";

  const doSearch = (dir: "next" | "prev") => {
    if (!query) return;
    if (dir === "next") searchRef.current?.findNext(query);
    else searchRef.current?.findPrevious(query);
  };

  return (
    <div
      className="terminal-host"
      style={{
        // No padding on the right: the scrollbar lives at the far edge of the
        // viewport, so any right padding would float it off the pane wall.
        padding: `${terminalSettings.padding}px 0 ${terminalSettings.padding}px ${terminalSettings.padding}px`,
        // Matches the terminal's own background so the padding and the
        // sub-row strip left over below the last line are invisible.
        background: hostBackground,
      }}
    >
      {searchOpen && (
        <div className="terminal-search">
          <input
            autoFocus
            placeholder="Search…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") doSearch(e.shiftKey ? "prev" : "next");
              if (e.key === "Escape") setSearchOpen(false);
            }}
          />
          <button className="btn" onClick={() => doSearch("prev")}>↑</button>
          <button className="btn" onClick={() => doSearch("next")}>↓</button>
          <button className="btn" onClick={() => setSearchOpen(false)}>✕</button>
        </div>
      )}
      <div ref={hostRef} style={{ width: "100%", height: "100%" }} />
      {ended && (
        <div className="session-ended" role="status">
          <div className="session-ended-text">
            <strong>
              {connectionId
                ? `${connectionName ?? "Connection"}: connection closed`
                : "Shell exited"}
            </strong>
            {endedDetail(ended.code, connectionId !== null) && (
              <span>{endedDetail(ended.code, connectionId !== null)}</span>
            )}
          </div>
          <button className="btn primary" onClick={restart}>
            {connectionId ? "Reconnect" : "Restart"}
            <span className="session-ended-key">Enter</span>
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * What the end card says under its title. ssh's own failures all exit 255, and
 * ssh has already printed the reason above; any other non-zero code is the
 * last thing the shell (local, or remote over ssh) reported.
 */
function endedDetail(code: number | null, isConnection: boolean): string {
  if (isConnection && code === 255) {
    return "ssh could not connect, or the connection dropped. The reason is in the output above.";
  }
  if (code !== null && code !== 0) return `Exited with code ${code}.`;
  return "";
}
