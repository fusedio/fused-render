// The WORKSPACE's seam (D1514, SPEC §56): how a page — in the host window or in
// one of its frames — reaches the host that owns the tabs. Platform layer and
// DOM-light so `apps/*` can use it; the host's own code is shell/workspace.
//
// A window is a host or not for its whole life: every top-level non-embed
// window is one, marked by main.tsx before the first render — before any
// frame exists — so a frame's module-init reads
// (router.ts WS_ROLE's climbs, the runtime's params climb) always see it.
import { useEffect, useRef, useState } from "react";
import { IS_EMBED, IS_NATIVE_WINDOW, WS_ROLE, installNavSink, viewUrlForFsPath, type NavCall, type WsRole } from "./router";
import { isMac, isMod } from "./platform";
import { followSearchHotkey, installSearchKey, SEARCH_REREAD_EVENT, type SearchChord } from "./search-key";
import { isNewTabModClick, type NewTabClickGesture } from "./new-tab-gesture";
import { parseBrowserNativeEvent, serverBrowserCaps, type BrowserCaps, type BrowserCommand, type BrowserNativeEvent } from "./browser-native";
import type { ChromeStreamAt } from "./browser-chrome";

/** WHAT A PAGE IN A TAB TELLS THE HOST'S RAIL (SPEC §56 WS-20): the rail it
 *  used to draw, as PLAIN DATA — no element and no function crosses a frame;
 *  the host rebuilds icons and turns actions into its own calls. */
export interface WsPublishedPlace {
  /** The rail's place (shell/claude-rail `RailPlace`), as data. */
  place: { kind: string } & Record<string, unknown>;
  /** What the rail's + would make a task on (`NewTaskSeed`). */
  newTask: { target: string | null; waiting: string | null; on: string | null; where?: { canvas: string; node: string | null } };
  /** A file's other content modes: each door's name and icon url, and the
   *  frame address of the file drawn in that mode. */
  fileModes: {
    path: string;
    /** The mode on screen (its key, `_mode`'s spelling): the panel's chat
     *  names it on a note made here (SPEC §56 WS-55). */
    mode?: string;
    rev: string;
    doors: { mode: string; title: string; icon: string | null }[];
    srcs: Record<string, string>;
  } | null;
  /** A canvas page: the card's node chip and place tags select inside it
   *  (the host sends `WS_SELECT_NODE_EVENT` to the frame). */
  canvasSelect?: boolean;
}

/** The event the host dispatches on a tab's window to arm a bookmark there
 *  (detail `{ id, url }`, platform/lib/bookmarks): the sidebar armed it and
 *  opened its page in that tab. */
export const WS_ARM_BOOKMARK_EVENT = "fused:ws-arm-bookmark";

/** The event the host dispatches on a canvas tab's window to select a node
 *  there (detail `{ udfName, sessionId?, tag }`). */
export const WS_SELECT_NODE_EVENT = "fused:ws-select-node";

/** The event the host dispatches on every tab's window when what the panel's
 *  chat shows changed (no detail: the tab asks `panelChat`). */
export const WS_PANEL_CHAT_EVENT = "fused:ws-panel-chat";

/** The event the host dispatches on every tab's window when the right panel
 *  opens or closes (no detail: the tab asks `panelOpen`). The suggestion
 *  pills on a browser tab's page show only while it is closed (D1784). */
export const WS_PANEL_OPEN_EVENT = "fused:ws-panel-open";

/** The task chat the right panel shows, as plain data (SPEC §56 WS-49): its
 *  session, else the queued entry it waits as. */
export interface WsPanelChat {
  sessionId: string | null;
  queued: string | null;
}

/** The event the host dispatches on a tab's window to switch its page's mode
 *  (detail `{ mode, taken }`, §56 WS-46; `mode` "" is the page's default):
 *  another tab picked that mode onto this tab's page. A page that takes it
 *  sets `taken` and switches by its own path (its flush first), or not. */
export const WS_SWITCH_MODE_EVENT = "fused:ws-switch-mode";

/** An open tab, as a new tab's page lists it (SPEC §56 WS-44): plain data.
 *  `kind` is the strip's (shell/workspace `TabKind`); `icon` the page's own. */
export interface WsOpenTab {
  id: string;
  label: string;
  url: string;
  kind: string;
  icon: string | null;
  /** The canvas it shows, by name (its initials tile), else null. */
  canvas?: string | null;
  home: boolean;
}

/** A `/browser` page's handle on its web view (SPEC §58), handed to the host
 *  by `browser.attach`. It lives in the page's realm: the host calls it, and
 *  drops it the moment a call throws or its frame holds another document. */
export interface BrowserPort {
  /** The view's id (`[A-Za-z0-9_-]{1,40}`). */
  id: string;
  /** The web page the view is created on (null: an empty view). */
  url: string | null;
  /** True when native already made the view (the page adopted its id). */
  adopt: boolean;
  /** The browser profile the view is made in (D1741, BT-15); null: the
   *  shared store (profiles off, or an older server). Fixed for its life. */
  profile?: string | null;
  /** Open the page's profile menu (⌘⇧M in the host, D1741). */
  openProfiles?(): void;
  /** The slot, in the FRAME's viewport CSS px — or null while the page shows
   *  one of its own states (a failed load, a crash): the view is hidden. */
  rect(): { x: number; y: number; width: number; height: number } | null;
  /** A native event about this view (`state`, `icon`, `fail`, `crash`,
   *  `close`), plain data. */
  onEvent(e: BrowserNativeEvent): void;
  /** Focus and select the page's address field (⌘L in the host). */
  focusAddress(): void;
}

/** The host's browser tabs (SPEC §58). Present ONLY where the feature is on
 *  (a host, the flag, the native handler): a page feature-detects on it. */
