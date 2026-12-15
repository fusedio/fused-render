// THE IN-APP SEARCH (SPEC §57; owner, 2026-12-02): the native ⌥Space launcher's panel inside the app window, so
// search exists where the native panel does not (Windows, Linux, a browser) and opens over the window the reader
// is in. It is the SAME view (src/launcher/launcher-view: the field, the rows, GET /api/launcher, the keys), the
// same stylesheet (styles/launcher-view.css) — its colours the app's theme tokens (styles/inapp-search.css), not
// the OS's — mounted in this component's panel. What is the app's own lives here: the scrim and the place under
// the path bar, the open / close store, where a pick goes, where the keyboard goes back to, the overlay lock and
// modal token, and the Mac app's hold on the launcher's system-wide shortcuts.
//
// ONE PER WINDOW, drawn by the document that owns the window's chrome: the workspace host (WorkspaceHost — a modal
// inside a tab's frame would cover only the tab). Whether it is up is the document's search store
// (./search-store); the mount site says what a pick does (`onPick`: a tab by the host's open rules) and where
// the keyboard goes after one (`afterPick`). Closed with nothing picked, the keyboard goes back to what had it
// when the search opened (`fallbackFocus` when that is gone).
import { useEffect, useLayoutEffect, useRef } from "react";
import { holdLauncherShortcuts, launcherHolderId } from "@platform/lib/launcher-hold";
import { useLauncherAvailable } from "@platform/lib/bots-available";
import { isMac } from "@platform/lib/platform";
import { useSearchKeyLabel } from "@platform/lib/search-key";
import { useCanvasesFeature } from "@apps/canvases/feature-flag";
import { acquireOverlay, releaseOverlay } from "@platform/lib/ui-overlay";
import { popModal, pushModal } from "@platform/ui/modal/esc-stack";
import type { LauncherRow } from "../../launcher/launcher-lib";
import { mountLauncherView, prefetchLauncherRows, type LauncherView } from "../../launcher/launcher-view";
import "@platform/ui/bot-dot.css"; // a bot row's status dot (launcher-view, D1687)
import botHomeImg from "@assets/fusedbot-icon-1024.png";
import renderHomeImg from "@assets/fusedrender-icon-1024.png";
import { closeSearch, frameChain, frameHidden, lastCloseWasPick, takeSearchReturn, takeSearchSeed, useSearchOpen } from "./search-store";

// The empty-query list is read once the window has drawn the search, so even the first opening has it at once.
const PREFETCH_MS = 1500;

export default function InAppSearch(props: {
  /** The home folder (`config.home`): a subtitle's `~`. */
  home: string;
  /** Open a picked row: its `url` is a shell page (`/` for Home, `/bots…` for Bots and a bot). */
  onPick: (row: LauncherRow) => void | boolean;
  /** After a pick, once the search is gone: where the keyboard goes (a host: the tab on screen). Skipped when `onPick` returned true (a modal holds it). */
  afterPick?: () => void;
  /** Closed with nothing picked and what had the keyboard is gone: where it goes instead. */
  fallbackFocus?: () => void;
}) {
  const open = useSearchOpen();
  useEffect(() => {
    const t = window.setTimeout(() => prefetchLauncherRows(undefined, true), PREFETCH_MS);
    return () => window.clearTimeout(t);
  }, []);
  if (!open) return null;
  return <SearchPanel {...props} />;
}

