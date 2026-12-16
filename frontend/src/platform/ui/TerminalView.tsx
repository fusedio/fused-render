// The status-bar terminal's xterm.js surface: one `Terminal` + `FitAddon`
// per mounted view, piped to a `TerminalSession` (platform/lib/terminalSession.ts,
// which owns the WebSocket and knows nothing about xterm or the DOM). This
// file is the only place those two meet.
//
// DELIBERATELY UNTESTED (PLAN-status-bar-terminal.md's Decisions): a headless
// renderer cannot measure a canvas or run a real resize/layout pass, so a
// test here could only assert that we called xterm's own API — the protocol
// logic that can actually be wrong (framing, backoff, exit handling) lives in
// terminalSession.ts, which has real tests. Keep this component thin enough
// that "wrong" here is visually obvious rather than a a logic bug worth a
// unit test.
//
// OWNS THE SESSION: this component constructs the `TerminalSession` for the
// `id` it is given (an id `TerminalDrawer` already created/loaded via
// `createTerminalSession`/localStorage) rather than receiving one ready-made
// — `TerminalSession`'s callbacks are fixed at construction, and the one
// thing that needs to receive its output is the xterm instance this
// component owns, so construction has to happen here.
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";

import { TerminalSession, type TerminalStatus } from "@platform/lib/terminalSession";
import { useResolvedTheme, useThemeEpoch } from "@platform/lib/theme";
import {
  buildTerminalTheme,
  documentCssVarLookup,
  loadTerminalFont,
  terminalFontFamily,
  terminalFontSettled,
} from "@platform/ui/terminalTheme";
import { rememberTerminalSize } from "@platform/ui/terminalSizeHint";
import { fitWhenVisible, isLaidOut } from "@platform/ui/terminalFit";
import { createFlowControl } from "@platform/lib/terminalFlowControl";
import { isMac, isMod } from "@platform/lib/platform";
import {
  initialOscState,
  isAskSelectionChord,
  reduceShellOsc,
  selectionPillTop,
  type ShellFailure,
} from "@platform/lib/terminalAi";

const PILL_HEIGHT = 22;
// `.term-view` pads the surface by 8px (notifications.css); the pill is
// positioned against `.term-view`, so surface-relative tops shift by it.
const SURFACE_INSET = 8;

// The drawer's toggle chord (TerminalDrawer.tsx): Cmd/Ctrl+Shift+` or the
// VS Code alias Ctrl+`. Returning `false` here tells xterm to drop the DOM
// event entirely — it never turns into a keystroke written into the pty —
// which is the half TerminalDrawer's capture-phase document listener can't
// do on its own: that listener runs first and calls `toggleTerminalDock()`,
// but xterm's own handler still runs afterward on the same event unless
// this says otherwise.
function isDrawerToggleChord(e: KeyboardEvent): boolean {
  if (e.code !== "Backquote" || e.altKey) return false;
  const primaryChord = e.shiftKey && isMod(e);
  const vsCodeAlias = e.ctrlKey && !e.metaKey && !e.shiftKey;
  return primaryChord || vsCodeAlias;
}

export interface TerminalViewProps {
  /** A live pty session id (fused_render/pty_session.py). */
  id: string;
  /** The child process has exited; the caller (TerminalDrawer) owns the
   * "press Enter to start a new shell" affordance (Task 6), not this view. */
  onExit?: (code: number | null) => void;
  onStatus?: (status: TerminalStatus) => void;
  /** Move keyboard focus into the terminal once it is opened. Read at mount
   * only (the view is keyed by session id, so a new terminal is a new mount):
   * the drawer asks for it on a terminal the reader just created or picked,
   * never on a plain reopen. */
  autoFocus?: boolean;
  /** "Ask Claude" on the current selection (pill or Cmd+L / Ctrl+Shift+L). */
  onAskSelection?: (text: string) => void;
  /** "Fix with AI" on a failed command, from the shell-integration OSC marks.
   * When absent, no OSC handlers are registered and no fix pill shows. */
  onFixFailure?: (failure: ShellFailure) => void;
}