export interface WorkspaceBrowserApi {
  /** A `/browser` page in tab frame `win` shows web view `port.id`. */
  attach(win: Window, port: BrowserPort): void;
  /** …and no longer (its unmount, its `pagehide`). */
  detach(win: Window, id: string): void;
  /** A command for that page's own view (attached views only). */
  send(id: string, cmd: BrowserCommand): void;
  /** A new browser tab on an http(s) url (a tab already on exactly that url
   *  in that profile is shown instead). `profile`: the profile it opens in
   *  (D1741); none, the last used. */
  open(url: string, opts?: { profile?: string | null }): void;
  /** Open an http(s) url in the default browser. */
  external(url: string): void;
  /** Did native say it keeps profiles apart (its hello, D1741)? Null: it has
   *  not said (an older native, or no hello yet). */
  profilesNative?(): boolean | null;
  /** Does native answer a `pick` (its hello, BT-13)? False: a comment round
   *  on a tab's picture makes only spots. */
  pickNative?(): boolean;
  /** Where the page of a view is STREAMED into its slot (a Chrome-backed
   *  tab, D1812), its stream now, null while there is none yet; undefined
   *  where a native view covers the slot instead. */
  stream?(id: string): ChromeStreamAt | null | undefined;
  /** What the tab host can do (its hello, D1810); the server's word until it
   *  has said. Read it through `useBrowserGates`. */
  caps?(): BrowserCaps;
  /** Close every browser tab of this window in `profile` (a deleted one;
   *  a tab naming no profile is `defaultId`'s). */
  closeProfileTabs?(profile: string, defaultId: string | null): void;
  /** Close those tabs, then delete `profile` on the server, from the
   *  window's own document (the asking page may be one of the tabs). */
  deleteProfile?(profile: string, defaultId: string | null): Promise<void>;
}

/** Fired on a `/browser` page's window when native's hello said whether it
 *  keeps profiles apart (`profilesNative`). */
export const BROWSER_PROFILES_NATIVE_EVENT = "fused:browser-profiles-native";

/** Fired on a window — the host's own and each of its tab frames' — when
 *  native's hello said what the tab host can do (`caps`, D1810). */
export const BROWSER_CAPS_EVENT = "fused:browser-caps";

export interface WorkspaceHostApi {
  /** Open a same-origin page by the open rules (shell/workspace
   *  workspace-lib `planOpen`); a foreign origin opens outside the app. */
  openPage(url: string, opts?: { newTab?: boolean }): void;
  /** Open `url` where it belongs (workspace-lib `classifyNav`): the right
   *  panel for a chat door, else a page by the open rules (the Tasks and the
   *  Bots page each a tab of its own, WS-49, WS-50). */
  openHref?(url: string, opts?: { newTab?: boolean; from?: Window }): void;
  /** Open an IN-APP PAGE as a NEW TAB (§56 WS-51): a chat door in the panel
   *  (WS-15), every other page by the open rules with `newTab`. False when
   *  `url` is no in-app page (another origin, `/api/…`): the caller keeps its
   *  own way of opening it. */
  openInNewTab?(url: string): boolean;
  /** The PANEL'S NEXT CHANGE rides on the history step a tab open just made
   *  (a rail chat's place tab, then its chat: claude-rail place-tab): one
   *  step, so Back takes both — the left tab first, then the panel — never
   *  the panel alone. Spent by that change, or gone in a moment. */
  joinNextRight?(): void;
  /** Show `view` (an encoded `_right`, null = closed) in the right panel. */
  openRight?(view: string | null, opts?: { replace?: boolean }): void;
  /** A hop a FRAME is about to make: true when the host took it (the right
   *  panel's; a hop to ANOTHER page, opened as a new tab or the tab already
   *  on that address, D1585; a page another tab already shows — `win`, the
   *  frame's own window, says which tab asks — or, from the panel, a page for
   *  the left); false to let the frame push it itself (a hop on its own page:
   *  a param, a mode, a subfolder). `hint`: what the hop's call says of
   *  itself (`replace`, `stay`). */
  takeHop?(url: string, role: WsRole, win?: Window, hint?: { replace?: boolean; stay?: boolean }): boolean;
  /** A MODE SWITCH tab `win` is about to make in place, asked BEFORE it is
   *  made (§56 WS-46): `url` is the tab's URL after it, `defaultMode` what an
   *  absent `_mode` means there. True when another tab already shows that
   *  page: the host showed it — switched to the picked mode when it shows
   *  another, by that tab's own switch — and the asking tab stays exactly as
   *  it is. False: switch in place. `dry`: only ask. `settle`: the asking
   *  tab's `_mode` names a mode its page does not offer, and the URL without
   *  it is another tab's page — the asking tab closes, the other is shown
   *  (shell/workspace mode-switch-host). */
  takeModeSwitch?(win: Window, url: string, defaultMode: string, how?: "dry" | "settle"): boolean;
  /** Focus the open canvas catalog and retire the requesting editor tab. */
  returnToCatalog?(win: Window): boolean;
  /** A tab frame's arrival URL naming a chat door (`_side=claude`,
   *  `_mode=claude`, a canvas task's `session_id`): the host opens that chat
   *  on the right when `win` is the shown tab, and answers the URL the tab
   *  should keep (or null: keep it as is) — an old link's `_side=git` kept as
   *  `_mode=git`, the page's Git mode. */
  adoptArrival?(win: Window, url: string): string | null;
  /** The rail a page in a tab would draw (null when it goes). */
  publishPlace?(win: Window, info: WsPublishedPlace | null): void;
  /** The bare `/` in a tab: the panel's chat composer takes the keyboard,
   *  when a chat shows there. True when it did. */
  focusPanelChat?(): boolean;
  /** `from` just saved the bookmarks: every other document of this window
   *  (the host's sidebar, the other tabs' ★) re-reads them now. */
  bookmarksWritten?(from: Window): void;
  /** A tab's own armed bookmark changed (platform/lib/bookmarks, §56 WS-38;
   *  null: it let go), while this tab is the one on screen. */
  tabArmed?(win: Window, arm: { id: string; url: string } | null): void;
  /** A staged ask ("Fix with AI", "Explain with AI"): the panel opens the
   *  Claude home of `file` and hands `prompt` to that one chat mount. */
  askClaude?(file: string, prompt: string, opts?: { backend?: string }): void;
  /** Is there a terminal drawer to run in, and open one (the host's store,
   *  `terminalDockStore`; plain data only). */
  canRunInTerminal?(): boolean;
  openTerminal?(req: { cwd?: string; command?: string; execute?: boolean }): void;
  /** A NEW TAB (WS-44): the strip's +, ⌘T — the + menu of kinds opens.
   *  True when it did (false: no host layout is mounted — the setup
   *  wizard owns the window — so ⌘T falls through). */
  newTab?(): boolean;
  /** ⌘W: close the shown tab — a pinned one on a second press, Home never.
   *  True when the strip took the press, on Home too while tabs stand (it
   *  does nothing then); false on Home alone, or with no host layout — ⌘W
   *  falls through to the window's own Close. */
  closeShownTab?(): boolean;
  /** ⌘⇧T: REOPEN THE NEWEST RECENTLY CLOSED tab or window (SPEC §56 WS-61) —
   *  a tab back into this window's strip, a window as a new window. True
   *  when the host took the press (false: no host layout is mounted). */
  reopenClosed?(): boolean;
  /** THE IN-APP SEARCH'S KEY (SPEC §57), pressed in a frame or the host's own
   *  chrome: `chord` is the press as plain data, `blocked` whether the asking
   *  document has a modal or an overlay up. True when it was the search's
   *  shortcut and the host toggled the window's search (the host matches it
   *  against the stored one: frames never read it); false to let it through.
   *  `from`: the element that had the keyboard where the key was pressed (in
   *  the frame, or a page nested in it) — a close gives it back there. */
  searchKey?(chord: SearchChord, blocked: boolean, from?: Element | null): boolean;
  /** Every open tab but `from`'s own, in strip order. */
  openTabs?(from: Window): WsOpenTab[];
  /** A new tab's "Switch to tab": tab `id` is shown and the new tab `from`
   *  closes, one history step. */
  switchToTab?(from: Window, id: string): void;
  /** A new tab's new chat: what the rail's + opens — the Claude home, in the
   *  panel, of the active tab's place (a new tab has none: the Fused folder). */
  openClaudeHome?(): void;
  /** Is a card of the window's rail up that a press into a frame closes
   *  (ClaudeRail `onCardPinned`)? A canvas tab asks before it hands its
   *  workbench frame the focus on a mere hover (§56 WS-47). */
  railCardPinned?(): boolean;
  /** The task chat the panel shows now (null: none — closed, another view,
   *  a Claude home). A tab hears it changed by `WS_PANEL_CHAT_EVENT`. */
  panelChat?(): WsPanelChat | null;
  /** Is the right panel open? A tab hears it changed by `WS_PANEL_OPEN_EVENT`. */
  panelOpen?(): boolean;
  /** A SUGGESTION PILL PRESSED ON A BROWSER TAB'S PAGE (D1784): the panel
   *  opens on the chat bound to tab `win` (its `chat=`) and the pill's prompt
   *  goes as that chat's next message — or, with no chat bound, as a new web
   *  chat's first, started on the tab. */
  runTabPill?(win: Window, prompt: string): void;
  /** A CHAT A CALL STARTED FOR BROWSER TAB `win` (D1791/D1792): the tab
   *  carries it from now on (its address's `chat=`, the server's web record). */
  bindTabChat?(win: Window, session: string): void;
  /** A CALL'S QUESTION ARRIVED OR WAS ANSWERED in browser tab `win` (D1793):
   *  while another tab is on screen, the strip marks it until it is shown. */
  tabAttention?(win: Window): void;
  /** "Open in chat" on a question card over tab `win` (D1791): the panel
   *  opens on chat `session`. */
  openTabChat?(win: Window, session: string): void;
  /** THE TASKS PAGE IN A TAB ASKS FOR A DIALOG OVER THE WHOLE WINDOW (§56
   *  WS-49): `req` is plain data (shell/tasks-tab-lib `TasksDialogRequest`),
   *  drawn by the host's document — a modal inside the tab's frame covers
   *  only the tab. The answer is the request's id (null: not taken, the page
   *  draws its own); the host says how it went on `win` with the tasks-tab-lib
   *  event. A new request replaces one still up. */
  tasksDialog?(win: Window, req: unknown): string | null;
  /** The tab let its request go (the question is moot): the host's dialog
   *  goes, unanswered. */
  closeTasksDialog?(win: Window, id: string): void;
  /** Browser tabs (SPEC §58), only where the feature is on. */
  browser?: WorkspaceBrowserApi;
}