function SearchPanel({ home, onPick, afterPick, fallbackFocus }: Parameters<typeof InAppSearch>[0]) {
  const box = useRef<HTMLDivElement | null>(null);
  const view = useRef<LauncherView | null>(null);
  const shortcutLabel = useRef<HTMLSpanElement | null>(null);
  const shortcut = useSearchKeyLabel();
  const launcherOn = useLauncherAvailable(true);
  const picks = useRef(onPick);
  picks.current = onPick;
  // The Canvases and S3 chips follow the Canvases flag (the server's own gate drops those rows without it).
  const canvasesOn = useCanvasesFeature();
  const canvases = useRef(canvasesOn);
  canvases.current = canvasesOn;

  // The view, mounted in this panel for the life of the opening.
  useLayoutEffect(() => {
    const label = document.createElement("span");
    label.title = "Change it in Settings › Preferences › Keyboard";
    shortcutLabel.current = label;
    const v = mountLauncherView(box.current!, {
      onPick: (row) => {
        // Home and Bots are shell pages too (the bottom rows carry no url of their own to the app's opener).
        if (!row.home && !row.url) return;
        closeSearch("pick");
        // true: the pick put a modal up that holds the keyboard, so `afterPick` stays quiet.
        pickedModal.current = picks.current(row) === true;
      },
      onClose: () => closeSearch(),
      images: { home: renderHomeImg, bots: botHomeImg },
      shortcut: label,
      mac: isMac,
      home,
      // The Bots row everywhere: the Bots page always opens (the experts
      // stand there even where the server runs no bots, docs/experts.md).
      showBots: () => true,
      palette: true,
      showCanvases: () => canvases.current,
    });
    view.current = v;
    v.shown();
    // OPENED WITH TEXT (search-store `takeSearchSeed`; D1636): what was typed
    // or pasted into the + menu's Search field is the query, the caret after
    // it — the view hears it as its own field's input.
    const seed = takeSearchSeed();
    if (seed) {
      v.input.value = seed;
      v.input.setSelectionRange(seed.length, seed.length);
      v.input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return () => {
      view.current = null;
      v.destroy();
    };
  }, [home]);
  useEffect(() => view.current?.refresh(), [canvasesOn]);
  useEffect(() => {
    if (shortcutLabel.current) shortcutLabel.current.textContent = shortcut;
  }, [shortcut]);

  // Where the keyboard goes when it closes, however it closes (Esc, the scrim, the shortcut again, a pick): after
  // a pick, where the mount says; else back to what had it when it opened, still there and shown.
  const pickedModal = useRef(false);
  const focusAfter = useRef({ afterPick, fallbackFocus });
  focusAfter.current = { afterPick, fallbackFocus };
  useLayoutEffect(() => {
    const token = {};
    acquireOverlay();
    pushModal(token);
    return () => {
      popModal(token);
      releaseOverlay();
      const back = takeSearchReturn();
      const { afterPick: after, fallbackFocus: fallback } = focusAfter.current;
      if (lastCloseWasPick()) {
        if (after && !pickedModal.current) requestAnimationFrame(after);
        return;
      }
      if (!back || !back.isConnected || back === document.body || !restoreFocus(back)) fallback?.();
    };
  }, []);

  // The Mac app's launcher hotkey is system-wide: while this is up ⌥Space would open the native panel over it.
  // The hold is this opening's own (`holder`): the server binds them again only when the last hold goes — another
  // window's search, or the Preferences recorder, keeps them off — and re-asserted inside its expiry, so a window
  // that dies holding lets go on its own (launcher.py `suspend_hold`).
  useEffect(() => {
    if (!launcherOn) return;
    const holder = launcherHolderId("search");
    // Taken, re-asserted and given back one request at a time, in order (platform/lib/launcher-hold); a page
    // going away gives it back at once (keepalive outlives the page).
    const release = holdLauncherShortcuts(holder);
    const resume = () =>
      fetch("/api/launcher/suspend", {
        method: "POST",
        keepalive: true,
        headers: { "X-Fused": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ on: false, holder }),
      }).catch(() => undefined);
    window.addEventListener("pagehide", resume);
    return () => {
      window.removeEventListener("pagehide", resume);
      release();
    };
  }, [launcherOn]);

  return (
    <div
      className="inapp-search-scrim"
      onPointerDown={(e) => {
        // The scrim closes it (a press inside is the view's: the keyboard stays in its field).
        if (e.target === e.currentTarget) {
          e.preventDefault();
          closeSearch();
        }
      }}
    >
      <div ref={box} className="inapp-search" role="dialog" aria-modal="true" aria-label="Search" />
    </div>
  );
}

/** Give the keyboard back to `el`, which may sit in a page nested in this document (noted where the key was
 *  pressed): down every frame between, outermost first — the tab's frame, the app page in it — then the element
 *  itself (a page's <body> only takes its window's focus). False when there is no way back to it. */
function restoreFocus(el: Element): boolean {
  const chain = frameChain(el, document);
  // The target itself a frame — the tab the key was pressed in — hidden by now (another tab shown): no way back.
  if (!chain || (el.tagName === "IFRAME" && frameHidden(el))) return false;
  try {
    for (const frame of chain) {
      (frame as HTMLElement).focus({ preventScroll: true });
      (frame as HTMLIFrameElement).contentWindow?.focus();
    }
    if (el.tagName === "IFRAME") refocusDeep(el as HTMLElement);
    else if (el !== el.ownerDocument.body) (el as HTMLElement).focus?.({ preventScroll: true });
    return true;
  } catch {
    return false;
  }
}

/** Give the keyboard back to `el` — and, when it is a frame, down through the frames it was in (a tab's frame, the
 *  app page inside it, …) to the element that had it: each document keeps its own `activeElement` while the window
 *  is elsewhere, so the chain is still there to follow. Same-origin only; a frame that cannot be read ends it. */
function refocusDeep(el: HTMLElement) {
  el.focus({ preventScroll: true });
  let cur: Element | null = el;
  for (let depth = 0; cur && cur.tagName === "IFRAME" && depth < 8; depth++) {
    const frame = cur as HTMLIFrameElement;
    let inner: Element | null = null;
    try {
      frame.contentWindow?.focus();
      inner = frame.contentDocument?.activeElement ?? null;
    } catch {
      return;
    }
    if (!inner || inner === frame.contentDocument?.body) return;
    try {
      (inner as HTMLElement).focus?.({ preventScroll: true });
    } catch {
      return;
    }
    cur = inner;
  }
}
