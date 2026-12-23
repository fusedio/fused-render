// THE SETTINGS PAGES AS A MODAL (D1582; owner, 2026-12-04: "when opening any
// of setting options like preferences, it should not be a new tab but rather
// a modal like older versions. then when the user press escape it should
// close"). The Settings menu's Templates, Skills, Claude Code, Integrations and
// Preferences open over the window instead of as a page or a tab; the Help
// flyout is unchanged, and a direct URL or any other link to Skills, Claude
// Code or Templates is still the page.
//
// PREFERENCES IS ONLY EVER THE MODAL (owner, 2026-12-11: "remove the concept
// of preferences being open as a tab"): every hop to `/preferences`, from any
// link or door, opens the modal (`installSettingsOpener`, router.ts); a
// window that loads it (a direct URL, a deep link) shows Home with the modal
// over it (App, `deferSettingsOpen`); a host never keeps it as a tab
// (WorkspaceHost).
//
// THE PAGE RUNS IN A FRAME (`<path>`, the same address a tab shows), not in
// the top document: these
// pages keep their state in their own URL (`?tab=`, `?s=`, `?skill=`,
// `?new=1`, written with replaceState), and in a workspace host the top URL
// mirrors the active tab — drawn there, every tab switch inside Preferences
// would rewrite the window's address. The frame element wears
// `data-settings-modal="1"` before it loads, so the framed document knows from
// its first line where it is (the WS_ROLE idiom, router.ts). NOT `?embed=1`:
// that flips IS_EMBED, and with it the explorer link prefix (`/explorer/embed/`,
// view-only) and other page decisions — the framed page must be the page a
// tab shows. A frame is chrome-free already (NO_SHELL_CHROME: not the top
// document).
//
// THREE PARTS, all here so the rules are one module:
//   - the door (`openSettingsModal`): the window that draws the modal (the
//     top shell document, App's SettingsModalHost) keeps a small store; a
//     frame of that window (a workspace tab) climbs to it;
//   - the framed page's rules (`installSettingsFrame`, main.tsx): a hop to
//     another settings page stays in the frame, any other hop closes the modal
//     and runs in the window (a link to /canvases, a file, the wizard); Escape
//     closes it unless something inside spent it;
//   - the pure decisions both use, exported for their tests.
import { anyModalOpen } from "@platform/ui/modal/esc-stack";
import { isCloseTabChord, isMod } from "@platform/lib/platform";
import { chordMatches, chordOf, followSearchHotkey, searchHotkey, type SearchChord } from "@platform/lib/search-key";
import { onPrefsWrittenElsewhere } from "@platform/lib/api";
import {
  confirmLeave,
  installNavSink,
  installSettingsOpener,
  navigateAsk,
  navigateUrl,
  rewriteLegacyUrl,
  type NavCall,
} from "@platform/lib/router";

/** The pages the Settings menu opens as the modal. */
export const SETTINGS_MODAL_PATHS: ReadonlySet<string> = new Set(["/preferences", "/skills", "/claude-config", "/templates"]);

function splitUrl(url: string): { path: string; query: string; hash: string } {
  const h = url.indexOf("#");
  const base = h < 0 ? url : url.slice(0, h);
  const hash = h < 0 ? "" : url.slice(h);
  const q = base.indexOf("?");
  return { path: q < 0 ? base : base.slice(0, q), query: q < 0 ? "" : base.slice(q + 1), hash };
}

/** Is `href` one of the settings pages (any query; legacy spellings mapped)? */
export function isSettingsModalHref(href: unknown): href is string {
  if (typeof href !== "string" || !href.startsWith("/") || href.startsWith("//")) return false;
  return SETTINGS_MODAL_PATHS.has(splitUrl(rewriteLegacyUrl(href)).path);
}

/** The frame's address for `href`: the page as a tab shows it (legacy
 *  spellings mapped). */
export function settingsFrameSrc(href: string): string {
  return rewriteLegacyUrl(href);
}

/** Is `href` Preferences (any query), the page that is only ever the modal? */
export function isAlwaysModalHref(href: unknown): href is string {
  return isSettingsModalHref(href) && splitUrl(rewriteLegacyUrl(href)).path === "/preferences";
}

/** Which settings page a pathname is, for the modal's head; null for none. */
export function settingsPathOf(url: string): string | null {
  const path = splitUrl(url).path;
  return SETTINGS_MODAL_PATHS.has(path) ? path : null;
}

// ---- the framed page ---------------------------------------------------------

/** Am I the page inside the settings modal? Read once: a document cannot be
 *  re-parented. False at top level, under bun, and under a cross-origin parent. */