/** What the mounted host registers: the API, plus what only the host's own
 *  chrome asks of it. */
export interface WorkspaceHostImpl extends WorkspaceHostApi {
  /** The ACTIVE tab's own URL (path+query) — the host's location minus `_tabs`
   *  and `_right`, and the right answer when the host sits on Home for a
   *  `/render` tab. */
  pageUrl(): string;
  /** The ACTIVE tab's own armed bookmark, as its document last said. */
  pageArm(): { id: string; url: string } | null;
  /** A native browser event (`onBrowserNativeEvent`), feature on only. */
  browserEvent?(e: BrowserNativeEvent): void;
}

/** On the host's row while the right panel's seam is dragged (WorkspacePanel): every tab frame is resized on every frame. */
export const WS_SEAM_DRAG_CLASS = "is-seam-drag";

/** Inside a tab frame: whether the host is resizing it by a seam drag right now. Work a page should not repeat per frame of
 *  a drag (a remote browser's viewport, seconds each) waits until this is false. */
export function hostSeamDragging(): boolean {
  try {
    return !!(window.frameElement as HTMLElement | null)?.closest("." + WS_SEAM_DRAG_CLASS);
  } catch {
    return false;
  }
}

let hostOn = false;
let impl: WorkspaceHostImpl | null = null;

/** Should this window be a workspace host? Top level and not an embed. */
export function shouldHostWorkspace(): boolean {
  if (IS_EMBED) return false;
  try {
    return typeof window !== "undefined" && window === window.top;
  } catch {
    return false;
  }
}

/** Mark this window as the host (main.tsx, once, before the first render). The
 *  global is a stable facade: the live implementation is registered by the
 *  host component while it is mounted (`registerWorkspaceImpl`), and while it
 *  is not (the setup wizard owns the window) a request is an ordinary hop. */