export default function TerminalView({
  id,
  onExit,
  onStatus,
  autoFocus,
  onAskSelection,
  onFixFailure,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  // `useResolvedTheme()` (platform/lib/theme.ts) is the same live signal
  // every other theme-aware component subscribes to — a pin, an OS flip
  // under System, or another window's choice all resolve through it. The
  // effect below re-applies `term.options.theme` whenever this changes,
  // independent of the `[id]` effect that (re)builds the whole `Terminal`.
  const resolvedTheme = useResolvedTheme();
  // Bumps on any theme input change, including a new Omarchy palette or font
  // that leaves light/dark as it was.
  const themeEpoch = useThemeEpoch();
  // The mount effect below builds the `Terminal` only after the web font has
  // loaded (an await), so the theme it was started with can be stale by then;
  // it reads the latest through this ref instead.
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;
  // Same pattern for the AI callbacks: the effect below depends on `[id]` only.
  const onAskSelectionRef = useRef(onAskSelection);
  onAskSelectionRef.current = onAskSelection;
  const onFixFailureRef = useRef(onFixFailure);
  onFixFailureRef.current = onFixFailure;
  const [selPill, setSelPill] = useState<{ text: string; top: number } | null>(null);
  const [failure, setFailure] = useState<ShellFailure | null>(null);

  // Re-runs whenever `id` changes (a restarted shell gets a new session id
  // from the caller, which this effect treats as a fresh mount).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Every resource this effect creates registers its own teardown here,
    // in creation order, as soon as it exists — NOT collected at the bottom
    // into one literal cleanup closure. `fit.fit()` below can synchronously
    // fire `term.onResize` (xterm computes a size that differs from its
    // 80x24 default the moment the container has real dimensions), and
    // `new TerminalSession(...)` can in principle throw too; either way, if
    // anything past this point throws, `cleanup()` in the `catch` below
    // still unwinds whatever was already created instead of leaking a
    // `Terminal`/subscription/`ResizeObserver` that the effect never got to
    // return a cleanup for.
    const teardown: Array<() => void> = [];
    const cleanup = () => {
      while (teardown.length > 0) teardown.pop()!();
    };

    // xterm measures its cell grid once, at `term.open()`, so the Terminal is
    // built only after the web font has loaded (bounded by a timeout, and
    // `loadTerminalFont` never rejects) — otherwise the grid is sized for the
    // fallback font. `cancelled` covers an unmount/id change during that
    // await: nothing has been created yet, so there is nothing to unwind.
    let cancelled = false;
    teardown.push(() => {
      cancelled = true;
    });

    const build = (fontReady: boolean) => {
      const lookup = documentCssVarLookup();
      const term = new Terminal({
        fontSize: 12,
        cursorBlink: true,
        fontFamily: terminalFontFamily(lookup),
        theme: buildTerminalTheme(resolvedThemeRef.current, lookup),
      });
      termRef.current = term;
      teardown.push(() => {
        termRef.current = null;
        fitRef.current = null;
        term.dispose();
      });

      const fit = new FitAddon();
      fitRef.current = fit;
      term.loadAddon(fit);
      term.open(el);
      // GPU renderer. xterm 6 dropped the canvas renderer, so without this the
      // pane paints through the DOM renderer, which falls behind on big
      // bursts (one element per cell run, restyled on every frame). WebGL is
      // an addon that must load AFTER `open()`. Any failure leaves the DOM
      // renderer in place: the constructor/`loadAddon` throw when WebGL2 is
      // unavailable (headless, a blocklisted GPU, happy-dom in tests), and a
      // lost context later disposes the addon, which hands painting back to
      // the DOM renderer. The repaint watchdog below stays: it only calls
      // `term.refresh()`, which works with either renderer.
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
        teardown.push(() => webgl.dispose());
      } catch (err) {
        console.warn("terminal: WebGL renderer unavailable, using the DOM renderer", err);
      }
      if (autoFocus) term.focus();
      term.attachCustomKeyEventHandler((e) => {
        if (isAskSelectionChord(e, isMac) && term.hasSelection() && onAskSelectionRef.current) {
          onAskSelectionRef.current(term.getSelection());
          term.clearSelection();
          e.preventDefault();
          return false;
        }
        return !isDrawerToggleChord(e);
      });

      // Selection pill: tracks the row the selection ends on.
      const updateSelPill = () => {
        if (!onAskSelectionRef.current || !term.hasSelection()) return setSelPill(null);
        const pos = term.getSelectionPosition();
        const top = pos
          ? selectionPillTop({
              endRow: pos.end.y,
              viewportY: term.buffer.active.viewportY,
              rows: term.rows,
              surfaceHeight: el.clientHeight,
              pillHeight: PILL_HEIGHT,
            })
          : null;
        setSelPill(top === null ? null : { text: term.getSelection(), top });
      };
      for (const sub of [term.onSelectionChange(updateSelPill), term.onScroll(updateSelPill), term.onResize(updateSelPill)]) {
        teardown.push(() => sub.dispose());
      }
      teardown.push(() => setSelPill(null));

      // Shell-integration marks (fused_render/shell_integration.py) drive the
      // "Fix with AI" pill. Handlers return false so xterm's own handling is
      // unaffected. A reattach replays scrollback, so the pill reflects the
      // last command in the replay: intended.
      if (onFixFailureRef.current) {
        let osc = initialOscState();
        for (const ident of [133, 633] as const) {
          const h = term.parser.registerOscHandler(ident, (d) => {
            const prev = osc.failure;
            osc = reduceShellOsc(osc, ident, d);
            if (osc.failure !== prev) setFailure(osc.failure);
            return false;
          });
          teardown.push(() => h.dispose());
        }
        teardown.push(() => setFailure(null));
      }

      // Repaint watchdog: guards against a pane that stays black after
      // scrollback replay, on both a brand-new session and a reattach.
      //
      // Confirmed, not guessed, by instrumenting `write()`'s completion
      // callback and `.xterm-rows`' DOM text directly: on both a brand-new
      // session and a reattach to an already-populated one, xterm's `write()`
      // callback fires (proving the scrollback bytes were parsed into its
      // buffer) while `.xterm-rows` stays empty for 10+ seconds afterward —
      // i.e. this is neither "bytes never arrived" nor "bytes were cleared."
      // The reason: xterm's own `RenderDebouncer.refresh()`
      // (node_modules/@xterm/xterm/lib/xterm.js) coalesces all repaint work
      // behind a SINGLE `requestAnimationFrame`
      // (`this._animationFrame ||= requestAnimationFrame(() =>
      // this._innerRefresh())`), and a page/webview that isn't currently
      // getting compositor ticks can leave that one rAF request sitting
      // unfired indefinitely.
      //
      // What this watchdog can and can't do: it asks again via the public
      // `refresh()`/`onRender` API on a `setTimeout` (which still fires on a
      // throttled/backgrounded page, unlike a starved rAF) — a real fix for
      // ordinary tab-backgrounding, where the browser throttles rAF but
      // still eventually runs it. It does NOT help when rAF is fully dead:
      // confirmed live in a harness built to isolate this exact behavior, a
      // bare `requestAnimationFrame` ping scheduled directly (no xterm involved)
      // never fired even once across several seconds on the affected
      // surface, while a real keystroke immediately produced a correct
      // paint — proof that the keystroke's fix in that harness comes from
      // WKWebView doing an out-of-band paint on a native input event, not
      // from anything JS can request. That surface's `focus-webview` also
      // errored "WebView is not in a window," so a fully rAF-starved host is
      // plausibly specific to that automation environment rather than a
      // normally-composited, on-screen app window — but this was not
      // confirmed either way for the real app, so treat this watchdog as a
      // genuine partial mitigation, not a proven complete fix.
      const MAX_WATCHDOG_ATTEMPTS = 6;
      let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
      let watchdogAttempts = 0;
      const clearWatchdog = () => {
        if (watchdogTimer !== null) {
          clearTimeout(watchdogTimer);
          watchdogTimer = null;
        }
        watchdogAttempts = 0;
      };
      const renderSub = term.onRender(clearWatchdog);
      teardown.push(() => renderSub.dispose());
      teardown.push(clearWatchdog);
      const scheduleRepaintWatchdog = () => {
        if (watchdogTimer !== null || watchdogAttempts >= MAX_WATCHDOG_ATTEMPTS) return;
        watchdogAttempts += 1;
        // Linear backoff (100ms, 200ms, ... 600ms — ~2.1s total): `setTimeout`
        // callbacks still run on a hidden/backgrounded page (unlike a
        // never-invoked rAF), which is what makes this an effective
        // workaround rather than just another rAF that could get stuck the
        // same way.
        watchdogTimer = setTimeout(() => {
          watchdogTimer = null;
          term.refresh(0, term.rows - 1);
          scheduleRepaintWatchdog();
        }, 100 * watchdogAttempts);
      };

      // `session` has to exist before `term.onData`/`term.onResize` are
      // wired up and before the first `fit.fit()`, in that order: `fit()`
      // can synchronously invoke the `onResize` handler below (see the
      // comment on `teardown` above), and that handler dereferences
      // `session`. Constructing it first means there is no window where a
      // synchronous callback can observe a not-yet-initialized `session`.
      // Flow control (terminalFlowControl.ts): `session` is assigned just below;
      // the sink only dereferences it from callbacks that fire later.
      const flow = createFlowControl({
        pause: () => session.pause(),
        resume: () => session.resume(),
      });
      const session = new TerminalSession({
        id,
        onData: (chunk) => {
          term.write(chunk, flow.chunk(chunk.length));
          scheduleRepaintWatchdog();
        },
        onExit: (code) => onExit?.(code),
        onStatus: (status) => {
          if (status === "open") {
            // The server replays the full scrollback on EVERY attach
            // (fused_render/server/routers/terminal.py), and `connect()` is
            // also the reconnect path — nothing else clears xterm's buffer
            // between attempts, so a bare reconnect would paint that replay
            // on top of whatever is already on screen. `reset()` here is a
            // no-op the first time (the pane is already empty) and prevents
            // duplicated output on every subsequent one. Re-send the current
            // size right after: the pty keeps whatever size it had across a
            // reattach, but the SOCKET does not, so every open (first
            // connect and reconnect alike) has to resend it — sending it
            // eagerly right after `new TerminalSession(...)` (a previous
            // version of this code) silently dropped the frame, since
            // `TerminalSession.resize` no-ops until the socket reaches
            // OPEN. The initial `fit.fit()` below can also fire
            // `term.onResize` -> `session.resize()` before the socket ever
            // opens, for the same reason: it no-ops too, so there is no
            // second eager-resize path to worry about here.
            term.reset();
            // Same moment, same reason for flow control: the replay is about
            // to arrive on a fresh socket whose server-side pause is gone.
            flow.reset();
            // Re-measure first (an earlier fit against a not-yet-laid-out box
            // left the 80x24 default), but only against a real box.
            fitWhenVisible(el, fit, term);
            if (isLaidOut(el)) session.resize(term.rows, term.cols);
          }
          onStatus?.(status);
        },
      });
      teardown.push(() => session.dispose());

      const dataSub = term.onData((data) => session.write(data));
      teardown.push(() => dataSub.dispose());
      // Every fitted size is remembered so the NEXT terminal's create request
      // can start its pty at it (terminalSizeHint.ts).
      // A hidden/zero-size container must neither be remembered nor reach the
      // pty: it would SIGWINCH the shell into redrawing at a bogus width.
      const resizeSub = term.onResize(({ rows, cols }) => {
        if (!isLaidOut(el)) return;
        rememberTerminalSize(rows, cols);
        session.resize(rows, cols);
      });
      teardown.push(() => resizeSub.dispose());

      fitWhenVisible(el, fit, term);

      // Coalesced to at most one `fit.fit()` per animation frame: a resize
      // drag (TerminalDrawer.tsx) can hand this observer a burst of
      // intermediate layout sizes within a single frame, and each `fit.fit()`
      // that actually changes rows/cols re-fires `term.onResize` ->
      // `session.resize()` -> a WebSocket frame -> the server's ioctl ->
      // SIGWINCH -> a shell prompt redraw. Running that whole chain once per
      // observed size instead of once per frame is the flicker.
      let fitRaf: number | null = null;
      const observer = new ResizeObserver(() => {
        if (fitRaf !== null) return;
        fitRaf = requestAnimationFrame(() => {
          fitRaf = null;
          fitWhenVisible(el, fit, term);
        });
      });
      observer.observe(el);
      teardown.push(() => {
        if (fitRaf !== null) cancelAnimationFrame(fitRaf);
        observer.disconnect();
      });

      // The font missed the timeout (slow disk/network): the grid above was
      // measured on the fallback. Once it does arrive, drop the cached glyph
      // metrics and fit again.
      if (!fontReady) {
        void terminalFontSettled().then((ok) => {
          if (!ok || cancelled) return;
          term.options.fontFamily = terminalFontFamily(documentCssVarLookup());
          fitWhenVisible(el, fit, term);
          term.refresh(0, term.rows - 1);
        });
      }
    };

    void loadTerminalFont().then((fontReady) => {
      if (cancelled) return;
      try {
        build(fontReady);
      } catch (err) {
        cleanup();
        // Not rethrown: this is a promise callback, so a throw would only be
        // an unhandled rejection; the pane stays empty and the console says why.
        console.error("terminal failed to start", err);
      }
    });

    return cleanup;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onExit/onStatus
    // are event callbacks, not reactive inputs; re-subscribing to them would
    // tear down and rebuild the whole terminal on every parent render.
    // `resolvedTheme` is deliberately read only at construction (via
    // `resolvedThemeRef`) — the effect below re-applies it live without
    // rebuilding the `Terminal`.
  }, [id]);

  // Re-applies `term.options.theme` whenever the app theme changes, without
  // tearing down the `Terminal`/`TerminalSession`/`ResizeObserver` the effect
  // above owns — a theme flip should repaint the pane, not drop the
  // connection or clear the scrollback.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const lookup = documentCssVarLookup();
    term.options.theme = buildTerminalTheme(resolvedTheme, lookup);
    const family = terminalFontFamily(lookup);
    if (term.options.fontFamily !== family) {
      term.options.fontFamily = family;
      const el = containerRef.current;
      const fit = fitRef.current;
      if (el && fit) fitWhenVisible(el, fit, term);
    }
  }, [resolvedTheme, themeEpoch]);

  // `.term-view` carries the padding; `.term-view-surface` is the unpadded
  // element xterm actually opens into and measures against (see the CSS
  // comment in notifications.css for why the split matters to FitAddon).
  return (
    <div className="term-view">
      <div className="term-view-surface" ref={containerRef} />
      {selPill && (
        <button
          type="button"
          className="term-ai-pill"
          style={{ top: selPill.top + SURFACE_INSET }}
          aria-label="Ask Claude about the selection"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onAskSelectionRef.current?.(selPill.text);
            termRef.current?.clearSelection();
          }}
        >
          ✦ Ask Claude <kbd>{isMac ? "⌘L" : "Ctrl+Shift+L"}</kbd>
        </button>
      )}
      {failure && onFixFailure && (
        <div className="term-ai-fix">
          <button
            type="button"
            title={`\`${failure.command}\` exited ${failure.exitCode}`}
            onClick={() => {
              onFixFailureRef.current?.(failure);
              setFailure(null);
            }}
          >
            ✦ Fix with AI
          </button>
          <button type="button" aria-label="Dismiss" onClick={() => setFailure(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}