export const IS_SETTINGS_FRAME: boolean = (function settingsFrame(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const el = window.frameElement as HTMLElement | null | undefined;
    return el?.dataset?.settingsModal === "1";
  } catch {
    return false;
  }
})();

/** What a hop made inside the frame does:
 *   - `local`: ours, as is (a settings page, replacing);
 *   - `reissue`: a settings page that would push, made again replacing — the
 *     frame's hops never push, so the window's Back never steps the frame;
 *   - `leave`: anywhere else — the modal closes and the window makes the hop. */
export type SettingsFrameHop = "local" | "reissue" | "leave";

export function settingsFrameHop(href: string, call: NavCall): SettingsFrameHop {
  if (call.fn !== "navigateUrl" || !isSettingsModalHref(href)) return "leave";
  return call.opts?.replace === true ? "local" : "reissue";
}

/** The popups whose Escape is their own (a menu, a select's list, a popover,
 *  a confirm): open in the frame, the press closes them, not the modal. */
const POPUP_SELECTOR = "[role='menu'], [role='listbox'], [role='dialog'], [role='alertdialog']";

/** A dialog of the page's own, open: the chassis' modals and any other
 *  `aria-modal` dialog (Base UI's), not a popover or a menu. */
const INNER_MODAL_SELECTOR = "[role='dialog'][aria-modal='true'], [role='alertdialog'][aria-modal='true']";

export function frameHasInnerModal(doc: Pick<Document, "querySelectorAll">): boolean {
  for (const el of Array.from(doc.querySelectorAll(INNER_MODAL_SELECTOR))) {
    if (el.closest?.("[inert], [aria-hidden='true']")) continue;
    if (el.getClientRects?.().length) return true;
  }
  return false;
}

/** A page holding work an Escape must not throw away (a live Skills draft,
 *  whose leaving stops its task) wears this: Escape then does nothing, as it
 *  does in a tab. The ✕ and the backdrop still close. */
export const SETTINGS_KEEP_OPEN_ATTR = "data-settings-keep-open";

/** Does the frame hold something an Escape belongs to? Asked in the capture
 *  phase, before any handler has closed it. A shut card that stays mounted
 *  (`inert`, `aria-hidden`) or one with no box holds nothing. */
export function frameHoldsEscape(doc: Pick<Document, "querySelectorAll">, modalOpen: boolean): boolean {
  if (modalOpen) return true;
  if (doc.querySelectorAll(`[${SETTINGS_KEEP_OPEN_ATTR}]`).length) return true;
  for (const el of Array.from(doc.querySelectorAll(POPUP_SELECTOR))) {
    if (el.closest?.("[inert], [aria-hidden='true']")) continue;
    if (el.getClientRects?.().length) return true;
  }
  return false;
}

/** Input types that take typing (a field that may save on blur). */
const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"]);

/** What an Escape that reached the frame's window does: nothing (something
 *  inside spent it or held it), `blur` (the caret was in a text field, a text
 *  area or an editor — the first press leaves it, so a stray Escape never
 *  throws away what is being written; fields that save on blur save), or
 *  `close`. */
export function settingsEscapeAction(e: {
  key: string;
  defaultPrevented: boolean;
  isComposing?: boolean;
  held: boolean;
  target: { tagName?: string; type?: string; isContentEditable?: boolean } | null;
}): "close" | "blur" | null {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.held) return null;
  const t = e.target;
  if (t && (t.tagName === "TEXTAREA" || t.isContentEditable)) return "blur";
  if (t && t.tagName === "INPUT" && !NON_TEXT_INPUTS.has((t.type ?? "text").toLowerCase())) return "blur";
  return "close";
}

/** The native side's hand-off of a settings page to this window (a
 *  workbench's setup link, `window_policy.settings_open_script`): the modal
 *  shows it (a new frame, if one is up) and marks the event handled. Unheard
 *  (the window still booting), the script opens it another way, which ends in
 *  the modal too. */
export const SETTINGS_OPEN_EVENT = "fused:settings-open";

/** The page a `SETTINGS_OPEN_EVENT` carries, when it is a settings page. */
export function settingsOpenTarget(detail: unknown): string | null {
  const href = (detail as { href?: unknown } | null)?.href;
  return isSettingsModalHref(href) ? href : null;
}