export function bootWorkspaceHost(fallback: (url: string) => void, opts?: { browser?: boolean }): void {
  hostOn = true;
  // Pages inside the frames keep their params to themselves: the host's URL
  // mirrors the ACTIVE tab, so it must be neither a place a frame writes its
  // params (boundary) nor one it reads globals from (opaque, runtime.js).
  window._fusedParamBoundary = true;
  window._fusedParamOpaque = true;
  // A class, not a `:has(.ws-row)` (a root :has restyles the whole document).
  document.documentElement.classList.add("ws-host");
  window._fusedWorkspace = {
    openPage: (url, opts) => (impl ? impl.openPage(url, opts) : fallback(url)),
    openHref: (url, opts) => (impl?.openHref ? impl.openHref(url, opts) : fallback(url)),
    openInNewTab: (url) => impl?.openInNewTab?.(url) ?? false,
    joinNextRight: () => impl?.joinNextRight?.(),
    openRight: (view, opts) => impl?.openRight?.(view, opts),
    takeHop: (url, role, win, hint) => impl?.takeHop?.(url, role, win, hint) ?? false,
    returnToCatalog: (win) => impl?.returnToCatalog?.(win) ?? false,
    takeModeSwitch: (win, url, defaultMode, how) => impl?.takeModeSwitch?.(win, url, defaultMode, how) ?? false,
    adoptArrival: (win, url) => impl?.adoptArrival?.(win, url) ?? null,
    publishPlace: (win, info) => impl?.publishPlace?.(win, info),
    focusPanelChat: () => impl?.focusPanelChat?.() ?? false,
    bookmarksWritten: (from) => impl?.bookmarksWritten?.(from),
    tabArmed: (win, arm) => impl?.tabArmed?.(win, arm),
    askClaude: (file, prompt, opts) => impl?.askClaude?.(file, prompt, opts),
    canRunInTerminal: () => impl?.canRunInTerminal?.() ?? false,
    openTerminal: (req) => impl?.openTerminal?.(req),
    newTab: () => impl?.newTab?.() ?? false,
    closeShownTab: () => impl?.closeShownTab?.() ?? false,
    reopenClosed: () => impl?.reopenClosed?.() ?? false,
    searchKey: (chord, blocked, from) => impl?.searchKey?.(chord, blocked, from) ?? false,
    openTabs: (from) => impl?.openTabs?.(from) ?? [],
    switchToTab: (from, id) => impl?.switchToTab?.(from, id),
    openClaudeHome: () => impl?.openClaudeHome?.(),
    railCardPinned: () => impl?.railCardPinned?.() ?? false,
    panelChat: () => impl?.panelChat?.() ?? null,
    panelOpen: () => impl?.panelOpen?.() ?? false,
    runTabPill: (win, prompt) => impl?.runTabPill?.(win, prompt),
    bindTabChat: (win, session) => impl?.bindTabChat?.(win, session),
    tabAttention: (win) => impl?.tabAttention?.(win),
    openTabChat: (win, session) => impl?.openTabChat?.(win, session),
    tasksDialog: (win, req) => impl?.tasksDialog?.(win, req) ?? null,
    closeTasksDialog: (win, id) => impl?.closeTasksDialog?.(win, id),
    // Browser tabs (SPEC §58) exist only where the feature is on: a page
    // reads their absence as "not here".
    ...(opts?.browser
      ? {
          browser: {
            attach: (win: Window, port: BrowserPort) => impl?.browser?.attach(win, port),
            detach: (win: Window, id: string) => impl?.browser?.detach(win, id),
            send: (id: string, cmd: BrowserCommand) => impl?.browser?.send(id, cmd),
            open: (url: string, o?: { profile?: string | null }) => whenHostReady((api) => api.browser?.open(url, o)),
            external: (url: string) => impl?.browser?.external(url),
            profilesNative: () => impl?.browser?.profilesNative?.() ?? null,
            pickNative: () => impl?.browser?.pickNative?.() ?? false,
            stream: (id: string) => impl?.browser?.stream?.(id),
            caps: () => hostCaps ?? serverBrowserCaps(),
            closeProfileTabs: (profile: string, defaultId: string | null) => impl?.browser?.closeProfileTabs?.(profile, defaultId),
            deleteProfile: (profile: string, defaultId: string | null) =>
              impl?.browser?.deleteProfile ? impl.browser.deleteProfile(profile, defaultId) : Promise.reject(new Error("No browser tabs here.")),
          },
        }
      : {}),
  };
}

/** Is THIS window a workspace host? */
export function isWorkspaceHost(): boolean {
  return hostOn;
}

// Opens asked for before the host's layout registered (`openPageWhenReady`,
// `onNativeWorkspaceOpen`), each run against the layout once it has.
let pendingOpens: ((api: WorkspaceHostImpl) => void)[] = [];

function whenHostReady(run: (api: WorkspaceHostImpl) => void): void {
  if (impl) run(impl);
  else pendingOpens.push(run);
}

/** IN THE HOST: open `url` by the open rules — now, or once the host's layout
 *  has registered (it has not on a fresh load until its first commit, nor
 *  while the setup wizard owns the window). For a request from OUTSIDE the
 *  page that must never fall back to an ordinary hop of the host's own
 *  address (the native bot tile, SPEC §56 WS-50: a push here would drop
 *  `_tabs` and `_right`). */
export function openPageWhenReady(url: string): void {
  whenHostReady((api) => api.openPage(url));
}

export function registerWorkspaceImpl(api: WorkspaceHostImpl | null): void {
  impl = api;
  if (!api || !pendingOpens.length) return;
  const runs = pendingOpens;
  pendingOpens = [];
  // After the registering effect has run to its end (its own first mirror).
  queueMicrotask(() => {
    for (const run of runs) whenHostReady(run);
  });
}

/** "The page this window shows", for chrome that compares against it (a
 *  bookmark's active check): the active tab's own URL in a host, the
 *  location everywhere else. */
export function currentPageUrl(): string {
  if (hostOn && impl) return impl.pageUrl();
  return location.pathname + location.search;
}

/** The armed bookmark of "the page this window shows", in a host: the active
 *  tab's own — the arm lives in that tab's document (§56 WS-38), and the host
 *  only mirrors what the tab says. Null anywhere else. */
export function currentPageArm(): { id: string; url: string } | null {
  return hostOn && impl ? impl.pageArm() : null;
}

/** From a tab: this document's armed bookmark changed. Nothing anywhere else
 *  (a panel frame's is no tab's: the host ignores it). */
export function announceTabArmed(arm: { id: string; url: string } | null): void {
  if (WS_ROLE === null || typeof window === "undefined") return;
  try {
    workspaceHost()?.tabArmed?.(window, arm ? { id: arm.id, url: arm.url } : null);
  } catch {
    /* host gone */
  }
}

/** The host that owns this window: its own facade in the host, the parent's in
 *  one of its frames, else null (a nested frame inside a tab asks its own
 *  parent, which is no host — only the host's direct frames talk to it). */
export function workspaceHost(): WorkspaceHostApi | null {
  if (typeof window === "undefined") return null;
  try {
    if (hostOn) return window._fusedWorkspace ?? null;
    if (WS_ROLE === null || window.parent === window) return null;
    return window.parent._fusedWorkspace ?? null;
  } catch {
    return null;
  }
}