/** The workbench setup link a `SETTINGS_OPEN_EVENT` carries (deeplink.py
 *  lands one on Preferences as `?add-deployment=<base64url>`), spelled as the
 *  link itself for an Add deployment dialog to read; null for any other page.
 *  A page that draws its own Add dialog (the first-run Sign in step, which
 *  has no settings modal) takes the event with this before it falls through
 *  to a navigation that would leave the page. */
export function deploymentSetupOf(detail: unknown): string | null {
  const href = settingsOpenTarget(detail);
  if (!href) return null;
  const setup = new URLSearchParams(splitUrl(href).query).get("add-deployment");
  return setup ? `fused-render://open?deployment=${setup}` : null;
}

/** What the window drawing the modal offers its frames (SettingsModalHost). */
export interface SettingsModalApi {
  open: (href: string) => void;
  /** Close it the modal's own way (the ✕'s: the exit animation). */
  close: () => void;
  /** Make `call` in the window, and close the modal only once the hop is
   *  going to happen (the window's own leave guard may refuse it). `href`:
   *  the address the frame built for it — built from the FRAME's own URL,
   *  never the window's (which mirrors whatever tab is behind the modal). */
  leave: (call: NavCall, href: string) => void;
  /** The framed page has painted (`from`: its window): the spinner goes. */
  ready: (from: Window) => void;
  /** A key the frame cannot act on itself (the window's search, a new tab):
   *  close the modal, then press it in the window. */
  forwardKey: (kind: "search" | "newtab", chord: SearchChord) => void;
  /** Prefs were written in the frame: the window behind re-reads them now. */
  prefsChanged: () => void;
  /** The framed page has a dialog of its own up (Templates' "Edit binding"),
   *  or none any more: the modal's head dims with it, one layer under it. */
  innerModal: (open: boolean) => void;
}

declare global {
  interface Window {
    _fusedSettingsModal?: SettingsModalApi;
    /** In the framed page: unmount it, so its pages' cleanups run as a hop
     *  away would have run them (a Skills draft stops its task). */
    _fusedSettingsFrameTeardown?: () => void;
    /** In the framed page: may it be left? Its own leave guard's answer. */
    _fusedSettingsFrameConfirmLeave?: () => Promise<boolean>;
  }
}

function apiOf(win: Window | null | undefined): SettingsModalApi | null {
  try {
    return win?._fusedSettingsModal ?? null;
  } catch {
    return null;
  }
}

/** Ask the frame's own leave guard; `go` only on a yes. */
export async function leaveAfterFrameGuard(go: () => void, ask: () => Promise<boolean> = confirmLeave): Promise<boolean> {
  let ok = true;
  try {
    ok = await ask();
  } catch {
    ok = true;
  }
  if (ok) go();
  return ok;
}

/** What a key press in the frame is to the window around it: the frame holds
 *  the keyboard, so the window's own hooks never hear it (a tab's ⌘W would fall
 *  through to the native Close, ⌘K / ⌘T to nothing).
 *   - `close`: ⌘W shuts the modal, as Escape does;
 *   - `search` / `newtab`: ⌘K (the stored shortcut) and ⌘T — the modal closes and
 *     the window takes the press.  */
export function settingsFrameKey(
  e: { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing?: boolean; repeat?: boolean },
  searchSpec: string,
): "close" | "search" | "newtab" | null {
  if (e.isComposing || e.repeat) return null;
  if (isCloseTabChord(e)) return "close";
  if (isMod(e) && !e.shiftKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === "t") return "newtab";
  }
  if (chordMatches(chordOf(e), searchSpec)) return "search";
  return null;
}

/** The framed page's rules (main.tsx, every document; a no-op outside the
 *  modal). `teardown` unmounts this document's React root. */