function pathOf(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** What a hop's call says of itself, for the host's in-page rule (§56,
 *  D1585): the hop replaces this page's own entry (`replace`), and the page
 *  asks to keep it in its tab (`stay`: the canvas card's open transition). */
export function hopHintOf(call: NavCall | undefined): { replace?: boolean; stay?: boolean } {
  if (!call) return {};
  const hint: { replace?: boolean; stay?: boolean } = {};
  if (call.fn === "navigateUrl" && call.opts?.replace === true) hint.replace = true;
  if (call.fn === "navigateUrl" && call.opts?.stay === true) hint.stay = true;
  return hint;
}

/** In a FRAME: the hops this document must not make itself.
 *   - Another page is a new tab, or the tab already on that address (§56
 *     WS-5, D1585); only a hop on this page stays here. Home stays Home
 *     (WS-7): Home's frame never leaves `/home`. A query-only change stays.
 *   - The setup wizard is the whole window, never a tab: the host decides.
 *  Everything else falls through to the ordinary local push. */
export function installWorkspaceFrameSink(onboardingPath: string): void {
  if (WS_ROLE === null) return;
  const role = WS_ROLE;
  installNavSink((href, call) => {
    const host = workspaceHost();
    if (!host) return false;
    const path = pathOf(href);
    if (path === onboardingPath) {
      host.openPage(href);
      return true;
    }
    // THE RIGHT SIDE'S URLS ARE THE HOST'S (§56 WS-15): a chat door pressed in
    // a page opens in the panel, never in this tab — and from the panel, a
    // page opens on the left. The Tasks and the Bots page are tabs of their
    // own (WS-49, WS-50), and a page another tab already shows is that tab's
    // (WS-46). A hop to ANOTHER page is a new tab, or the tab already on that
    // address (D1585) — this one stays where it is, so its leave guard is
    // never asked; only a hop on this page (a param, a mode, a subfolder) is
    // ours. The host decides; false = ours.
    if (host.takeHop?.(href, role, window, hopHintOf(call))) return true;
    return false;
  });
}

/** ⌘K (the stored shortcut) TOGGLES THE WINDOW'S IN-APP SEARCH (SPEC §57) wherever
 *  the keyboard is in a workspace — the host's chrome or any of its frames,
 *  each listening for itself as ⌘T does, each handing the press to the host,
 *  which draws the one search over the whole window. A nested frame inside a
 *  tab (a template's page, an app's) is no frame of the host and hears
 *  neither key. Nothing outside a workspace. */
export function installWorkspaceSearchKey(): void {
  if (typeof document === "undefined" || (!hostOn && WS_ROLE === null)) return;
  if (hostOn) followSearchHotkey();
  // A frame taking the focus is the window coming back through a tab, where the
  // host's own `focus` never fires: the host re-reads the stored key then.
  else
    window.addEventListener("focus", () => {
      try {
        const host = window.parent as Window & typeof globalThis;
        host.dispatchEvent(new host.Event(SEARCH_REREAD_EVENT));
      } catch {
        /* host gone */
      }
    });
  installSearchKey((chord, blocked, from) => workspaceHost()?.searchKey?.(chord, blocked, from) === true);
}

/** ⌘T OPENS THE NEW TAB MENU (WS-44) wherever the keyboard is in a workspace — the
 *  host's own chrome or any of its frames, each its own document, so each
 *  listens for itself (main.tsx, once, after the host is booted). Capture,
 *  so a page's own key handling cannot swallow it. Nothing outside a
 *  workspace: ⌘T stays whatever it was. */
export function installWorkspaceNewTabKey(): void {
  if (typeof document === "undefined" || (!hostOn && WS_ROLE === null)) return;
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || e.repeat || e.shiftKey || e.altKey || !isMod(e) || e.key.toLowerCase() !== "t") return;
      // Taken only when the menu opened: with no host layout mounted (the setup
      // wizard owns the window) the chord falls through untouched.
      if (workspaceHost()?.newTab?.() !== true) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

/** ⌘W CLOSES THE SHOWN TAB (owner, 2026-12-02; Chrome's) wherever the keyboard
 *  is in a workspace — the host's chrome or any frame, each listening for
 *  itself, in capture, as ⌘T does. A pinned tab asks for a second press; on
 *  Home (it never closes) the press is swallowed while the strip has tabs,
 *  and only on Home alone, or with no host layout, does the chord fall
 *  through untouched, to the window's own Close. Nothing outside a
 *  workspace. */
export function installWorkspaceCloseTabKey(): void {
  if (typeof document === "undefined" || (!hostOn && WS_ROLE === null)) return;
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || e.repeat || e.shiftKey || e.altKey || !isMod(e) || e.key.toLowerCase() !== "w") return;
      // A terminal's own Ctrl+W (delete the word before the cursor, off Mac)
      // stays the terminal's.
      if (!e.metaKey && e.target instanceof Element && e.target.closest(".xterm")) return;
      if (workspaceHost()?.closeShownTab?.() !== true) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

/** IS THIS PRESS ⌘⇧T (SPEC §56 WS-61; D1720: Chrome's key, owner
 *  2026-12-19 — Window → Tasks moved to ⌥⇧T)? Read off the PHYSICAL key, as
 *  ⌘T is, so a keyboard layout without T where QWERTY has it still reopens. */
export function isReopenChord(e: { code: string; altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }): boolean {
  return e.code === "KeyT" && e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey;
}

/** ⌘⇧T REOPENS THE NEWEST CLOSED TAB OR WINDOW wherever the keyboard is in a
 *  workspace — the host's chrome or any frame, each listening for itself, in
 *  capture, as ⌘W does. Taken (and so never typed, and never the native
 *  menu's too — a key the page took never reaches the app's menu) only when
 *  the host took it. Nothing outside a workspace. */
export function installWorkspaceReopenKey(): void {
  if (typeof document === "undefined" || (!hostOn && WS_ROLE === null)) return;
  document.addEventListener(
    "keydown",
    (e) => {
      // A press another listener already took (the in-app search set to
      // ⌘⇧T in Settings › Keyboard) is not also a reopen.
      if (e.isComposing || e.repeat || e.defaultPrevented || !isReopenChord(e)) return;
      if (workspaceHost()?.reopenClosed?.() !== true) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

/** From a page in a TAB: its mode switch onto `url` (the URL after it), asked
 *  of the host before it is made (`takeModeSwitch`). True: another tab shows
 *  that page and the host showed it — leave this tab exactly as it is.
 *  False anywhere else (no tab frame, no host), so the switch goes on. */
export function takeWorkspaceModeSwitch(url: string, defaultMode: string, how?: "dry" | "settle"): boolean {
  if (WS_ROLE !== "tab") return false;
  try {
    return workspaceHost()?.takeModeSwitch?.(window, url, defaultMode, how) === true;
  } catch {
    return false;
  }
}

/** A TAB FRAME BOOTING ON A CHAT DOOR (§56 WS-25): a task's link, a pasted
 *  address (`?_side=claude&session_id=…`, `?_mode=claude`, a canvas page's
 *  `?session_id=…`) names a chat this page does not draw in a workspace. The
 *  host shows it on the right (when this tab is the shown one) and the tab
 *  keeps its URL without it; an old link's `?_side=git` becomes the page's own
 *  `?_mode=git`. Called once by main.tsx, before the first render. */
export function adoptWorkspaceArrival(): void {
  if (WS_ROLE !== "tab") return;
  const host = workspaceHost();
  if (!host?.adoptArrival) return;
  try {
    const here = location.pathname + location.search;
    const keep = host.adoptArrival(window, here);
    if (keep !== null && keep !== here) history.replaceState(history.state, "", keep + location.hash);
  } catch {
    /* the host went away under us: the page shows what its URL says */
  }
}

/** IN A TAB: the task chat the host's panel shows, followed (null outside a
 *  tab, or with `on` false). Copied out of the host's realm. */
export function usePanelChat(on: boolean): WsPanelChat | null {
  const read = (): WsPanelChat | null => {
    if (!on || WS_ROLE !== "tab") return null;
    try {
      const c = workspaceHost()?.panelChat?.() ?? null;
      return c ? { sessionId: typeof c.sessionId === "string" ? c.sessionId : null, queued: typeof c.queued === "string" ? c.queued : null } : null;
    } catch {
      return null;
    }
  };
  const [chat, setChat] = useState<WsPanelChat | null>(read);
  useEffect(() => {
    if (!on || WS_ROLE !== "tab" || typeof window === "undefined") return;
    const sync = () => {
      const next = read();
      setChat((was) => (was?.sessionId === next?.sessionId && was?.queued === next?.queued ? was : next));
    };
    sync();
    window.addEventListener(WS_PANEL_CHAT_EVENT, sync);
    return () => window.removeEventListener(WS_PANEL_CHAT_EVENT, sync);
    // `read` closes over `on` alone.
  }, [on]);
  return chat;
}

/** IN A TAB: is the host's right panel open (false outside a tab, or with
 *  `on` false)? Followed by `WS_PANEL_OPEN_EVENT` (D1784). */
export function usePanelOpen(on: boolean): boolean {
  const read = (): boolean => {
    if (!on || WS_ROLE !== "tab") return false;
    try {
      return workspaceHost()?.panelOpen?.() === true;
    } catch {
      return false;
    }
  };
  const [open, setOpen] = useState<boolean>(read);
  useEffect(() => {
    if (!on || WS_ROLE !== "tab" || typeof window === "undefined") return;
    const sync = () => setOpen(read());
    sync();
    window.addEventListener(WS_PANEL_OPEN_EVENT, sync);
    return () => window.removeEventListener(WS_PANEL_OPEN_EVENT, sync);
    // `read` closes over `on` alone.
  }, [on]);
  return open;
}

/** A page in a tab frame: say what its rail would show (null on unmount).
 *  No-op anywhere else. */
export function publishWorkspacePlace(info: WsPublishedPlace | null): void {
  if (WS_ROLE !== "tab") return;
  try {
    workspaceHost()?.publishPlace?.(window, info);
  } catch {
    /* host gone */
  }
}

/** A page's rail, said to the host while it is mounted in a tab (WS-20):
 *  again whenever what it says changes (compared as data), withdrawn on
 *  unmount. One document can mount two publishers (the app page's Files tab
 *  holds a folder listing): the higher `rank` speaks, the later on a tie.
 *  Nothing anywhere else. */
const publishers: { token: object; rank: number; info: WsPublishedPlace | null }[] = [];
function flushPublishers(): void {
  let top: (typeof publishers)[number] | null = null;
  for (const p of publishers) if (p.info && (!top || p.rank >= top.rank)) top = p;
  publishWorkspacePlace(top?.info ?? null);
}
export function useWorkspacePlace(info: WsPublishedPlace | null, rank = 0): void {
  const inTab = WS_ROLE === "tab";
  const json = inTab ? JSON.stringify(info) : "";
  const token = useRef({}).current;
  useEffect(() => {
    if (!json) return;
    let entry = publishers.find((p) => p.token === token);
    if (!entry) {
      entry = { token, rank, info: null };
      publishers.push(entry);
    }
    entry.info = JSON.parse(json) as WsPublishedPlace | null;
    flushPublishers();
  }, [json, token, rank]);
  useEffect(() => {
    if (!inTab) return;
    return () => {
      const i = publishers.findIndex((p) => p.token === token);
      if (i !== -1) publishers.splice(i, 1);
      flushPublishers();
    };
  }, [inTab, token]);
}

// ---- what a tab's page still owes when its tab closes (§56 WS-46) -----------
//
// Closing a tab removes its frame, and the document dies with everything it
// had queued (a canvas page's relays of the workbench's edits to the clone).
// A page that holds such work says so here; the host asks the frame before it
// drops it and keeps it, hidden, until the work has settled or a short wait
// ran out. No question is put to anyone, and nothing happens outside a tab.

/** The work owed now — a promise that settles when it is done — or null. */
export type CloseHold = () => Promise<unknown> | null;

const closeHolds = new Set<CloseHold>();

/** What `holds` owe now: null when none owes anything, else a promise that
 *  settles (never rejects) once every one of them has. A hold that throws
 *  owes nothing. */
export function owedNow(holds: Iterable<CloseHold>): Promise<void> | null {
  const owed: Promise<unknown>[] = [];
  for (const hold of holds) {
    try {
      const work = hold();
      if (work) owed.push(work);
    } catch {
      /* a broken hold must not keep a tab */
    }
  }
  return owed.length ? Promise.allSettled(owed).then(() => undefined) : null;
}

/** A page in a tab: ask `hold` before this tab's frame is dropped. Returns
 *  the release. */
export function holdTabClose(hold: CloseHold): () => void {
  if (WS_ROLE !== "tab" || typeof window === "undefined") return () => {};
  closeHolds.add(hold);
  window._fusedCloseHold = () => owedNow(closeHolds);
  return () => {
    closeHolds.delete(hold);
  };
}

/** The host: what the page in `win` (a tab's frame) still owes, or null. */
export function tabCloseHold(win: Window | null | undefined): Promise<void> | null {
  try {
    return win?._fusedCloseHold?.() ?? null;
  } catch {
    return null;
  }
}

/** The modifier and button state of a click or a key press. */
export interface OpenGesture {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  /** A click's button; a key press has none. */
  button?: number;
}

/** The gesture that opens a NEW TAB of the workspace host (SPEC §56 WS-5,
 *  WS-45): Shift alone, with the primary button for a click. Cmd/Ctrl, Alt and
 *  the middle button stay the browser's (or the native shell's). */
export function isNewTabShift(e: OpenGesture): boolean {
  return e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.button === undefined || e.button === 0);
}

/** The host a gesture opens a new tab in: `host` for a Shift-new-tab gesture,
 *  else null — no host (an embed window, the phone page) or another gesture — and
 *  the caller takes its own path, unchanged. Call with `workspaceHost()`. */
export function newTabHost(e: OpenGesture, host: WorkspaceHostApi | null): WorkspaceHostApi | null {
  return host && isNewTabShift(e) ? host : null;
}

/** From a page in a tab: open `href` where the host puts it (a chat door
 *  lands in the right panel; every page on the left). False outside a
 *  workspace. */
export function openInWorkspace(href: string): boolean {
  if (WS_ROLE === null) return false;
  const host = workspaceHost();
  if (!host?.openHref) return false;
  host.openHref(href, { from: window });
  return true;
}

/** From a page in a workspace (the host or one of its frames): open the local
 *  file `fsPath` as a NEW tab (`newTab`: a plain open would navigate the active
 *  tab away from the page the user is on; the host still activates a tab that
 *  already shows the file). False outside a workspace, or when the host cannot
 *  take it: the caller keeps its own way of showing the file. */
export function openFileInWorkspaceTab(fsPath: string): boolean {
  const host = workspaceHost();
  if (!host?.openHref) return false;
  try {
    host.openHref(viewUrlForFsPath(fsPath), { newTab: true });
    return true;
  } catch {
    return false;
  }
}

/** The workspace host of this window's TOP document, from any depth: the
 *  host's own facade, else the top's — from one of its frames or a document
 *  nested inside one (an embed preview, a page's own iframe). Null when the
 *  top is no host (an embed window, the phone page) or not ours to read. A NEW TAB is
 *  the window's whichever document asks for it; a page's own hop is not
 *  (`workspaceHost`, the host's direct frames only). */
export function topWorkspaceHost(): WorkspaceHostApi | null {
  if (typeof window === "undefined") return null;
  try {
    if (hostOn) return window._fusedWorkspace ?? null;
    const top = window.top;
    if (!top || top === window) return null;
    return top._fusedWorkspace ?? null;
  } catch {
    return null;
  }
}

/** OPEN `url` IN A NEW TAB (§56 WS-51), what every "Open in new tab" and
 *  new-window door asks first: in a workspace, an in-app page opens as a tab
 *  of the host (a chat door in its panel) and the answer is true; anywhere
 *  else — no host (an embed window), another origin, `/api/…` — false, and the
 *  caller keeps its own `window.open`. Resolved against THIS document, so a
 *  relative url means what it means here. */
export function openInNewTab(url: string): boolean {
  const host = topWorkspaceHost();
  if (!host?.openInNewTab) return false;
  let abs = String(url);
  try {
    abs = new URL(abs, location.href).href;
  } catch {
    /* the host refuses what it cannot read */
  }
  try {
    return host.openInNewTab(abs) === true;
  } catch {
    return false;
  }
}

/** A ROW THAT HANDLES ITS OWN CLICK (a sidebar row, a link that navigates in
 *  place) asks this first, with the page its click would open: a ⌘-click
 *  (Ctrl off macOS; `isNewTabModClick`) in a workspace opens that page as a
 *  new tab of the host and the click is taken (`preventDefault`, true). False
 *  for every other click and everywhere outside a workspace: the row does
 *  what it always did (§56 WS-51). */
export function takeNewTabClick(
  e: NewTabClickGesture & { preventDefault(): void },
  url: string,
  mac: boolean = isMac,
): boolean {
  if (!isNewTabModClick(e, mac) || !topWorkspaceHost()) return false;
  if (!openInNewTab(url)) return false;
  e.preventDefault();
  return true;
}

/** The event the native shell dispatches on a host window's top document
 *  (fused_render `window_policy.host_open_script`, §56 WS-52): `{ url }`
 *  opens that in-app page as a new tab, `{ url: null }` opens the new tab
 *  menu (File → New Tab). The host marks it handled (`preventDefault`);
 *  unheard (no host here after all), the script hands it back to the native
 *  side, which opens a window as before. */
export const WS_NATIVE_OPEN_EVENT = "fused:ws-native-open";

/** The native side's message channel for this (`window.webkit.messageHandlers.<name>`). */
export const WS_NATIVE_HANDLER = "fusedWorkspace";

/** The event the native shell dispatches on a host window's top document for
 *  File → Reopen Closed Tab (fused_render `window_policy.host_reopen_script`,
 *  §56 WS-61). The host marks it handled; unheard, the script hands it back
 *  (`reopen`) and the native side reopens the newest entry as a window. */
export const WS_NATIVE_REOPEN_EVENT = "fused:ws-native-reopen";

/** The host's `WS_NATIVE_REOPEN_EVENT` listener (main.tsx, from boot on).
 *  Taken only once the layout is up; before that it is left unheard, so the
 *  native side reopens the entry as a window (`host_reopen_script`) instead
 *  of the press waiting on a layout that may never come. */
export function onNativeWorkspaceReopen(e: Event): void {
  const api = impl;
  if (!api?.reopenClosed) return;
  e.preventDefault();
  api.reopenClosed();
}

function nativeHandler(): { postMessage(m: string): void } | null {
  if (!IS_NATIVE_WINDOW) return null;
  try {
    const w = window as unknown as {
      webkit?: { messageHandlers?: Record<string, { postMessage(m: string): void } | undefined> };
    };
    return w.webkit?.messageHandlers?.[WS_NATIVE_HANDLER] ?? null;
  } catch {
    return null;
  }
}

/** REOPEN A CLOSED WINDOW on its host path (its whole strip, WS-61): in the
 *  desktop app a new native window (`window:<path>`); in a browser a new
 *  browser tab or window on it. `path` is a same-origin path. */
export function openClosedWindow(path: string): void {
  if (!path.startsWith("/") || path.startsWith("//")) return;
  const handler = nativeHandler();
  if (handler) {
    try {
      handler.postMessage("window:" + path);
      return;
    } catch {
      /* no native channel after all: the browser's way */
    }
  }
  window.open(path, "_blank", "noopener");
}

/** The host's `WS_NATIVE_OPEN_EVENT` listener (main.tsx, from boot on, so
 *  an open sent while the layout mounts is kept, never a hop of the host's
 *  own address): run now, or once the layout has registered. */
export function onNativeWorkspaceOpen(e: Event): void {
  const detail = (e as CustomEvent<{ url?: unknown } | null>).detail;
  const url = detail && typeof detail.url === "string" ? detail.url : null;
  e.preventDefault();
  whenHostReady((api) => {
    if (url === null) api.newTab?.();
    else if (!api.openInNewTab?.(url)) api.openPage(url, { newTab: true });
  });
}

// What native's last hello said this window's tab host can do (D1810). Kept
// here, not in the host's layout: that can come after the hello, or again.
// Null until it says: the server's word stands in (a window with the handler).
let hostCaps: BrowserCaps | null = null;

/** The hello's capabilities, told to this document and to every frame in it. */
function noteBrowserCaps(caps: BrowserCaps): void {
  hostCaps = caps;
  window.dispatchEvent(new Event(BROWSER_CAPS_EVENT));
  for (let i = 0; i < window.length; i++) {
    try {
      const w = window[i] as Window & typeof globalThis;
      w.dispatchEvent(new w.Event(BROWSER_CAPS_EVENT));
    } catch {
      /* another origin's frame, or one going away: it reads them itself */
    }
  }
}

/** The host's `BROWSER_NATIVE_EVENT` listener (main.tsx, from boot on, feature
 *  on only): an event that arrives while the layout mounts waits for it, as
 *  a native open does — a `key` event must still be answered. */
export function onBrowserNativeEvent(e: Event): void {
  const detail = parseBrowserNativeEvent((e as CustomEvent<unknown>).detail);
  if (!detail) return;
  if (detail.type === "hello") noteBrowserCaps(detail.caps);
  whenHostReady((api) => api.browserEvent?.(detail));
}

/** Tell the native window what its TOP document is (main.tsx, once the
 *  config decided): a workspace host or a page. The native side sends its
 *  new-window opens to a host as tabs (§56 WS-52) and needs to know which
 *  windows are hosts — decided at boot, so the preference alone cannot say.
 *  Nothing in a frame, nor outside the desktop app. */
export function announceWorkspaceRole(host: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (window.parent !== window) return;
    const w = window as unknown as {
      webkit?: { messageHandlers?: Record<string, { postMessage(m: string): void } | undefined> };
    };
    w.webkit?.messageHandlers?.[WS_NATIVE_HANDLER]?.postMessage(host ? "host" : "page");
  } catch {
    /* not the desktop app */
  }
}

/** A TOP-LEVEL EMBED LEAVES FOR A PAGE (a `.fused` install page's "Open in
 *  explorer", a bot file's "Open bot"): the embed prefix is fixed per
 *  document, so the page is a new document. In one of the desktop app's
 *  windows the native side decides where (`tab:` on `WS_NATIVE_HANDLER`): a
 *  tab of the front host window when there is one — this window stays as it
 *  is, rather than turning into a second tabbed window — else this window
 *  loads it, as the Edit button does. Anywhere else (a browser tab) this
 *  document loads it. `href` is a same-origin path. */
export function leaveTopEmbed(href: string): void {
  if (IS_NATIVE_WINDOW) {
    try {
      const w = window as unknown as {
        webkit?: { messageHandlers?: Record<string, { postMessage(m: string): void } | undefined> };
      };
      const handler = w.webkit?.messageHandlers?.[WS_NATIVE_HANDLER];
      if (handler) {
        const u = new URL(href, location.href);
        handler.postMessage("tab:" + u.pathname + u.search + u.hash);
        return;
      }
    } catch {
      /* no native channel: load it here */
    }
  }
  location.assign(href);
}

/** Test seam: forget the host mark `bootWorkspaceHost` set. */
export function resetWorkspaceHostForTests(): void {
  hostOn = false;
  impl = null;
  pendingOpens = [];
  hostCaps = null;
  if (typeof window !== "undefined") delete window._fusedWorkspace;
}

/** A staged ask, in a workspace (the host or one of its frames): the panel's
 *  chat takes it (§56 WS-36). False outside one, or with no host to take it:
 *  the caller stages it the ordinary way. */
export function askInWorkspace(file: string, prompt: string, backend?: string): boolean {
  if (!hostOn && WS_ROLE === null) return false;
  const host = workspaceHost();
  if (!host?.askClaude || !file) return false;
  try {
    host.askClaude(file, prompt, backend ? { backend } : undefined);
    return true;
  } catch {
    return false;
  }
}

// ---- bookmarks, across the window's documents -------------------------------
//
// Each document keeps its own copy of the bookmarks (platform/lib/bookmarks:
// an in-memory mirror, re-read every 30 s). In a workspace the sidebar and
// every tab are separate documents of ONE window: a ★ pressed in a tab left
// the sidebar's Favourites stale until that poll, and a save made from a stale
// copy could drop the other's change. So a save is announced, and every other
// document re-reads at once.

/** The event a document hears when another one of this window saved. */
export const WS_BOOKMARKS_EVENT = "fused:ws-bookmarks";

/** This document just saved the bookmarks (bookmarks.ts `commit`). Nothing
 *  outside a workspace. */
export function announceBookmarksWritten(): void {
  if (typeof window === "undefined") return;
  try {
    workspaceHost()?.bookmarksWritten?.(window);
  } catch {
    /* a host that went away mid-call */
  }
}

/** Run `refresh` when another document of this window saved the bookmarks. */
export function onWorkspaceBookmarks(refresh: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(WS_BOOKMARKS_EVENT, refresh);
  return () => window.removeEventListener(WS_BOOKMARKS_EVENT, refresh);
}