export function installSettingsFrame(teardown?: () => void): void {
  if (!IS_SETTINGS_FRAME || typeof window === "undefined") return;
  document.documentElement.classList.add("settings-modal-frame");
  if (teardown) {
    let done = false;
    window._fusedSettingsFrameTeardown = () => {
      if (done) return;
      done = true;
      teardown();
    };
  }
  window._fusedSettingsFrameConfirmLeave = confirmLeave;
  // THE SPINNER GOES WHEN THE PAGE HAS PAINTED, not when the frame's document
  // has loaded: the app draws only after /api/config answers.
  const root = document.getElementById("root");
  const markReady = () => {
    try {
      apiOf(window.parent)?.ready(window);
    } catch {
      /* window gone */
    }
  };
  if (root?.firstElementChild) markReady();
  else if (root && typeof MutationObserver === "function") {
    const watch = new MutationObserver(() => {
      if (!root.firstElementChild) return;
      watch.disconnect();
      requestAnimationFrame(markReady);
    });
    watch.observe(root, { childList: true });
  }
  // Prefs written here reach the window behind at once, not on its next focus.
  onPrefsWrittenElsewhere(() => {
    try {
      apiOf(window.parent)?.prefsChanged();
    } catch {
      /* window gone */
    }
  });
  // The page's own dialogs, followed as they come and go (they are portals on
  // <body>): the window dims the modal's head under one.
  if (typeof MutationObserver === "function") {
    // Checked in the observer's own callback (already one per batch of
    // changes), not on the next frame: a frame that is not painting (a hidden
    // window) would hold the head's state until it paints again.
    let shown = false;
    const check = () => {
      const open = frameHasInnerModal(document);
      if (open === shown) return;
      shown = open;
      try {
        apiOf(window.parent)?.innerModal(open);
      } catch {
        /* window gone */
      }
    };
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal", "inert", "aria-hidden", "class"] });
  }
  // ⌘W / ⌘K / ⌘T: the frame has the keyboard (settingsFrameKey). In the
  // BUBBLE phase, last: a page that takes the press itself (Preferences ›
  // Keyboard recording a shortcut stops it in the capture phase) keeps it.
  followSearchHotkey();
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const kind = settingsFrameKey(e, searchHotkey());
    if (!kind) return;
    const api = apiOf(window.parent);
    if (!api) return;
    e.preventDefault();
    if (kind === "close") api.close();
    else api.forwardKey(kind, chordOf(e));
  });
  installNavSink((href, call) => {
    const hop = settingsFrameHop(href, call);
    if (hop === "local") return false;
    if (hop === "reissue") {
      const opts = call.fn === "navigateUrl" ? call.opts : undefined;
      void navigateUrl(settingsFrameSrc(href), { ...opts, replace: true });
      return true;
    }
    const api = apiOf(window.parent);
    if (!api) return false;
    // THE FRAME'S OWN LEAVE GUARD FIRST (this sink runs before `guarded`, so
    // nothing else asks it): a refusal leaves the modal and its page as they
    // were. Then the window's guard, in `api.leave`.
    void leaveAfterFrameGuard(() => api.leave(call, href));
    return true;
  });
  // Held is read in the CAPTURE phase, before a menu's own handler closes it;
  // the answer is acted on in the bubble phase, after every handler had its say.
  let held = false;
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") held = frameHoldsEscape(document, anyModalOpen());
    },
    true,
  );
  window.addEventListener("keydown", (e) => {
    const action = settingsEscapeAction({
      key: e.key,
      defaultPrevented: e.defaultPrevented,
      isComposing: e.isComposing,
      held,
      target: e.target as HTMLElement | null,
    });
    if (action === "blur") (e.target as HTMLElement).blur();
    else if (action === "close") {
      const api = apiOf(window.parent);
      if (!api) return;
      e.preventDefault();
      // The close asks the frame's guard itself (the modal's `beforeClose`).
      api.close();
    }
  });
}

// ---- the window's store -------------------------------------------------------

export interface SettingsModalState {
  /** The page it opened on. */
  href: string;
  /** Bumped by every open: a new number is a new frame. */
  seq: number;
  /** Bumped to close it the chassis' way (Modal `closeSignal`). */
  closeSignal: number;
  /** Bumped when an open arrives while the last one is closing: a new dialog,
   *  so the old one's pending close can never take the new frame with it. */
  epoch: number;
}

let state: SettingsModalState | null = null;
let seq = 0;
const subs = new Set<() => void>();

function emit(next: SettingsModalState | null): void {
  state = next;
  for (const fn of subs) fn();
}

export function getSettingsModal(): SettingsModalState | null {
  return state;
}

export function subscribeSettingsModal(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

/** Show `href` in this window's modal (a new frame, if one is up). The close
 *  signal carries over: a modal already up must not read a change in it as a
 *  close. */
export function showSettingsModal(href: string): void {
  const epoch = (state?.epoch ?? 0) + (closing ? 1 : 0);
  closing = false;
  afterClose = null;
  emit({ href, seq: ++seq, closeSignal: state?.closeSignal ?? 0, epoch });
}

// The close the modal has agreed to (its guards said yes; the exit is running).
let closing = false;
// What to do once it has closed (a key the frame handed the window).
let afterClose: (() => void) | null = null;

/** The modal's exit has begun: a later open is a new dialog, not this one. */
export function markSettingsModalClosing(): void {
  closing = true;
}

export function isSettingsModalClosing(): boolean {
  return closing;
}

/** Close it, then run `fn` once it is gone. A refusal (`cancelAfterClose`) drops it. */
export function closeSettingsModalThen(fn: () => void): void {
  afterClose = fn;
  requestSettingsModalClose();
}

export function cancelAfterClose(): void {
  afterClose = null;
}

const readySubs = new Set<(from: Window) => void>();

/** The framed page painted (the window's `ready` door). */
export function signalSettingsFrameReady(from: Window): void {
  for (const fn of readySubs) fn(from);
}

export function onSettingsFrameReady(fn: (from: Window) => void): () => void {
  readySubs.add(fn);
  return () => {
    readySubs.delete(fn);
  };
}

// The framed page's own dialog is up (the window's `innerModal` door).
let innerOpen = false;
const innerSubs = new Set<() => void>();

export function setSettingsInnerModal(open: boolean): void {
  if (open === innerOpen) return;
  innerOpen = open;
  for (const fn of innerSubs) fn();
}

export function getSettingsInnerModal(): boolean {
  return innerOpen;
}

export function subscribeSettingsInnerModal(fn: () => void): () => void {
  innerSubs.add(fn);
  return () => {
    innerSubs.delete(fn);
  };
}

/** Ask the open modal to close the chassis' way. */
export function requestSettingsModalClose(): void {
  if (state) emit({ ...state, closeSignal: state.closeSignal + 1 });
}

/** Gone (the modal's own close has run). */
export function hideSettingsModal(): void {
  closing = false;
  setSettingsInnerModal(false);
  if (!state) return;
  emit(null);
  const then = afterClose;
  afterClose = null;
  // After React has taken the dialog (and its overlay lock) down.
  if (then) setTimeout(then, 60);
}

/** Run a hop the framed page handed out, in THIS window; true when it went
 *  (false: this window's leave guard refused it). A file or folder hop opens
 *  the address the frame built (`href`): `navigate` here would carry this
 *  window's own view params (`snapshot=1`, `_snapshot`), which describe the
 *  tab behind the modal, not the page the hop came from. */
export function runLeftHop(call: NavCall, href?: string): Promise<boolean> {
  if (call.fn === "navigate") {
    return href ? navigateUrl(href, { isDir: call.opts?.isDir }) : navigateAsk(call.fsPath, call.opts);
  }
  return navigateUrl(call.url, call.opts);
}

/** THE WINDOW'S SIDE OF A HOP OUT: make the hop (asking this window's leave
 *  guard) and only when it went, `close` the modal — so a refusal leaves the
 *  modal and the framed page exactly as they were. */
export async function leaveSettingsModal(
  call: NavCall,
  close: () => void,
  run: (c: NavCall, href?: string) => Promise<boolean> = runLeftHop,
  href?: string,
): Promise<boolean> {
  let ok = false;
  try {
    ok = await run(call, href);
  } catch {
    ok = false;
  }
  if (ok) close();
  return ok;
}

/**
 * THE DOOR: open `href` (a settings page) as the window's modal. True when
 * taken; false when `href` is no settings page or no window here draws the
 * modal (the caller then navigates as before). Inside the modal itself it is
 * a hop of the frame. `from`: the control that opened it, which gets the focus
 * back when the modal closes.
 */
export function openSettingsModal(href: string, opts?: { from?: HTMLElement | null }): boolean {
  if (!isSettingsModalHref(href) || typeof window === "undefined") return false;
  if (IS_SETTINGS_FRAME) {
    void navigateUrl(settingsFrameSrc(href), { replace: true });
    return true;
  }
  const own = apiOf(window);
  if (own) {
    // The modal hands the focus back to what had it when it opened.
    opts?.from?.focus?.({ preventScroll: true });
    own.open(href);
    return true;
  }
  let top: Window | null = null;
  try {
    top = window.top;
  } catch {
    top = null;
  }
  const up = top && top !== window ? apiOf(top) : null;
  if (!up) return false;
  up.open(href);
  return true;
}

// ---- Preferences: only ever the modal ----------------------------------------

/** The Preferences address a window loaded (App's boot rewrite): the modal
 *  opens on it once the window's host is up. */
let deferred: string | null = null;

export function deferSettingsOpen(href: string): void {
  deferred = href;
}

export function takeDeferredSettingsOpen(): string | null {
  const href = deferred;
  deferred = null;
  return href;
}

// Every hop to Preferences opens the modal (router `navigateUrl`). Not in the
// framed page itself: its hops between settings pages stay in the frame.
if (!IS_SETTINGS_FRAME) installSettingsOpener((href) => isAlwaysModalHref(href) && openSettingsModal(href));
