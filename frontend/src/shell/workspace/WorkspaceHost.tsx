// THE WORKSPACE HOST (D1514, SPEC §56): the
// window's page column becomes a strip of tabs over a stack of frames, one per
// tab, each a NORMAL page of this shell (its own page chrome, none of the
// window's — router.ts NO_SHELL_CHROME). Home is tab 0, pinned, and never
// closes, moves or unpins: the strip's first tab, fixed (owner, 2026-12-04;
// it was not drawn from 2026-12-03, D1575), and the Fused icon on the left
// sidebar too. Every other tab closes, the last one too (that lands on
// Home). The explorer's Tab mode
// (apps/explorer/Tabs.tsx) is the precedent, and its frame rules hold here by
// name:
//
//   TM-3  the host is a param boundary — and opaque (runtime.js) — marked at
//         boot (workspace-bridge), before any frame exists.
//   TM-5  a frame mounts on first activation and is kept alive (hidden, still
//         laid out: FRAME_HIDDEN_STYLE) after; frames render as a flat keyed
//         list in MOUNT order that only
//         appends or removes, so React never moves (= reloads) one. `src` is
//         set once and never written by React again.
//   TM-7  the URL mirror writes only on an actual change.
//
// THE HOST'S URL IS THE STRIP (workspace-lib): the active tab's own URL plus
// `_tabs=` naming every tab, and an opaque `_right=` carried through. Every
// open / switch / close is a history entry carrying `{wsActive, wsIds}`; a
// popstate reconciles in place and never remounts this component (App
// renders it unkeyed for exactly that reason).
//
// State lives in a ref, because the bridge's `openPage` is synchronous and
// reads it; a version counter is the re-render.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  confirmLeave,
  draftWouldHold,
  installNavSink,
  leaveWouldAsk,
  NAV_EVENT,
  NAV_SETTLED_EVENT,
  NAVIGATE_URL_EVENT,
  navigateUrl,
  type NavCall,
  type NavDetail,
  urlForFsPath,
  VIEW_PREFIX,
} from "@platform/lib/router";
import { attachEmbedUrlChange, detachEmbedUrlChange, type UrlChangeHook } from "@platform/lib/layout-codec";
import { TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import {
  openClosedWindow,
  registerWorkspaceImpl,
  tabCloseHold,
  WS_ARM_BOOKMARK_EVENT,
  WS_BOOKMARKS_EVENT,
  WS_PANEL_CHAT_EVENT,
  WS_PANEL_OPEN_EVENT,
  WS_SELECT_NODE_EVENT,
  WS_SEAM_DRAG_CLASS,
  type WsPublishedPlace,
} from "@platform/lib/workspace-bridge";
import type { WsRole } from "@platform/lib/router";
import { isAlwaysModalHref, isSettingsModalHref, openSettingsModal } from "@platform/lib/settings-modal";
import { focusAnyChatComposer, writeBoxText, type NewTaskHere } from "@platform/lib/chat-focus";
import { pendingEntryId } from "@platform/lib/queue";
import { draftVersion, taskDraftKey, type TaskDraftForm } from "@platform/lib/drafts";
import { handHeldDraft } from "@platform/lib/held-draft-handoff";
import { popClosed, pushClosedTab, type Task, type TaskPulseTask } from "@platform/lib/api";
import { changeSharedPins, onSharedPins, pinSpellingsOf, sharedPins, type PinsHow } from "./shared-pins";
import { displayName } from "@platform/lib/flavor";
import { notifyArmedChanged, useFavicon } from "@platform/lib/hooks";
import type { WsOpenTab } from "@platform/lib/workspace-bridge";
import type { Config, CurrentAppEntry } from "@platform/lib/api";
import { ClaudeRail, type NewTaskSeed } from "@shell/claude-rail/ClaudeRail";
import { returnToCatalog, showOnMode, takeModeSwitch as takeModeSwitchOf, type ModeSwitchHost } from "./mode-switch-host";
import NewTabMenu from "./NewTabMenu";
import InAppSearch from "@shell/search/InAppSearch";
import { closeSearch, isSearchOpen, openSearch } from "@shell/search/search-store";
import type { LauncherRow } from "../../launcher/launcher-lib";
import { chordMatches, modalUpIn, searchBlockedIn, searchHotkey, type SearchChord } from "@platform/lib/search-key";
import { ConfirmDialog } from "@apps/explorer/FsDialogs";
import { OVERLAY_EXIT_MS } from "@platform/lib/exit-animation";
import { TasksDialogHost } from "./TasksDialogHost";
import { TasksDialogDesk, type DeskTell } from "./tasks-dialog-desk";
import { TASKS_PATH, WS_TASKS_DIALOG_EVENT, isTasksUrl, type TasksDialogAnswer } from "@shell/tasks-tab-lib";
import { isBotsPath } from "@apps/bots/routes";
import { nodeName, placeRoot, placeTabHref, railTabKey, webChatHref, type RailPlace } from "@shell/claude-rail/claude-rail-lib";
import { botsTabsOf, type BotsTabs } from "@shell/claude-rail/rail-inbox";
import { panelTakesDraft, type RailPanel, type RailPanelShows } from "@shell/claude-rail/rail-panel";
import { PanelHomeContext, primePaneNoun, type AnnPage, type PanelHome } from "@apps/claude";
import { useHomeFollow } from "./home-follow";
import { readListing, readTasksRows, subscribeListing, useTasksPulseRows } from "@shell/tasksPulse";
import { taskChatDoor, taskChatTarget, taskHref } from "@shell/tasks-lib";
import { folderHref } from "@shell/schedule-lib";
import { railMenuTasks } from "@shell/claude-rail/rail-menu-tasks";
import { WorkspacePanel } from "./WorkspacePanel";
import { useTasksLeft } from "@platform/lib/tasks-left-flag";
import { railSeatCount, useRailSeat, useRailTopSeat } from "@platform/lib/rail-seat";
import type { PanelParamsHost } from "./panel-params";
import { heldQuery, holdQuery, NO_SEATS, stepSeats, type ChatSeats, type SeatHow } from "./panel-chats";
import type { PanelAsk } from "./WorkspacePanel";
import { canRunInTerminal, openTerminal } from "@platform/lib/terminalDockStore";
import { noteAskBackend } from "@platform/lib/pending-claude-ask";
import { takeArmedHandoff, type ArmedBookmark } from "@platform/lib/bookmarks";
import { dismissPopup, notify } from "@platform/lib/notifications";
import { ONBOARDING_PATH } from "@shell/onboarding/state";
import TabStrip from "./TabStrip";
import { browserTabsActive } from "@platform/lib/browser-native";
import { defaultProfileId, profileById, profilesOn, refreshProfiles } from "@platform/lib/browser-profiles";
import { isSiteFile, siteOfPath, type WebTabStart } from "@platform/lib/web-chat";
import { noteSiteOpened } from "@apps/explorer/lib/browser-rows";
import { attachBrowserChat } from "@platform/lib/api";
import { stagePillFollowUp } from "@platform/lib/pill-run";
import { useWebSites } from "./browser/use-web-sites";
import { browserPageUrl, chatOf, isStartPage, keptOf, profileOf, runningChats, webUrlOf } from "./browser/browser-lib";
import { historyProfileOf } from "./browser/history-lib";
import { BrowserHostController } from "./browser/browser-host";
import { useListenOffered } from "./browser/ListenControl";
import type { PanelListen } from "./browser/ListenLive";
import { stampDeskOpen } from "./newtab-rows";
import { DESK_MEMO_KEY, currentApps, deskAppOfEntryUrl, parseDeskMemo, type CurrentApp } from "@shell/current-apps-lib";
import {
  adoptLegacyRight,
  legacyBotsDestination,
  oneOwnTabEach,
  buildHostUrl,
  clampReorder,
  type ClosedTab,
  classifyNav,
  isPinnableUrl,
  keepLiveOrder,
  MAX_SHARED_PINS,
  mergePins,
  moveItem,
  pinSpelling,
  planReopen,
  reconcilePins,
  survivorNear,
  deskOpenStamp,
  bootOpenStamp,
  closeAsk,
  navReplay,
  gitSideAsMode,
  encodeRight,
  blankChat,
  homeFollowsTab,
  HOME_URL,
  isBotsUrl,
  isHomeUrl,
  isNewTabUrl,
  isSpaUrl,
  landingReturn,
  neighborAfterClose,
  ownTabKind,
  normalizeOpenUrl,
  landPendingArms,
  liveTabArm,
  nextTabArm,
  reloadPendingArms,
  settlePendingArm,
  type HeldTabArm,
  type PendingArm,
  pageUrlOf,
  panelChatOf,
  parseHostUrl,
  adoptedRun,
  asRailPlace,
  webTabPlace,
  placeOfUrl,
  isBrowserUrl,
  parseRight,
  openMovesTab,
  planOpen,
  hopStaysInTab,
  showNavigates,
  type HopHint,
  readFrameLoc,
  annotatePageOf,
  findTabByPageKey,
  findTabByPlace,
  reportSeatNotes,
  shownSeatNotes,
  tabNoteCounts,
  type SeatNotes,
  markedFrameIn,
  shownTabFrame,
  FRAME_HIDDEN_STYLE,
  FRAME_HOLD_SETTLE_MS,
  FRAME_HOLD_STEP_MS,
  frameShown,
  framesToSync,
  holdFrameSize,
  releaseFrameSize,
  type FrameSize,
  rightSession,
  sameRight,
  pageIsKept,
  panelPinLanding,
  panelPinMigration,
  samePinnedPage,
  samePin,
  pinKey,
  sameTab,
  settledWithin,
  splitArrival,
  stripHash,
  tabAlreadyOn,
  tabPageUrl,
  modeOnlyHop,
  tabIconOf,
  tabCanvasName,
  tabKindOf,
  tabLabel,
  urlFileLeaf,
  panelWebLinkUrl,
  webLinkProfile,
  type RightView,
} from "./workspace-lib";

// THE RAIL, MEMOED (2026-12-03): the host re-renders for a tab's title, a
// page's address, the + menu, a note count — none of them the rail's, and
// the rail is the largest component in the window. Its props are stable
// across those (`railDoors`, `panel` below).
const Rail = memo(ClaudeRail);

/** No page has said where its rail stands (Home, Tasks, …): no place, so
 *  nothing rides the list. */
const NO_PLACE: RailPlace = { kind: "folder", dir: "\u0000" };
const NO_TASK: NewTaskSeed = { target: null, waiting: null, on: null };
const noop = () => {};

/** What a tab's page last published for the rail (plain data, cloned out of
 *  the frame's realm), and the DOCUMENT that said it — not its Window: a
 *  frame's WindowProxy survives navigation, its document does not. */
interface Published {
  doc: Document | null;
  info: WsPublishedPlace;
  json: string;
}

function docOf(win: Window | null | undefined): Document | null {
  try {
    return win?.document ?? null;
  } catch {
    return null;
  }
}

/** The publication `pub`, while the document that made it is the frame's. */
function liveInfo(pub: Published | undefined, iframe: HTMLIFrameElement | undefined): WsPublishedPlace | null {
  if (!pub || !iframe || !pub.doc) return null;
  return pub.doc === docOf(iframe.contentWindow) ? pub.info : null;
}

/** The rail's picture of what the panel shows. */
function showsOf(view: RightView | null): RailPanelShows {
  if (!view) return { kind: "none" };
  switch (view.kind) {
    case "mode":
      return { kind: "mode", mode: view.mode };
    case "chat": {
      const q = new URLSearchParams(view.query);
      const sessionId = q.get("session_id") || null;
      const queued = q.get("queued") || null;
      return sessionId || queued ? { kind: "chat", sessionId, queued } : { kind: "home" };
    }
  }
}

interface Tab {
  id: string;
  // Live location (pathname+search) — what `_tabs` records.
  url: string;
  // The frame's own document.title and favicon, as last read.
  docTitle: string;
  icon: string | null;
  // Frozen at creation: the iframe's `src` prop (TM-5). Navigation before the
  // frame's first load writes the element's src imperatively.
  src: string;
  // WHERE ITS RAIL STANDS, as its page last said (WS-27): remembered in the
  // history entry, so a tab not loaded since a reload still lists its tasks
  // by its real place. A URL alone cannot tell a folder from a file.
  place: RailPlace | null;
  // PINNED (owner, 2026-12-02; Chrome's): the strip's left group, its icon
  // alone, no ×; a page opened from it goes to a new tab, and it never leaves
  // its own page. Pinned tabs are always the strip's first ones.
  pinned: boolean;
  // Which shared pin a pinned BROWSER tab is, by the list's address (D1796):
  // the tab browses on and its `url` with it. Null on every other tab, and
  // after a reload until the pins are applied.
  pin: string | null;
}

// Per-frame wiring that dies with each document and is put back on each load.
interface FrameWiring {
  hook: UrlChangeHook | null;
  observer: MutationObserver | null;
  pop: { win: Window; handler: () => void } | null;
  // The frame's word on a hop this host numbered (router NAV_SETTLED_EVENT).
  settled: { win: Window; handler: (e: Event) => void } | null;
  // False from the moment an src is written until that document's `load`: a
  // navigation sent as an event before the frame's router exists would be lost.
  loaded: boolean;
}

interface HistoryWsState {
  wsActive?: unknown;
  wsIds?: unknown;
  // Each tab's last-read title, beside its id: a reload mounts only the shown
  // tab, and the others have no document to read a title from until shown.
  wsTitles?: unknown;
  // …and its last published rail place (`Tab.place`), for the same reason.
  wsPlaces?: unknown;
  // …and which shared pin it is (`Tab.pin`).
  wsPins?: unknown;
}

// Ids ride history.state, so they must be unique beyond this document: a Back
// into an entry written before a reload must not collide with a fresh id.
const DOC_TOKEN = Math.random().toString(36).slice(2, 8);
let idSeq = 0;
function mintId(): string {
  return `t${DOC_TOKEN}${++idSeq}`;
}

function makeTab(url: string, id?: string, title?: string, place?: RailPlace | null, pinned = false): Tab {
  return { id: id ?? mintId(), url: stripHash(url), docTitle: title ?? "", icon: null, src: url, place: place ?? null, pinned, pin: null };
}

/** The desk as the sidebar last fetched it (its first-paint memo,
 *  current-apps-lib): what names a canvas's row for `deskOpenStamp`, and the
 *  name and icon a tab on a desk app's entry page wears until its frame says
 *  its own (the strip, D1595). */
function readDesk(): CurrentAppEntry[] {
  try {
    return parseDeskMemo(localStorage.getItem(DESK_MEMO_KEY));
  } catch {
    return [];
  }
}

// THE WINDOW A CLOSED TAB CAME FROM (SPEC §56 WS-60): this document's own
// mark, kept with the tab's entry on the recently closed list.
const WINDOW_ID = `w${DOC_TOKEN}`;

type Strip = { tabs: Map<string, Tab>; order: string[]; mounted: string[]; active: string; right: string | null };

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * THE STRIP BROUGHT TO THE SHARED PINS (SPEC §56 WS-58; workspace-lib
 * `reconcilePins`): Home, the pins in the list's order — each the strip's
 * own pin on that page, else its tab already on it (pinned now), else a new
 * tab, unmounted until shown — then the window's own tabs. A pinned tab the
 * list no longer names is `orphan`'s to decide: "close" (another window
 * unpinned or closed it: it goes here too — returned for the caller to drop)
 * or "demote" (a traversal or a boot brought it back, or this window's own
 * pin the server never took: it stays, unpinned, at the start of the
 * window's own tabs). Changes `st` in place; null when nothing changed.
 */
function applyPins(st: Strip, list: readonly string[], orphan: (url: string) => "close" | "demote"): { gone: string[] } | null {
  const [home, ...after] = st.order;
  if (home === undefined) return null;
  const rest = after.flatMap((id) => {
    const t = st.tabs.get(id);
    return t ? [{ id, url: t.url, pinned: t.pinned, pin: t.pin }] : [];
  });
  const r = reconcilePins(rest, list);
  let changed = false;
  const pinIds = r.pins.map((slot) => {
    if ("id" in slot) return slot.id;
    const t = makeTab(slot.url, undefined, undefined, undefined, true);
    st.tabs.set(t.id, t);
    changed = true;
    return t.id;
  });
  pinIds.forEach((id, i) => {
    const t = st.tabs.get(id);
    if (!t) return;
    t.pin = isBrowserUrl(list[i]) ? list[i] : null;
    if (!t.pinned) {
      t.pinned = true;
      changed = true;
    }
  });
  const gone: string[] = [];
  const kept: string[] = [];
  for (const id of r.orphans) {
    const t = st.tabs.get(id);
    if (!t) continue;
    if (orphan(pinKey(t)) === "close") gone.push(id);
    else {
      t.pinned = false;
      t.pin = null;
      kept.push(id);
      changed = true;
    }
  }
  const normals = [...kept, ...r.normals];
  const next = [home, ...pinIds, ...normals];
  if (!changed && !gone.length && sameIds(next, st.order)) return null;
  st.order = next;
  return { gone };
}

/** A pinned tab asks for a second close within this long (⌘W, Delete) — as
 *  long as the notice that says so stands (notifications JOB_POPUP_VISIBLE_MS). */
const PINNED_CLOSE_MS = 2500;
const MOD_KEY = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘W" : "Ctrl+W";

function statePlaces(state: HistoryWsState | null, count: number): (RailPlace | null)[] | null {
  const places = state?.wsPlaces;
  if (!Array.isArray(places) || places.length !== count) return null;
  return places.map((x) => asRailPlace(x));
}

/** Each tab's `pin` as the entry kept it (null: none, or no such entry). */
function statePins(state: HistoryWsState | null, count: number): (string | null)[] | null {
  const pins = state?.wsPins;
  if (!Array.isArray(pins) || pins.length !== count) return null;
  return pins.map((x) => (typeof x === "string" && isBrowserUrl(x) ? x : null));
}

const pathOfUrl = (url: string) => url.split(/[?#]/, 1)[0];

// A HIDDEN TAB KEEPS ITS LAYOUT (TM-5; owner, 2026-12-02: "the folder and tab
// rerendering stuff — let's avoid that"). It used to be `display:none`, which
// takes every box in the page away: anything measured while hidden read 0
// (a folder's rows then glided ~30px into place on every switch back, its
// crumbs jumped, the Tasks list re-seated its rows, Home re-flowed). Now it is
// not painted and not hit (`visibility`), its rendering is skipped with its
// last layout kept (`content-visibility` — which also stops its animation
// frames while hidden), and it is inert (the effect beside the bridge).
// Showing it again changes nothing in it but that it is drawn.
// `pointer-events: none` as well (Bugbot, #2629): a later-mounted frame
// stacks above the shown one, and no press may land in it.
// `FRAME_HIDDEN_STYLE` / `frameShown` live in workspace-lib: the panel chat's
// "which frame is on screen" (`shownTabFrame`) reads the same rule.

function stateIds(state: HistoryWsState | null, count: number): string[] | null {
  const ids = state?.wsIds;
  if (!Array.isArray(ids) || ids.length !== count) return null;
  return ids.every((x) => typeof x === "string") ? (ids as string[]) : null;
}

function stateTitles(state: HistoryWsState | null, count: number): string[] | null {
  const titles = state?.wsTitles;
  if (!Array.isArray(titles) || titles.length !== count) return null;
  return titles.every((x) => typeof x === "string") ? (titles as string[]) : null;
}

// How long a closed tab's frame is kept, hidden, for what its page still owes
// (WS-46): a canvas page's relays land in well under this; one stuck behind a
// busy clone must not keep a closed tab's page alive for its two minutes.
const TAB_CLOSE_WAIT_MS = 2000;

const isWizard = (url: string) => url.split(/[?#]/, 1)[0] === ONBOARDING_PATH;

// The shell's default icon, as this document was served it (its path is the
// build's, hooks.ts `useFavicon`): every page that sets no icon of its own
// wears it, and a strip of identical marks says nothing.
let shellIconPath: string | null | undefined;
function defaultIconPath(): string | null {
  if (shellIconPath === undefined) {
    try {
      const el = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
      shellIconPath = el ? new URL(el.href).pathname : null;
    } catch {
      shellIconPath = null;
    }
  }
  return shellIconPath;
}

/** The page's OWN icon (an app's), or null when it wears the shell's. */
function readFavicon(doc: Document | null | undefined): string | null {
  try {
    const el = doc?.querySelector<HTMLLinkElement>('link[rel~="icon"]');
    if (!el?.href) return null;
    return new URL(el.href).pathname === defaultIconPath() ? null : el.href;
  } catch {
    return null;
  }
}

export default function WorkspaceHost({
  config,
  onPagePath,
}: {
  config: Config;
  /** The shown page's PATH changed without a tab op (a hop inside the active
   *  tab): App re-reads what it derives from the address (the terminal's cwd).
   *  A tab op says so itself (NAV_EVENT); a param write is not a path change. */
  onPagePath?: () => void;
}) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The chats in their turn: a tab one of them drove keeps its dot till the
  // turn ends (D1745). Read only while browser tabs are on.
  const taskRows = useTasksPulseRows(browserTabsActive());
  // "Tasks on the left": the side the panel and the rail stand on (render, below).
  const tasksLeft = useTasksLeft();
  const railSeat = useRailSeat();
  // …and the +'s own box over the bar's icons (D1619; render, below).
  const railTopSeat = useRailTopSeat();
  const onPagePathRef = useRef(onPagePath);
  onPagePathRef.current = onPagePath;

  // The whole strip, initialised once from the host URL. A reload keeps its ids
  // (the entry's state survives it), so Back into an older entry still matches.
  const S = useRef<Strip | null>(null);
  // THE BOOT'S OWN PINS (WS-58): those the URL names (a restored session, a
  // bookmarked or copied URL) join the shared list once it is known — now,
  // when the boot's read landed (the effect below writes them), else when it
  // first does (`onShared`).
  // `protect`: those pins while the server has not yet answered the merge —
  // a list that lacks them then is no word that they went.
  const pinBoot = useRef<{ merge: string[] | null; protect: string[] }>({ merge: null, protect: [] }).current;
  // This document's recently-closed pushes, in order; a pop waits on them.
  const closedChain = useRef<Promise<void>>(Promise.resolve());
  if (S.current === null) {
    // An old URL's `_right` naming the panel's Tasks or Bots comes up as
    // that tab (WS-49, WS-50), at the end of the strip or on the one it
    // already has, so every other tab keeps its index (and its id, title
    // and place below).
    // …and a strip naming two Tasks or two Bots tabs keeps one of each (the
    // active one, else the first), each remembered array following it.
    const raw = parseHostUrl(location.pathname + location.search);
    const one = oneOwnTabEach(raw);
    const parsed = adoptLegacyRight(one);
    // An old URL whose Home was not tab 0 (`reordered`): its entry's arrays
    // name other tabs at each index, so none is read.
    const entry = raw.reordered ? null : (history.state as HistoryWsState | null);
    const rawIds = stateIds(entry, raw.tabs.length);
    const rawTitles = stateTitles(entry, raw.tabs.length);
    const rawPlaces = statePlaces(entry, raw.tabs.length);
    const ids = rawIds && one.kept.map((i) => rawIds[i]);
    const titles = rawTitles && one.kept.map((i) => rawTitles[i]);
    const places = rawPlaces && one.kept.map((i) => rawPlaces[i]);
    const rawPins = statePins(entry, raw.tabs.length);
    const pinOfTab = rawPins && one.kept.map((i) => rawPins[i]);
    // Before the first frame can change it (see `readFavicon`).
    defaultIconPath();
    const tabs = new Map<string, Tab>();
    const order = parsed.tabs.map((u, i) => {
      const t = makeTab(u, ids?.[i], titles?.[i], places?.[i], i < parsed.pinned);
      if (t.pinned && isBrowserUrl(t.url)) t.pin = pinOfTab?.[i] ?? null;
      tabs.set(t.id, t);
      return t.id;
    });
    const active = order[parsed.active] ?? order[0];
    // A `_right` that names no view (an old `git:<path>`, the panel's Git
    // that is gone, WS-14) is dropped: the window boots as with none.
    S.current = { tabs, order, mounted: [active], active, right: parseRight(parsed.right) ? parsed.right : null };
    // THE SHARED PINS FROM THE FIRST PAINT (WS-58): the list was read before
    // this render (main.tsx), so the strip draws with them at once — never
    // without them and then jumping.
    const urlPins = order.slice(1).flatMap((id) => {
      const t = tabs.get(id);
      return t?.pinned ? [pinKey(t)] : [];
    });
    const known = sharedPins();
    if (known !== null) {
      const merged = mergePins(known, urlPins);
      applyPins(S.current, merged, () => "demote");
      // Only what the list lacks: a browser pin's address may have moved on.
      if (!sameIds(merged, known)) pinBoot.merge = merged.filter((u) => !known.includes(u));
    } else if (urlPins.length) pinBoot.merge = urlPins;
  }
  const st = S.current;
  const pinnedCount = () => st.order.filter((x) => st.tabs.get(x)?.pinned).length;

  // THE RIGHT PANEL'S OWN (SPEC §56 WS-16…): the chat mounts it keeps
  // (panel-chats.ts: a new one when its query changes from OUTSIDE the chat,
  // ChatView's header, unless a kept one holds that chat), the private target
  // their params stores hear URL events on, and each tab's published rail
  // (WS-20).
  const R = useRef({
    chats: NO_SEATS as ChatSeats,
    seatN: 0,
    // Bumped on EVERY panel change (setRight, a traversal): a deferred open
    // (`adoptSession`) made before one gives up.
    rightGen: 0,
    // Until when the panel's next push rides on the tab open just made
    // (`joinNextRight`): a replace of that step, not a step of its own.
    joinRightUntil: 0,
    chatEvents: new EventTarget(),
    places: new Map<string, Published>(),
    // A staged ask for ONE chat mount: the one made for it (WS-36).
    ask: null as PanelAsk | null,
    // Bookmarks the sidebar armed, each waiting on the hop that carries it to
    // its tab (WS-38, workspace-lib `PendingArm`): the arm is that hop's and
    // no other's. `hop` numbers the hops handed to a tab's own router.
    arms: new Map<string, PendingArm[]>(),
    hop: 0,
    // Tabs whose call has a new question or answer not seen yet (D1793,
    // `tabAttention`): the strip's accent dot until the tab is shown.
    attention: new Set<string>(),
    // Each tab's OWN armed bookmark, as its document last said (`tabArmed`):
    // the sidebar marks the row for the tab on screen. Like a publication, it
    // is the document's, not the frame's.
    tabArms: new Map<string, HeldTabArm<Document>>(),
    // The Tasks dialog the host draws for a tab (WS-49, tasks-dialog-desk),
    // and the answers that end one, waiting for it to be gone from the screen.
    desk: new TasksDialogDesk<Window>(`d${DOC_TOKEN}`),
    dialogTold: [] as DeskTell<Window>[],
    // A leftover form closed over another tab: the shown tab takes the
    // keyboard once the dialog is gone from the screen.
    dialogFocusShown: false,
    // A pinned tab's first close ask (`requestClose`): the tab, when, and the
    // notice that said a second ask closes it.
    pinClose: null as { id: string; at: number; notice: number } | null,
  }).current;
  const frames = useRef(new Map<string, HTMLIFrameElement>()).current;
  // Tabs already closed whose frame is kept, hidden, until its page has
  // settled what it owes (`dropTab`, WS-46). In no strip and no history entry.
  const retiring = useRef(new Map<string, Tab>()).current;
  const wiring = useRef(new Map<string, FrameWiring>()).current;
  const wireOf = (id: string): FrameWiring => {
    let w = wiring.get(id);
    if (!w) {
      w = { hook: null, observer: null, pop: null, settled: null, loaded: false };
      wiring.set(id, w);
    }
    return w;
  };

  const brand = displayName();
  // `fallback`: a desk app's name, for a tab on its entry page not titled yet.
  const labelOf = (t: Tab, fallback?: string | null) => tabLabel(t.url, t.docTitle, brand, fallback);

  // ---- what the panel's chat marks (SPEC §56 WS-55) ------------------------
  // THE ACTIVE TAB'S PAGE, as two getters the panel's chat asks on every poll
  // and every paint. Built ONCE (the chat's annotation target keeps the first
  // getter it is handed for the life of its mount) and reading only live refs
  // — `st`, `frames`, `R.places` — never a render's state, so a tab switch is
  // seen at the next ask without remounting the chat. A hidden tab is never
  // the answer: only the shown one's page may be marked or photographed, and
  // only through the content frame the page marked (a page with nothing to
  // mark — Home, Settings, a folder listing — gets no tools at all).
  // THE ROW ABOVE THE ACTIVE TAB'S FRAME the panel's chat draws its mode bar
  // in while a round is on and the page has nothing to mark (WS-55): empty,
  // and so no height, otherwise.
  const [pageBar, setPageBar] = useState<HTMLElement | null>(null);
  const annGetters = useRef<{
    target: () => HTMLIFrameElement | null;
    page: () => AnnPage | null;
  } | null>(null);
  if (!annGetters.current) {
    annGetters.current = {
      target: () => markedFrameIn(frames.get(st.active)),
      page: () => {
        const f = shownTabFrame(frames.get(st.active));
        const t = st.tabs.get(st.active);
        if (!f || !t) return null;
        const url = readFrameLoc(f) ?? t.url;
        const pub = liveInfo(R.places.get(st.active), f);
        const place = (pub?.place as RailPlace | undefined) ?? t.place ?? placeOfUrl(url);
        // …and WHICH TAB (WS-55).
        return { ...annotatePageOf(url, labelOf(t), place, pub?.fileModes ?? null), tab: st.active };
      },
    };
  }

  // THE UNSENT NOTES PER PAGE each panel chat mount reports (SPEC §56 WS-55),
  // by mount and page key; the SHOWN mount's are mapped onto tabs below by
  // each tab's CURRENT page (workspace-lib `shownSeatNotes`).
  const [seatNotes, setSeatNotes] = useState<SeatNotes>({});
  const onPageNotes = useCallback((mount: string, counts: Record<string, number>) => {
    setSeatNotes((was) => reportSeatNotes(was, mount, counts));
  }, []);
  /** Every open tab's id with the page it is on NOW (its frame's own location
   *  when readable, else the url the host holds). */
  const tabPages = () =>
    st.order.map((id) => ({ id, url: readFrameLoc(frames.get(id)) ?? st.tabs.get(id)?.url ?? "" }));
  /** A chip of another page was pressed: its tab, else its address in a tab
   *  OF ITS OWN (SPEC §56 WS-55) — the tab on screen holds the page the reader
   *  is marking now, and a door to a closed page must not replace it.
   *  Switching is one history step, as a tab click is. */
  const showPage = (p: { key: string; url: string | null }) => {
    const id = findTabByPageKey(tabPages(), p.key, st.active);
    if (id) return void activate(id, "push");
    // The same file in another view: that tab, moved to the note's view (the
    // open rules switch a tab's mode in place) — never the file a second time.
    const same = findTabByPlace(tabPages(), p.key, st.active);
    if (same && p.url) {
      if (same !== st.active) activate(same, "push");
      return void navigateTab(same, p.url);
    }
    if (p.url) open(p.url, { newTab: true });
  };

  // ---- the URL mirror ------------------------------------------------------
  const hostUrl = (): { url: string; state: HistoryWsState } => {
    const idx = Math.max(0, st.order.indexOf(st.active));
    const urls = st.order.map((id) => st.tabs.get(id)?.url ?? HOME_URL);
    const titles = st.order.map((id) => st.tabs.get(id)?.docTitle ?? "");
    const places = st.order.map((id) => st.tabs.get(id)?.place ?? null);
    const pins = st.order.map((id) => st.tabs.get(id)?.pin ?? null);
    return {
      url: buildHostUrl(urls, idx, st.right, pinnedCount()),
      state: { wsActive: idx, wsIds: st.order.slice(), wsTitles: titles, wsPlaces: places, wsPins: pins },
    };
  };

  // A tab op: a real history entry, so Back returns to the previous tab —
  // and, to the host's own chrome, a navigation (what navigate() announces).
  const pushMirror = () => {
    const { url, state } = hostUrl();
    history.pushState(state, "", url);
    window.dispatchEvent(new Event(NAV_EVENT));
  };

  // A location sync: the current entry, rewritten only when something it says
  // changed (TM-7) — every write fires fused:urlchange and the sidebar
  // re-renders on each.
  const replaceMirror = () => {
    const { url, state } = hostUrl();
    const cur = history.state as HistoryWsState | null;
    const sameState =
      cur?.wsActive === state.wsActive &&
      JSON.stringify(cur?.wsIds ?? null) === JSON.stringify(state.wsIds) &&
      JSON.stringify(cur?.wsTitles ?? null) === JSON.stringify(state.wsTitles) &&
      JSON.stringify(cur?.wsPlaces ?? null) === JSON.stringify(state.wsPlaces) &&
      JSON.stringify(cur?.wsPins ?? null) === JSON.stringify(state.wsPins);
    if (location.pathname + location.search === url && sameState) return;
    const path = location.pathname;
    history.replaceState({ ...(cur && typeof cur === "object" ? cur : null), ...state }, "", url);
    if (location.pathname !== path) onPagePathRef.current?.();
  };

  // The window's title follows the active tab's.
  const syncTitle = () => {
    const t = st.tabs.get(st.active);
    if (!t) return;
    const label = labelOf(t);
    document.title = t.docTitle.trim() || (label === brand ? brand : `${label} – ${brand}`);
  };

  // Hidden signal (pause-while-hidden.ts): every mounted frame learns whether
  // it is the shown one, and hears about it when that changes.
  const signalVisibility = (id: string) => {
    const win = frames.get(id)?.contentWindow;
    if (!win) return;
    try {
      const hidden = id !== st.active;
      if (win._fusedTabHidden === hidden) return;
      win._fusedTabHidden = hidden;
      // The frame realm's own constructor: an event is dispatched where it was made.
      win.dispatchEvent(new (win as Window & typeof globalThis).Event(TAB_VISIBILITY_EVENT));
    } catch {
      /* frame mid-navigation */
    }
  };

  // ---- frame wiring, per load ------------------------------------------------
  // The tab a traversal just landed on another tab's page (`readTab`): its
  // own popstate rule below must not show it.
  const popYielded = useRef<string | null>(null);
  // `replayed`: the location came by Back / Forward or a reload, whether as a
  // popstate (`traversed`) or a whole-document load (`navReplay`) — never an
  // open (`stampOpen`).
  const readTab = (id: string, traversed = false, replayed = traversed) => {
    const t = st.tabs.get(id);
    const iframe = frames.get(id);
    if (!t || !iframe) return;
    const loc = readFrameLoc(iframe);
    // A PINNED TAB NEVER LEAVES ITS PAGE (WS-7; Home, by default). The host
    // sends its hops out as tabs (`takeHop`); this is the net under anything
    // that bypassed it (a plain anchor, a location.assign): open that page as
    // a tab, put the pinned one back where it stood.
    // Not on a traversal: Back / Forward within the tab is the reader's own
    // history, wherever it was before the pin.
    if (t.pinned && !traversed && loc && !samePinnedPage(t.url, loc) && !panelPinLanding(t.url, loc)) {
      const back = isHomeUrl(t.url) ? HOME_URL : t.url;
      try {
        iframe.contentWindow?.location.replace(back);
      } catch {
        iframe.src = back;
      }
      wireOf(id).loaded = false;
      live.current.open(loc, { newTab: true });
      return;
    }
    // A TAB THAT LANDED ON THE TASKS OR THE BOTS PAGE from another page by a
    // full load (a plain anchor, a location.assign; the sink hands every
    // routed hop to the host): each is a tab of its own (WS-49, WS-50), so
    // this tab goes back where it stood and the page opens by the open rules
    // — that tab, or a new one, carrying the address the tab landed on. Not
    // on a traversal: Back to where a tab was that page is the reader's own
    // history.
    const landedOn = loc ? ownTabKind(loc) : null;
    if (loc && landedOn && !traversed && ownTabKind(t.url) !== landedOn && !t.pinned) {
      const urls = st.order.map((x) => st.tabs.get(x)?.url ?? HOME_URL);
      yieldTab(id, loc, landingReturn(urls, st.order.indexOf(id)), null);
      live.current.open(loc);
      return;
    }
    // A TAB THAT LANDED ON A PAGE ANOTHER TAB SHOWS (WS-46). Its own router
    // hands such a hop up before it is made (`takeHop`); this is the net
    // under what bypassed it (Back / Forward inside the tab, a plain anchor,
    // a location.assign). Two frames on one canvas would both write its clone.
    if (loc) {
      const urls = st.order.map((x) => st.tabs.get(x)?.url ?? HOME_URL);
      const self = st.order.indexOf(id);
      const hit = tabAlreadyOn(urls, self, loc);
      // A retired `_panel` pin that redirected onto a page another tab shows:
      // going back would restore the sentinel, which redirects again. The pin
      // migrates to the landing, this tab goes (a host close, no unpin), and
      // the tab already there takes the pin (`applyPins`; once the list is
      // read, if it is not yet).
      if (hit !== -1 && t.pinned && panelPinLanding(t.url, loc)) {
        const keep = st.order[hit];
        const wasActive = id === st.active;
        migratePanelPin(t.url, loc);
        close(id);
        if (wasActive) activate(keep, "none");
        const list = sharedPins();
        if (list) onShared(list, "remote");
        return;
      }
      if (hit !== -1) {
        if (traversed) popYielded.current = id;
        // The tab on the page is shown when the reader was looking at this
        // one or just traversed into it; a hidden tab that moved by itself
        // only goes back.
        yieldTab(id, loc, landingReturn(urls, self), id === st.active || traversed ? st.order[hit] : null);
        return;
      }
    }
    if (loc) {
      // Another page: the place the last one published is not this one's.
      if (pathOfUrl(loc) !== pathOfUrl(t.url)) t.place = null;
      // The tab went to another app or canvas by itself (a link in its page,
      // a hop the host handed its router): that is an open. Back / Forward
      // inside the tab is not.
      if (!replayed) stampOpen(t.url, loc);
      // A retired `_panel` pin that redirected: the shared list takes the
      // landing in its place, so every window keeps that tab as the pin.
      if (t.pinned && panelPinLanding(t.url, loc)) migratePanelPin(t.url, loc);
      t.url = loc;
    }
    // A location: the arms that rode a whole-document load here are spent,
    // the one for this page delivered (`landPendingArms`).
    const waiting = R.arms.get(id);
    if (waiting && loc) {
      const { left, deliver } = landPendingArms(waiting, loc);
      setArms(id, left);
      if (deliver) sendArm(id, deliver);
    }
    try {
      t.docTitle = iframe.contentDocument?.title ?? "";
      t.icon = readFavicon(iframe.contentDocument);
    } catch {
      /* cross-origin — never for a tab */
    }
    replaceMirror();
    if (id === st.active) syncTitle();
    rerender();
  };

  // The arms waiting on tab `id`'s hops.
  const setArms = (id: string, list: PendingArm[]) => {
    if (list.length) R.arms.set(id, list);
    else R.arms.delete(id);
  };
  const pend = (id: string, arm: ArmedBookmark, hop: number | null, load = false) => {
    setArms(id, [...(R.arms.get(id) ?? []), { arm, hop, load }]);
  };
  // ARM A TAB (WS-38): the + menu or the new tab page armed a bookmark in
  // THIS document and opened its page; the tab showing it is armed in its own.
  const sendArm = (id: string, arm: ArmedBookmark) => {
    const win = frames.get(id)?.contentWindow;
    if (!win) return;
    try {
      const Ctor = (win as Window & typeof globalThis).CustomEvent;
      win.dispatchEvent(new Ctor(WS_ARM_BOOKMARK_EVENT, { detail: { id: arm.id, url: arm.url } }));
    } catch {
      /* frame mid-navigation */
    }
  };
  // Called when an open puts `url` in tab `id`, with the arm that open took
  // from the sidebar (`open`): armed for exactly that url. A tab already
  // standing there is armed now; otherwise the arm is handed back, to ride
  // the hop that takes the tab there (`navigateTab`, or `pend` for a tab that
  // has yet to load).
  const armFor = (id: string, url: string, landed: boolean, armed: ArmedBookmark | null): ArmedBookmark | null => {
    if (!armed || armed.url !== url) return null;
    if (landed && wireOf(id).loaded) {
      sendArm(id, armed);
      return null;
    }
    return armed;
  };
  // A TAB SAYS WHAT IT FOLLOWS (WS-38): armed by the event above, by its own
  // "Update bookmark", or let go by its Breadcrumb (the page changed, the
  // bookmark is gone). The host keeps no arm of its own: its sidebar reads
  // the shown tab's (`pageArm`), so a row is marked, and marked changed, only
  // for the tab that follows it.
  const tabArmed = (win: Window, said: unknown) => {
    const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
    if (!id) return;
    const next = nextTabArm(R.tabArms.get(id), docOf(win), said);
    if (next === "same") return;
    if (next) R.tabArms.set(id, next);
    else R.tabArms.delete(id);
    // The sidebar's rows hear of it (`useArmedVersion`).
    notifyArmedChanged();
  };
  const pageArm = (): ArmedBookmark | null =>
    liveTabArm(R.tabArms.get(st.active), docOf(frames.get(st.active)?.contentWindow));

  // Undo a tab's landing (`yieldTab`): the page it was on, loaded over the
  // landing (a replace, so the window's history keeps the step the host
  // makes next — the frame's own Back would walk the JOINT history off it);
  // a tab born there closes.
  const putBack = (id: string, prev: string) => {
    const win = frames.get(id)?.contentWindow;
    try {
      if (win && prev) {
        win.location.replace(prev);
        return;
      }
    } catch {
      /* frame gone: close it */
    }
    live.current.close(id);
  };

  // UNDO A TAB'S LANDING ON ANOTHER TAB'S PAGE (WS-46), and show that tab
  // (`show`). The landing's own entry is REWRITTEN to where the tab stood
  // (`prev`) before the switch is pushed, so the switch is the one new step
  // and no entry of this tab's is left on that page — pushed first, Back
  // would land the tab there again, for ever. Between two pages of this SPA
  // that is a replace inside the frame, no reload; a page with no router
  // (`/render`) is loaded over instead, and the switch rewrites the entry it
  // happened in. A tab that stood nowhere of its own closes.
  const yieldTab = (id: string, loc: string, prev: string | null, show: string | null) => {
    const win = frames.get(id)?.contentWindow;
    if (!prev) {
      if (show) activate(show, "none");
      live.current.close(id);
      return;
    }
    if (win && isSpaUrl(prev) && isSpaUrl(loc)) {
      try {
        win.history.replaceState(null, "", prev);
        win.dispatchEvent(new (win as Window & typeof globalThis).Event(NAV_EVENT));
        if (show) activate(show, "push");
        return;
      } catch {
        /* frame mid-navigation: load over it */
      }
    }
    if (show) activate(show, "replace");
    putBack(id, prev);
  };

  const unwire = (id: string) => {
    const w = wiring.get(id);
    if (!w) return;
    detachEmbedUrlChange(w.hook);
    w.hook = null;
    w.observer?.disconnect();
    w.observer = null;
    try {
      w.pop?.win.removeEventListener("popstate", w.pop.handler);
    } catch {
      /* window gone */
    }
    w.pop = null;
    try {
      w.settled?.win.removeEventListener(NAV_SETTLED_EVENT, w.settled.handler);
    } catch {
      /* window gone */
    }
    w.settled = null;
  };

  const onFrameLoad = (id: string, iframe: HTMLIFrameElement) => {
    // A closed tab's frame, kept for what it owes (`dropTab`): nothing to wire.
    if (!st.tabs.has(id)) return;
    // Fade in rather than flash an unpainted frame (`.is-loaded`, workspace.css).
    iframe.classList.add("is-loaded");
    // A question the old document asked has nobody to act on its answer.
    dropTabDialog(iframe.contentWindow, docOf(iframe.contentWindow));
    unwire(id);
    // A new document: what the old one published for the rail goes (the new
    // page publishes again from its own mount, which may already have run).
    const pub = R.places.get(id);
    if (pub && pub.doc !== docOf(iframe.contentWindow)) {
      R.places.delete(id);
      rerender();
    }
    // …and an arm waiting on a hop the old document's router was asked to
    // make: that router will never say how it ended.
    const waiting = R.arms.get(id);
    if (waiting) setArms(id, reloadPendingArms(waiting));
    // …and so does the arm the old one held (a reload follows no bookmark).
    const held = R.tabArms.get(id);
    if (held && !liveTabArm(held, docOf(iframe.contentWindow))) {
      R.tabArms.delete(id);
      notifyArmedChanged();
    }
    const w = wireOf(id);
    w.loaded = true;
    // A new document is a new Window: flag, listeners and hook all go back on.
    signalVisibility(id);
    const win = iframe.contentWindow;
    w.hook = attachEmbedUrlChange(iframe, (e?: Event) => readTab(id, e?.type === "popstate"));
    // NOTHING NAVIGATES UNSEEN. Back/Forward walk the window's JOINT history,
    // which interleaves every frame's entries: a step can land in a tab that is
    // not shown. That tab is shown, so the reader sees what their Back did.
    if (win) {
      const handler = () => {
        // (The hook above heard this popstate first.)
        const yielded = popYielded.current === id;
        popYielded.current = null;
        if (!yielded && id !== st.active && st.tabs.has(id)) activate(id, "replace");
      };
      try {
        win.addEventListener("popstate", handler);
        w.pop = { win, handler };
      } catch {
        /* frame went away under us */
      }
      // THE TAB SAYS HOW A NUMBERED HOP ENDED (router `runHostNav`), and the
      // arm that rode on it follows (WS-38, `settlePendingArm`): delivered when
      // the hop went and the tab stands on the bookmark's page, let go when the
      // page's leave guard refused it — or the tab's next page with that
      // pathname, reached some other way, would read as following the bookmark.
      const settled = (e: Event) => {
        const d = (e as CustomEvent<{ hop?: unknown; ok?: unknown } | null>).detail;
        const waiting = R.arms.get(id);
        if (!waiting || !d || typeof d.hop !== "number") return;
        const { left, deliver } = settlePendingArm(waiting, d.hop, d.ok === true, readFrameLoc(frames.get(id)));
        setArms(id, left);
        if (deliver) sendArm(id, deliver);
      };
      try {
        win.addEventListener(NAV_SETTLED_EVENT, settled);
        w.settled = { win, handler: settled };
      } catch {
        /* frame went away under us */
      }
    }
    try {
      // A title or favicon can change with no URL change (a file view learns
      // its rendered <title> after the fetch) — watch the head for it.
      const doc = iframe.contentDocument;
      const target = doc?.head ?? doc?.documentElement;
      if (target) {
        w.observer = new MutationObserver(() => {
          const t = st.tabs.get(id);
          if (!t) return;
          const title = doc?.title ?? "";
          const icon = readFavicon(doc);
          if (t.docTitle === title && t.icon === icon) return;
          t.docTitle = title;
          t.icon = icon;
          // The entry remembers the title (`wsTitles`).
          replaceMirror();
          if (id === st.active) syncTitle();
          rerender();
        });
        w.observer.observe(target, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["href"] });
      }
    } catch {
      /* frame went away under us */
    }
    // A WHOLE-DOCUMENT Back / Forward or reload in the frame replays a page:
    // read as any load, but never stamped as an open. Unreadable: a load.
    let navType: unknown;
    try {
      navType = (win?.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
    } catch {
      navType = undefined;
    }
    readTab(id, false, navReplay(navType));
  };

  // ---- tab ops ------------------------------------------------------------
  const activate = (id: string, mode: "push" | "replace" | "none") => {
    if (!st.tabs.has(id)) return;
    const changed = st.active !== id;
    st.active = id;
    // Shown: its call's new question is seen (D1793).
    R.attention.delete(id);
    // TM-5 lazy mount: the frame exists once its tab has been shown.
    if (!st.mounted.includes(id)) st.mounted = [...st.mounted, id];
    for (const m of st.mounted) signalVisibility(m);
    if (mode === "push" && changed) pushMirror();
    else if (mode !== "none") replaceMirror();
    syncTitle();
    if (changed) focusPending.current = true;
    rerender();
    // The one place the shown tab changes: a browser tab coming on screen syncs next frame.
    browserCtl.current?.poke();
  };

  // AN APP OR A CANVAS OPENED IN A TAB is stamped on the desk, once (owner,
  // 2026-12-03: "recently opened" is the last OPEN — "not switching, not
  // closing tabs"): a new tab on it (`addTab`) or a tab moving onto it
  // (`readTab`, `navigateTab`) — an app's page or its entry page (D1595).
  // Showing a tab, closing one, a reload and Back / Forward never stamp.
  const stampOpen = (prev: string | null, url: string) => {
    const stamp = deskOpenStamp(prev, url, readDesk);
    if (stamp) stampDeskOpen(stamp);
  };

  const addTab = (url: string): Tab => {
    stampOpen(null, url);
    const t = makeTab(url);
    st.tabs.set(t.id, t);
    st.order = [...st.order, t.id];
    return t;
  };

  // BROWSER TABS (SPEC §58), only where the feature is on: the controller that
  // keeps the window's native web views in step with these tabs. Made and
  // dropped with the bridge below.
  const browserCtl = useRef<BrowserHostController | null>(null);
  const appendTab = (url: string) => activate(addTab(url).id, "push");

  // Navigate a tab. When the tab's current page is one of this SPA's (it has a
  // router to hear it), the hop is handed to that router — the original call
  // when there is one (router.ts NavCall), so its leave guard asks first and
  // what navigate() derives from "the page you leave" comes from the right
  // page. A destination the router cannot show (`/render`) still goes through
  // it, as a `load`. Only a frame with no router — not loaded yet, or itself a
  // `/render` page — is loaded straight from here.
  // `riding`: a bookmark's arm that goes with this hop (`armFor` handed it
  // back), and with no other.
  const navigateTab = (id: string, url: string, call?: NavCall, riding: ArmedBookmark | null = null) => {
    const t = st.tabs.get(id);
    const iframe = frames.get(id);
    if (!t) return;
    const w = wireOf(id);
    const win = iframe?.contentWindow;
    if (iframe && win && w.loaded && isSpaUrl(t.url)) {
      // Numbered: the tab's router says how THIS hop ended (NAV_SETTLED_EVENT).
      const hop = (R.hop += 1);
      const load = !isSpaUrl(url);
      const detail: NavDetail = { ...(load ? { fn: "load" as const, url } : (call ?? { fn: "navigateUrl" as const, url })), hop };
      if (riding) pend(id, riding, hop, load);
      try {
        const Ctor = (win as Window & typeof globalThis).CustomEvent;
        win.dispatchEvent(new Ctor(NAVIGATE_URL_EVENT, { detail }));
        return;
      } catch {
        // Fall through to a load: the arm rides that instead.
        if (riding) setArms(id, (R.arms.get(id) ?? []).filter((p) => p.hop !== hop));
      }
    }
    // A whole-document load: the arm arrives with the tab's next location.
    if (riding) pend(id, riding, null);
    if (iframe) {
      w.loaded = false;
      iframe.classList.remove("is-loaded");
      iframe.src = url;
    } else {
      // Not mounted yet: replace the tab outright so it mounts on the url —
      // an open of that app or canvas, as a move of a loaded tab is
      // (`readTab`).
      stampOpen(t.url, url);
      st.tabs.set(id, { ...makeTab(url, t.id, t.docTitle, t.place, t.pinned), pin: t.pin });
      rerender();
    }
  };

  // The open rules (workspace-lib planOpen).
  const open = (raw: string, opts?: { newTab?: boolean; call?: NavCall; from?: Window }) => {
    // THE SIDEBAR'S ARM IS THIS OPEN'S OR NOBODY'S (WS-38, bookmarks
    // `takeArmedHandoff`): taken whatever this open turns out to be, so a
    // later open of the same address — the file tree, a search — follows no
    // bookmark.
    const taken = takeArmedHandoff();
    const n = normalizeOpenUrl(raw, location.href);
    if (!n) return;
    if (n.kind === "foreign") {
      // Browser tabs on (SPEC §58): a web page opens as a tab of this window.
      // …in the PROFILE of the web chat the right panel shows, when the link
      // came from the panel (D1742; scope D3), else the last used.
      if (browserCtl.current) browserCtl.current.open(n.href, { profile: webLinkProfile(!opts?.from || opts.from === window, panelWebProfile()) });
      else window.open(n.href, "_blank", "noopener");
      return;
    }
    // `_side=git` is the page's Git mode in a tab (WS-25), read here once for
    // every open (a bookmark, a new tab's pick, a hop): one push, on the page
    // it ends on — and the arm that open took follows that address.
    const url = gitSideAsMode(n.url);
    noteWebChatSite(url);
    const armed = taken && url !== n.url && taken.url === n.url ? { ...taken, url } : taken;
    // The setup wizard is the whole window (App), never a tab: an ordinary
    // push here (the sink lets it through), and App shows it.
    if (isWizard(url)) {
      void navigateUrl(url);
      return;
    }
    // Preferences is only ever the modal (settings-modal.ts), never a tab.
    if (isAlwaysModalHref(url)) {
      openSettingsModal(url);
      return;
    }
    // EVERY OPEN IS A NEW TAB OR THE TAB ALREADY THERE (D1585): never the tab
    // on screen taken over, so its leave guard is never asked (nothing there
    // is left). A page's own hops stay in its tab before they get here
    // (`takeHop`, `hopStaysInTab`); Shift (`newTab`) asks for what this does.
    // THE TASKS AND BOTS PAGES CLOSE THE RIGHT PANEL (Akshil, 2026-12-14:
    // "if we navigate to these pages, it should close the right sidebar"):
    // both are task and chat pages of their own, so the panel beside them
    // only repeats them. An open from anywhere (the rail's doors, the +
    // menu's rows, a link) closes it; a tab-strip switch to one already open
    // does not, and the panel opened again there stays. Unsent words in its
    // chat still ask first (`openRightView`'s leave guard). The close lands
    // in the tab's own entry, so Back brings the last tab with its panel
    // (D1650).
    const path = new URL(url, location.href).pathname;
    const shuts = st.right !== null && (path === TASKS_PATH || isBotsPath(path));
    const shut = () => void (shuts && openRightView(null, "replace"));
    const urls = st.order.map((id) => st.tabs.get(id)?.url ?? HOME_URL);
    const plan = planOpen(urls, url, st.order.indexOf(st.active));
    if (plan.kind === "activate") {
      const id = st.order[plan.index];
      // Already there (the tab on screen, at that address): no arrival.
      const moves = id !== st.active || plan.navigate;
      activate(id, "push");
      const riding = armFor(id, url, !plan.navigate, armed);
      // The tab's hop pushes an entry of its own: the panel closes in the
      // switch's entry first, or Back would land on this tab with it open
      // (Bugbot on #2925).
      if (plan.navigate && shuts) void openRightView(null, "replace").then(() => navigateTab(id, url, opts?.call, riding));
      else if (plan.navigate) navigateTab(id, url, opts?.call, riding);
      else {
        // Already on the page but not loaded yet: armed at its first location.
        if (riding) pend(id, riding, null);
        if (moves) shut();
      }
      return;
    }
    const t = addTab(url);
    const riding = armFor(t.id, url, false, armed);
    if (riding) pend(t.id, riding, null);
    activate(t.id, "push");
    shut();
  };

  // A NEW TAB (WS-44, the strip's + and ⌘T): the + menu of kinds (owner,
  // 2026-12-01 — it was the `/new-tab` page in a tab of its own), the
  // keyboard taken out of whichever frame held it so the arrows walk the menu.
  const newTab = (): boolean => {
    // The search is up over the window (SPEC §57): the keys are its own.
    if (isSearchOpen()) return true;
    // The left bar's copy of the menu is up (D1616): the same menu, already
    // open, with the keyboard on it. A second one over it would leave two
    // menus up and two answers to where the keys go when they close
    // (Bugbot on #2867). A PREVIEW of it (the pointer resting on the bar's
    // +, D1621) is held by the key instead of ignored: the reader asked for
    // the menu, and it must not go when the pointer moves on.
    if (railMenu) {
      setRailHold((n) => n + 1);
      return true;
    }
    // Pressed inside a tab's frame: that frame gets the keyboard back if the
    // menu closes with nothing picked (`menuReturn`).
    const from = document.activeElement;
    menuReturn.current = from instanceof HTMLIFrameElement ? from : null;
    window.focus();
    setNewMenuAt(null);
    setNewMenu(true);
    return true;
  };

  // THE IN-APP SEARCH'S KEY (SPEC §57), from this document or any frame: it
  // toggles the one search this document draws over the whole window. Not
  // over a modal or an overlay (the asking document's, or this one's — a
  // Tasks dialog); the + menu up gives way to it, as
  // its own Search row does, and leaves the keyboard to the search.
  const searchKey = (chord: SearchChord, blocked: boolean, from?: Element | null): boolean => {
    if (!chordMatches(chord, searchHotkey())) return false;
    if (isSearchOpen()) {
      closeSearch();
      return true;
    }
    if (newMenu || railMenu) {
      // The menu goes either way; the search opens only where nothing else
      // is up — the same rule as below, minus the menu itself (a Tasks
      // dialog a tab asked for meanwhile).
      const hostOrigin = !from || from.ownerDocument === document;
      if ((!hostOrigin && blocked) || R.desk.current || modalUpIn(document, ".ws-newmenu")) {
        setNewMenu(false);
        setRailMenu(false);
        return true;
      }
      menuToSearch.current = true;
      setNewMenu(false);
      setRailMenu(false);
    } else if (blocked || searchBlockedIn(document)) return false;
    // What had the keyboard where the key was pressed, noted before this
    // document takes it: a close walks back down to it (the tab, the app page
    // inside it, its field).
    openSearch(from);
    window.focus();
    return true;
  };

  // A picked row opens as a NEW TAB by the open rules (a page already in a
  // tab is switched to: Home is the Home tab, and the Bots page, a bot
  // included, the Bots tab, WS-50).
  const openSearchRow = (row: LauncherRow): boolean => {
    // A TASK opens as the left +'s Tasks list opens it — its chat in the
    // panel (rail-menu-tasks) — when that list holds it; else as a press in
    // the Tasks tab does (WS-49): its chat door into the panel, which asks
    // before it replaces a chat holding unsent words (`openInNewTab`); a task
    // with no chat yet, its other door or its folder (the notification's
    // rule); else the Tasks page on its chat.
    if (row.kind === "task") {
      const rail = railMenuTasks();
      if (rail && rail.items().some((it) => it.key === row.path)) {
        rail.pick(row.path);
        return false;
      }
      const t = row.task;
      const door = t
        ? { ...t, session_id: t.session_id || "", target: t.target || "", project: t.project || "", status: (t.status || "done") as Task["status"] }
        : null;
      const url = (door && (taskChatDoor(door) ?? taskHref(door) ?? folderHref(door))) || row.url;
      if (url && !openInNewTab(url)) open(url, { newTab: true });
      return false;
    }
    // A URL typed into Cmd+K opens a browser tab on it (not a blank page): the
    // view offers `weburl` with the raw address; the browser page is built here.
    if (row.kind === "weburl" && row.url) {
      open(browserPageUrl(row.url, { profile: profileOf(location.href) }), { newTab: true });
      return false;
    }
    // A PAGE row (Cmd+K's Pages) that is a settings page (Preferences group,
    // Skills, Claude Code, Templates) opens the settings modal on it, as the
    // settings menu does, never a blank tab.
    if (row.kind === "page" && row.url && isSettingsModalHref(row.url)) {
      if (openSettingsModal(row.url)) return true;
    }
    const url = row.home ? (row.kind === "bots" ? "/bots" : "/home") : row.url;
    if (url) open(url, { newTab: true });
    return false;
  };

  // What a new tab's page lists to switch to: every other tab, plain data.
  const openTabs = (from: Window): WsOpenTab[] =>
    st.order.flatMap((id, i) => {
      const t = st.tabs.get(id);
      if (!t || frames.get(id)?.contentWindow === from) return [];
      const kind = tabKindOf(t.url, t.place);
      return [{ id, label: labelOf(t), url: t.url, kind, icon: tabIconOf(kind, t.icon), canvas: tabCanvasName(t.url), home: isHomeUrl(t.url) }];
    });

  // A NEW TAB'S "SWITCH TO TAB" (Notion's): that tab shows and the empty new
  // tab goes, one history step — Back brings the new tab back, shown.
  const switchToTab = (from: Window, id: string) => {
    if (!st.tabs.has(id)) return;
    const fromId = st.order.find((x) => frames.get(x)?.contentWindow === from);
    if (fromId === id) return;
    const t = fromId ? st.tabs.get(fromId) : undefined;
    if (!fromId || !t || t.pinned || !isNewTabUrl(t.url)) {
      activate(id, "push");
      return;
    }
    st.order = st.order.filter((x) => x !== fromId);
    dropTab(fromId);
    activate(id, "none");
    pushMirror();
    rerender();
  };

  // A TAB GOES; ITS FRAME WAITS FOR WHAT ITS PAGE OWES (WS-46). Unmounting
  // the frame kills its document, and a canvas page's queued relays (the
  // workbench's last edits on their way to the clone) with it. A page that
  // says it owes work (`tabCloseHold`) keeps its frame — hidden, unwired, in
  // no strip — until that settles or TAB_CLOSE_WAIT_MS ran out; every other
  // tab's frame is dropped at once, as before.
  const dropTab = (id: string) => {
    dropTabDialog(frames.get(id)?.contentWindow);
    unwire(id);
    wiring.delete(id);
    const t = st.tabs.get(id);
    st.tabs.delete(id);
    R.places.delete(id);
    R.arms.delete(id);
    R.tabArms.delete(id);
    const owed = t ? tabCloseHold(frames.get(id)?.contentWindow) : null;
    if (!t || !owed) {
      st.mounted = st.mounted.filter((x) => x !== id);
      return;
    }
    retiring.set(id, t);
    void settledWithin(owed, TAB_CLOSE_WAIT_MS).then(() => endRetiring(id));
  };
  const endRetiring = (id: string) => {
    if (!retiring.delete(id)) return;
    st.mounted = st.mounted.filter((x) => x !== id);
    rerender();
  };
  // A TAB OPENED (OR RESTORED) ON A PAGE WHOSE CLOSED FRAME IS STILL KEPT
  // waits for it: its own frame mounts once the kept one has gone (the
  // render below), so the page never has two frames and nothing the kept
  // one owes is cut off (WS-46). At most TAB_CLOSE_WAIT_MS. A tab whose
  // frame already stands (it navigated there by itself) is left alone.
  const waitsForKept = (id: string, t: Tab): boolean =>
    !frames.has(id) && pageIsKept(t.url, Array.from(retiring.values(), (r) => r.url));

  const close = (id: string) => {
    const idx = st.order.indexOf(id);
    // Home (tab 0) never closes; every other tab does, the last one too —
    // Home is then the page (owner, 2026-12-03: "home will always be
    // there").
    if (idx <= 0) return;
    const wasActive = id === st.active;
    const nextIdx = neighborAfterClose(idx, st.order.length);
    st.order = st.order.filter((x) => x !== id);
    dropTab(id);
    if (wasActive) activate(st.order[nextIdx] ?? st.order[0], "none");
    pushMirror();
    rerender();
  };

  // A CLOSE THE READER MADE (a ×, ⌘W, Delete, the menu's Close, the tab
  // search's ×) goes on the recently closed list first (WS-60): its page, its
  // index, its pin, this window. Not a close the host makes on its own (a tab
  // yielding to another on its page, a mode switch).
  // A PINNED TAB THE READER CLOSED IS UNPINNED EVERYWHERE (WS-58): it leaves
  // the shared list, and every other window closes it too — told after it
  // left this strip, so the close stays one history step of its own. Only
  // here: a close the host makes on its own never unpins.
  // The push is CHAINED (`closedChain`): a ⌘⇧T pressed right after waits for
  // it, so it never pops an older entry.
  const closeByUser = (id: string) => {
    const t = st.tabs.get(id);
    const index = st.order.indexOf(id);
    if (t && index > 0) {
      const entry = { url: t.url, index, pinned: t.pinned, window: WINDOW_ID };
      closedChain.current = closedChain.current.then(() => pushClosedTab(entry)).then(noop, noop);
    }
    close(id);
    if (t?.pinned && index > 0) unshare(pinKey(t));
  };

  // A TAB A CHAT IS WORKING IN (it wears the drive mark) asks first (D1818):
  // the close stops that step.
  const [closeAsked, setCloseAsked] = useState<string | null>(null);
  const closeUnlessDriven = (id: string) => {
    if (browserCtl.current?.drivenTabs(runningChats(taskRows)).has(id)) setCloseAsked(id);
    else closeByUser(id);
  };

  // A CLOSE ASKED FOR (a ×, Delete on the strip, ⌘W): an unpinned tab goes; a
  // PINNED one only on a second ask within PINNED_CLOSE_MS (owner, 2026-12-02:
  // "by double pressing ⌘W"), the first saying so; Home never (`closeAsk`).
  // True when the ask was this strip's to answer: on Home while other tabs
  // stand it is answered and does nothing — one ⌘W must not close the
  // window and every tab with it — and only on Home alone is it false, so
  // ⌘W falls through to the window's own Close.
  // `keyName`: what to press again — ⌘W, or Delete on the strip.
  const requestClose = (id: string, keyName: string = MOD_KEY): boolean => {
    const t = st.tabs.get(id);
    if (!t) return false;
    const ask = closeAsk(st.order.indexOf(id), st.order.length);
    if (ask !== "close") return ask === "hold";
    if (!t.pinned) {
      closeUnlessDriven(id);
      return true;
    }
    const armed = R.pinClose;
    if (armed && armed.id === id && Date.now() - armed.at < PINNED_CLOSE_MS) {
      R.pinClose = null;
      dismissPopup(armed.notice);
      closeUnlessDriven(id);
      return true;
    }
    if (armed) dismissPopup(armed.notice);
    const notice = notify({ title: `Press ${keyName} again to close this pinned tab`, tone: "info" });
    R.pinClose = { id, at: Date.now(), notice };
    return true;
  };

  // PIN / UNPIN (the tab's menu; Chrome's): a pinned tab joins the end of the
  // pinned group, an unpinned one goes to the start of the rest. Not a
  // history step — Back never pins or unpins (the traversal keeps live pins).
  // THE PINS ARE EVERY WINDOW'S (WS-58): the change is this window's at
  // once and the shared list's — every other window follows (`onShared`):
  // a pin joins their pins at the same place, an unpinned one leaves them
  // (it stays here, this window's own tab).
  const setPinned = (id: string, on: boolean) => {
    const t = st.tabs.get(id);
    // Home stays tab 0, pinned: nothing is pinned before it.
    if (!t || t.pinned === on || st.order.indexOf(id) <= 0) return;
    // Only a page the list can hold, and not past its size.
    if (on && (!isPinnableUrl(t.url) || pinnedCount() - 1 >= MAX_SHARED_PINS)) return;
    // Not a page already pinned in another of its modes (`samePin`):
    // the list holds one pin per page, and a second pin here would lose to
    // that one at the next reconcile — closed, later, for no reason shown.
    if (on && pinnedElsewhere(id, t.url)) return;
    const rest = st.order.filter((x) => x !== id);
    const pins = rest.filter((x) => st.tabs.get(x)?.pinned).length;
    const key = on ? t.url : pinKey(t);
    t.pinned = on;
    t.pin = on && isBrowserUrl(t.url) ? t.url : null;
    rest.splice(pins, 0, id);
    st.order = rest;
    if (on) shareAt(key, pins - 1);
    else unshare(key);
    replaceMirror();
    rerender();
  };

  // Is `url`'s page pinned already — in the list, or by another tab here?
  const pinnedElsewhere = (id: string, url: string): boolean => {
    if (sharedPins()?.some((u) => samePin(u, url))) return true;
    return st.order.some((x) => {
      const o = x === id ? undefined : st.tabs.get(x);
      return !!o?.pinned && samePin(pinKey(o), url);
    });
  };

  // The shared list's edits: a pin put at `at` (after Home), one let go, and
  // the pins' order as this window now has it.
  // Each is ONE op on the server's list (shared-pins `changeSharedPins`),
  // in the list's own spelling of a pin (`pinSpelling`).
  const shareAt = (url: string, at: number) => {
    const list = sharedPins();
    if (list?.some((u) => samePin(u, url))) return;
    void changeSharedPins({ op: "add", url, index: Math.max(0, at) });
  };
  // `_panel` pin moves held until the list is read (`migratePanelPin`).
  const panelMoves = useRef(new Map<string, string>()).current;
  const unshare = (url: string) => {
    const urls = new Set([pinSpelling(sharedPins(), url), url, ...pinSpellingsOf(url)]);
    // A `_panel` pin whose move to this landing still waits on the list
    // (`panelMoves`) goes with it, sentinel spelling and all — or the move
    // would pin the landing again once the list is read.
    for (const [from, to] of panelMoves) {
      if (!samePinnedPage(to, url)) continue;
      panelMoves.delete(from);
      for (const u of [from, ...pinSpellingsOf(from)]) urls.add(u);
    }
    void changeSharedPins({ op: "remove", urls: [...urls] });
  };
  // The order names each pin by the list's STORED spelling (`pinSpellingsOf`:
  // a stored `#hash` the shown list drops), else the shown one.
  const shareOrder = () => {
    const pins = pinnedCount();
    const list = sharedPins();
    const pinOf = (id: string) => {
      const t = st.tabs.get(id);
      return t ? pinKey(t) : "";
    };
    const spell = (url: string) => pinSpellingsOf(url)[0] ?? pinSpelling(list, url);
    const local = st.order.flatMap((x, i) => (i > 0 && i < pins ? [spell(pinOf(x))] : []));
    void changeSharedPins({ op: "order", urls: local.filter(isPinnableUrl) });
  };
  // A RETIRED `_panel` PIN'S REDIRECT LET STAND (`readTab`): the list takes
  // the landing in its place (`panelPinMigration`), so every window keeps
  // that tab as the pin. Before the list is read, held until it is.
  const migratePanelPin = (from: string, to: string) => {
    const list = sharedPins();
    if (list === null) {
      panelMoves.set(from, to);
      return;
    }
    const ops = panelPinMigration(list, pinSpellingsOf(from), from, to);
    const sentinel = ops.flatMap((op) => (op.op === "remove" ? op.urls.slice(0, 1) : []))[0];
    for (const op of ops) {
      const sent = changeSharedPins(op);
      // An add the server never took must not leave the page unpinned: the
      // sentinel goes back at its seat (a no-op where its remove failed too).
      if (op.op === "add" && sentinel !== undefined) {
        const seat = op.index;
        void sent.then((ok) => {
          if (!ok) void changeSharedPins({ op: "add", url: sentinel, index: seat });
        });
      }
    }
  };
  // THE BOOT'S OWN PINS join the list (add-only: every restored window brings
  // its own, none drops another's); until the server has answered, a list
  // without them is no word that they went (`pinBoot.protect`).
  const shareBootPins = () => {
    const extra = pinBoot.merge;
    if (!extra) return;
    pinBoot.merge = null;
    pinBoot.protect = extra;
    // The list not read yet: a browser pin of the URL may be one of its own
    // that browsed on (`mergePins`), so it is not added blind.
    const known = sharedPins() !== null;
    void changeSharedPins({ op: "merge", urls: extra.filter((u) => isPinnableUrl(u) && (known || !isBrowserUrl(u))) }).then(() => {
      if (pinBoot.protect === extra) pinBoot.protect = [];
    });
  };

  // ANOTHER WINDOW CHANGED THE PINS (or a re-read found them changed, or the
  // server answered): this strip follows (`applyPins`) — a pin it no longer
  // has closes here as a close would, the shown tab moving to its neighbour.
  // Except a pin this window made that the server never took ("reverted": an
  // op of ours failed; `kept`, its pins) and its boot's own pins while their
  // merge is out: those stay, as the window's own tabs.
  const onShared = (heard: string[], how: PinsHow, kept: readonly string[] = []) => {
    // `_panel` pins that redirected before the list was read move now, so
    // the list applied names their landings (`migratePanelPin`).
    const moves = [...panelMoves];
    panelMoves.clear();
    for (const [from, to] of moves) migratePanelPin(from, to);
    const list = moves.length ? (sharedPins() ?? heard) : heard;
    const protect = how === "reverted" ? [...pinBoot.protect, ...kept] : pinBoot.protect;
    const orphan = (url: string): "close" | "demote" => (protect.some((u) => samePin(u, url)) ? "demote" : "close");
    const before = st.order.slice();
    const done = applyPins(st, list, orphan);
    if (!done) return;
    if (done.gone.length) {
      const goneActive = done.gone.includes(st.active);
      const show = goneActive ? survivorNear(before, before.indexOf(st.active), (x) => st.order.includes(x)) : null;
      for (const x of done.gone) dropTab(x);
      if (goneActive) activate(show ?? st.order[0], "none");
    }
    replaceMirror();
    syncTitle();
    rerender();
  };

  // DRAGGED IN THE STRIP (WS-59): Chrome's rules (`clampReorder`) — Home never
  // moves, a pin among the pins (the shared order: every window), any other
  // among this window's own tabs. The URL follows as a replace, never a
  // history step; the shown tab stays shown.
  const reorder = (id: string, to: number) => {
    const from = st.order.indexOf(id);
    const dest = clampReorder(st.order.length, pinnedCount(), from, to);
    if (from <= 0 || dest === from) return;
    st.order = moveItem(st.order, from, dest);
    if (st.tabs.get(id)?.pinned) shareOrder();
    replaceMirror();
    rerender();
  };

  // ⌘⇧T (WS-61): the newest entry of the recently closed list — a tab back
  // into THIS window's strip at its old place (`planReopen`: a page already
  // here is shown, never opened twice; a pin comes back a pin, in every
  // window), a window as a new window. True: the host takes the press
  // whether or not anything is left to reopen.
  const reopenClosed = (): boolean => {
    const popped = closedChain.current.then(() => popClosed());
    closedChain.current = popped.then(noop, noop);
    void popped.then(
      (entry) => {
        if (!entry) return;
        if (entry.kind === "window") openClosedWindow(entry.path);
        else live.current.reopenTab(entry);
      },
      () => undefined,
    );
    return true;
  };
  const reopenTab = (entry: ClosedTab) => {
    const urls = st.order.map((x) => st.tabs.get(x)?.url ?? HOME_URL);
    const keys = st.order.map((x) => {
      const t = st.tabs.get(x);
      return t ? pinKey(t) : HOME_URL;
    });
    // Pinning past the cap does nothing (as the pin menu): a closed pin then
    // comes back as this window's own tab — only when it would ADD a pin; a
    // pin still standing on its page is shown.
    let plan = planReopen(urls, pinnedCount(), entry, keys);
    if (plan.kind !== "activate" && entry.pinned && pinnedCount() - 1 >= MAX_SHARED_PINS) plan = planReopen(urls, pinnedCount(), { ...entry, pinned: false });
    if (plan.kind === "activate") {
      const id = st.order[plan.index];
      if (id) activate(id, "push");
      return;
    }
    if (plan.kind === "promote") {
      const id = st.order[plan.index];
      const t = id ? st.tabs.get(id) : undefined;
      if (!id || !t) return;
      t.pinned = true;
      t.pin = isBrowserUrl(t.url) ? t.url : null;
      st.order = moveItem(st.order, plan.index, plan.at);
      shareAt(t.url, plan.at - 1);
      activate(id, "push");
      return;
    }
    if (plan.pinned && !isPinnableUrl(entry.url)) return;
    stampOpen(null, entry.url);
    const t = makeTab(entry.url, undefined, undefined, undefined, plan.pinned);
    if (plan.pinned && isBrowserUrl(t.url)) t.pin = t.url;
    st.tabs.set(t.id, t);
    const order = st.order.slice();
    order.splice(plan.at, 0, t.id);
    st.order = order;
    if (plan.pinned) shareAt(t.url, plan.at - 1);
    activate(t.id, "push");
  };

  // ---- the right panel (WS-16…WS-19) ------------------------------------------
  // `st.right` is the `_right` string itself; every change goes through here.
  // A view a user action opens is a history entry; a sync is a replace.
  const setRight = (next: string | null, how: "push" | "replace", own = false, fresh = false) => {
    // A staged ask mounts anew even on the home that shows (`fresh`): the
    // mount changes, the URL does not.
    const same = next === st.right;
    if (same && !fresh) return;
    const nv = parseRight(next);
    // The chat follows an OUTSIDE change of its conversation: a kept mount of
    // that chat, else a new one (panel-chats.ts) — and a kept one brings the
    // query it was left on.
    const step = seatsFor(nv, fresh ? "fresh" : own ? "own" : "outside");
    st.right = step.query !== null && nv?.kind === "chat" ? encodeRight({ ...nv, query: step.query }) : next;
    R.rightGen += 1;
    // An ask is for the mount it was handed to: any outside change spends it.
    if (!own) R.ask = null;
    if (!same) {
      if (how === "push") pushMirror();
      else replaceMirror();
    }
    rerender();
  };

  // THE PANEL'S CHAT MOUNTS after its view became `view` (panel-chats.ts).
  const seatsFor = (view: RightView | null, how: SeatHow) => {
    const step = stepSeats(
      R.chats,
      view?.kind === "chat" ? view : null,
      how,
      () => {
        R.seatN += 1;
        return { id: "chat-" + R.seatN, n: R.seatN };
      },
      // A run's door finds the chat it became, kept or not (panel-chats.ts).
      (run) => runSessions.current.get(run),
    );
    R.chats = { seats: step.seats, shown: step.shown };
    return step;
  };

  // OPEN A VIEW (WS-16): what already shows does nothing; leaving a chat that
  // may hold unsent words asks the composer's leave guard first (it lives in
  // THIS document). Null closes the panel.
  const openRightView = (view: RightView | null, how: "push" | "replace" = "push"): Promise<boolean> => {
    const cur = parseRight(st.right);
    if (view && cur && sameRight(cur, view, (run) => runSessions.current.get(run))) {
      // THE CHAT ON SCREEN, ASKED FOR AT A TURN (a second search match line
      // of the same task): no new mount — the turn goes into its own query,
      // as its own write would, and its params store re-reads (D1608).
      const msg = view.kind === "chat" ? new URLSearchParams(view.query).get("msg") : null;
      if (msg && cur.kind === "chat") {
        const q = new URLSearchParams(cur.query);
        if (q.get("msg") !== msg) {
          q.set("msg", msg);
          chatHost.current?.write(q.toString(), "replace");
          R.chatEvents.dispatchEvent(new Event("fused:urlchange"));
        }
      }
      return Promise.resolve(true);
    }
    if (!view && !cur) return Promise.resolve(true);
    const go = () => {
      // A rail chat's place tab opened a moment ago (`joinNextRight`): this
      // change is that step's, so Back takes the tab and the chat together.
      const joined = how === "push" && performance.now() < R.joinRightUntil;
      R.joinRightUntil = 0;
      setRight(view ? encodeRight(view) : null, joined ? "replace" : how);
    };
    if (cur?.kind !== "chat") {
      go();
      return Promise.resolve(true);
    }
    return confirmLeave().then((ok) => {
      if (ok) go();
      return ok;
    });
  };

  // A STAGED ASK (WS-36): a NEW mount of the file's Claude home takes it —
  // even when that home already shows — and only that mount (`R.ask.mount`).
  const askClaude = (file: string, prompt: string, backend?: string) => {
    const view: RightView = { kind: "chat", file, query: backend ? "backend=" + encodeURIComponent(backend) : "" };
    const go = () => {
      setRight(encodeRight(view), "push", true, true);
      noteAskBackend(prompt, backend);
      if (R.chats.shown) R.ask = { file, prompt, mount: R.chats.shown };
      rerender();
    };
    if (parseRight(st.right)?.kind !== "chat") return go();
    void confirmLeave().then((ok) => {
      if (ok) go();
    });
  };

  // A SUGGESTION PILL PRESSED ON A BROWSER TAB'S PAGE (D1784): the panel
  // opens on the chat bound to that tab (its address's `chat=`) and the
  // pill's prompt goes as its next message (`stagePillFollowUp`, taken by
  // that chat once it is on screen); no chat bound, a new web chat on the
  // tab's profile folder takes it as its first message — the staged ask,
  // which starts it on the tab as the pill row's own click does.
  const runTabPill = (win: Window, prompt: string) => {
    const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
    const t = id ? st.tabs.get(id) : undefined;
    if (!id || !t || !prompt.trim()) return;
    const href = readFrameLoc(frames.get(id)) ?? t.url;
    if (!isBrowserUrl(href)) return;
    const said = liveInfo(R.places.get(id), frames.get(id))?.place as RailPlace | undefined;
    const placeNow = said ?? t.place;
    const folder = placeNow && placeNow.kind === "folder" ? placeNow.dir : config.fused_dir;
    const sid = chatOf(href);
    if (sid) {
      const view = viewForSession(sid) ?? (folder ? { kind: "chat" as const, file: folder, query: "session_id=" + encodeURIComponent(sid) } : null);
      if (view) {
        stagePillFollowUp(sid, prompt);
        void openRightView(view);
        return;
      }
    }
    if (folder) askClaude(folder, prompt);
  };

  // A CHAT A CALL STARTED FOR A BROWSER TAB (D1791/D1792): bound to the tab
  // as a chat started on it is (`attachWebChat`).
  const bindTabChat = (win: Window, sid: string) => {
    const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
    const t = id ? st.tabs.get(id) : undefined;
    if (!id || !t || !sid) return;
    const href = readFrameLoc(frames.get(id)) ?? t.url;
    if (!isBrowserUrl(href) || chatOf(href)) return;
    attachWebChat(id, sid, profileOf(href) ?? defaultProfileId(), webUrlOf(href));
  };

  // A CALL'S QUESTION IN A TAB NOT ON SCREEN (D1793): the strip marks it.
  const tabAttention = (win: Window) => {
    const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
    if (!id || id === st.active || R.attention.has(id)) return;
    R.attention.add(id);
    rerender();
  };

  // "OPEN IN CHAT" ON A QUESTION CARD (D1791): the panel on that chat.
  const openTabChat = (win: Window, sid: string) => {
    const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
    const t = id ? st.tabs.get(id) : undefined;
    if (!id || !t || !sid) return;
    const said = liveInfo(R.places.get(id), frames.get(id))?.place as RailPlace | undefined;
    const placeNow = said ?? t.place;
    const folder = placeNow && placeNow.kind === "folder" ? placeNow.dir : config.fused_dir;
    const view = viewForSession(sid) ?? (folder ? { kind: "chat" as const, file: folder, query: "session_id=" + encodeURIComponent(sid) } : null);
    if (view) void openRightView(view);
  };

  // AN ENDED CALL'S SUMMARY (D1792): the panel opens on it only when the
  // tab is the one on screen and the panel is closed; otherwise the chat's
  // own unread mark tells.
  const openCallSummary = (tab: string | null, sid: string, shown: boolean) => {
    if (!tab || !shown || tab !== st.active || parseRight(st.right)) return;
    const frame = frames.get(tab);
    const win = frame?.contentWindow;
    if (win) openTabChat(win, sid);
  };

  // A CANVAS TASK'S DOOR names only its session (classifyNav `session`): the
  // task is found in the shared listing (else the pulse) and its chat opens
  // on the right, with the door's other params (`query`: a `msg`, `run`,
  // `model`… beside the session). Null when no row has that session.
  const viewForSession = (sid: string, query?: string): RightView | null => {
    const row: (Task | TaskPulseTask) | undefined =
      readListing()?.find((t) => t.session_id === sid) ?? readTasksRows().find((t) => t.session_id === sid);
    if (!row) return null;
    const file = taskChatTarget(row);
    return file ? { kind: "chat", file, query: query || "session_id=" + encodeURIComponent(sid) } : null;
  };

  // A WEB CHAT STARTED ON TAB `id` (D1742, BT-16): the server learns its
  // origin (the address the tab was on when the message went) and the tab's
  // address carries the chat from now on. A tab closed meanwhile is only told
  // to the server.
  const attachWebChat = (id: string, sid: string, profile: string | null, web: string | null) => {
    // A chat started on a site: that site enters Recents (default D8) — not
    // a blank or search start, whose origin is only provisional.
    void attachBrowserChat({ session: sid, profile, url: web })
      .then((r) => {
        if (r?.origin?.path && !r.origin.provisional) noteSiteOpened(r.origin.path);
      })
      .catch(() => undefined);
    const t = st.tabs.get(id);
    if (!t) return;
    const frame = frames.get(id);
    const win = frame?.contentWindow ?? null;
    try {
      // Same-origin path + query (`readFrameLoc`), as every tab url is kept.
      const href = (win ? readFrameLoc(frame) : null) ?? t.url;
      if (!isBrowserUrl(href) || chatOf(href) === sid) return;
      const next = browserPageUrl(webUrlOf(href), { ...keptOf(href), chat: sid });
      // The frame's own address (its replaceState reports to `readTab`), else
      // the tab's, for a tab not loaded since a reload.
      if (win) win.history.replaceState(win.history.state, "", next);
      else {
        t.url = next;
        replaceMirror();
      }
    } catch {
      /* frame mid-navigation: the server still knows */
    }
  };

  // A CHAT OPENED FOR A SITE (default D8): every open of a web chat's tab
  // (`/browser?…&chat=<session>`: a left rail ring, a Tasks row's double-click
  // or Open, a place tag) puts its origin site file in Recents.
  const noteWebChatSite = (url: string) => {
    if (!isBrowserUrl(url)) return;
    const sid = chatOf(url);
    if (!sid) return;
    const row = readTasksRows().find((t) => t.session_id === sid) ?? readListing()?.find((t) => t.session_id === sid);
    if (row?.web && isSiteFile(row.target)) noteSiteOpened(row.target);
  };

  // THE PROFILE OF THE WEB CHAT THE RIGHT PANEL SHOWS (D1742; scope D3), or
  // null: no chat there, or one that is no web chat.
  const panelWebProfile = (): string | null => {
    const v = parseRight(st.right);
    const sid = v?.kind === "chat" ? new URLSearchParams(v.query).get("session_id") : null;
    if (!sid) return null;
    const row = readTasksRows().find((t) => t.session_id === sid) ?? readListing()?.find((t) => t.session_id === sid);
    return row?.web?.profile ?? null;
  };

  // A CHAT DOOR THAT ASKED FOR BOTH PANES (`_pane=both`, classifyNav `both`):
  // the file on the LEFT and the chat in the panel, the way a fresh arrival on
  // the same URL splits (`splitArrival`) and the two steps the rail takes by
  // hand (`showPlaceTab` + `openChat`). The left REUSES a tab already on that
  // page whatever its query — the rail's `showPlaceTab` rule — so a press while
  // that file is already open does not pile up a second tab of it each time
  // (Akshil 2026-12-22); only a page not open yet makes a tab. One helper so
  // the host's own doors (`openHref`) and a frame's hop (`takeHop`) agree.
  const bothPanesPath = (u: string): string => {
    const p = u.replace(/[?#].*$/, "").replace(/\/+$/, "");
    try { return decodeURIComponent(p); } catch { return p; }
  };
  // A WEB CHAT'S PLACE is its browser tab (D1742; claude-rail `webChatHref`, the
  // rail's own door), never its site file: that file turns itself into a
  // `/browser` tab naming no chat (SiteFileGate), so no later press found it
  // and each one made another tab. The open rules show the tab already on this
  // chat, wherever it has browsed to since.
  // One history step for both (`joinRightUntil`) when the left moved. Null: no
  // chat in the door; else whether the panel went (`openRightView`).
  const openChatBothPanes = (url: string): Promise<boolean> | null => {
    const { keep, right } = splitArrival(url);
    if (right?.kind !== "chat") return null;
    const sid = new URLSearchParams(right.query).get("session_id");
    // Either store may be the first to know the chat is a web one.
    const rows = [...(readListing() ?? []), ...readTasksRows()].filter((t) => !!sid && t.session_id === sid);
    const web = rows.map(webChatHref).find((href) => href !== null);
    // A CANVAS CHAT'S PLACE is its canvas page, on its node when it has one
    // (`placeTabHref`, the rail's door), not the clone's folder.
    const canvasRow = rows.find((t) => t.canvas);
    const canvas = canvasRow ? placeTabHref(canvasRow) : null;
    const was = st.active;
    let moved = false;
    if (web) {
      moved = chatOf(st.tabs.get(was)?.url ?? HOME_URL) !== sid;
      if (moved) open(web);
    } else if (canvas) {
      // Already on screen: its view is left as it stands (`showPlaceTab`).
      moved = bothPanesPath(st.tabs.get(was)?.url ?? HOME_URL) !== bothPanesPath(canvas);
      if (moved) open(canvas);
    } else {
      const want = bothPanesPath(keep);
      const on = (id: string) => bothPanesPath(st.tabs.get(id)?.url ?? HOME_URL) === want;
      const onIt = on(st.active) ? st.active : st.order.find(on);
      if (onIt === undefined) open(keep);
      else if (onIt !== st.active) activate(onIt, "push");
      moved = st.active !== was;
    }
    if (moved) R.joinRightUntil = performance.now() + 1500;
    return openRightView(right);
  };

  // WHERE A URL GOES (WS-15): the host sink, the rail's and the panel's doors.
  // A hop the PANEL takes answers whether it went (`openRightView`: a chat
  // there may refuse the leave) — what a rail card's Open waits for before it
  // lets its pin go (ClaudeRail `onOpenChat`); a page's hop answers nothing.
  // `from`: the window of the page that asked (workspace-bridge
  // `openInWorkspace`) — a hop on that tab's own page stays in it (D1585).
  const openHref = (raw: string, opts?: { newTab?: boolean; call?: NavCall; from?: Window }): Promise<boolean> | void => {
    // A HOP WHILE THE TASKS FORM IS UP is the form's own (it covers the
    // window): its task's chat, "Back to chat", Open in Tasks. The form goes
    // and the keyboard follows the hop, not back to its tab (WS-49) — ONCE
    // THE HOP WENT. A hop the panel takes may be refused (the chat there
    // holds unsent words and the reader keeps them): the form stays then,
    // or it was closed for a hop that never happened (Bugbot on #2596).
    const leaveForm = () => tellLater(R.desk.leave(), false);
    // Asked BEFORE the open (which moves the strip): would it navigate the
    // tab whose page asked for the form up?
    const formAskerMovedBy = (url: string): boolean => {
      const d = R.desk.current;
      if (!d || d.req.kind !== "form") return false;
      const urls = st.order.map((id) => st.tabs.get(id)?.url ?? HOME_URL);
      const self = st.order.findIndex((x) => frames.get(x)?.contentWindow === d.win);
      return openMovesTab(urls, url, self);
    };
    const thenLeave = (went: Promise<boolean>) =>
      went.then((ok) => {
        if (ok) leaveForm();
        return ok;
      });
    const n = normalizeOpenUrl(raw, location.href);
    if (n && n.kind === "same" && !opts?.newTab && !isWizard(n.url)) {
      const place = classifyNav(n.url);
      // A click the PANEL takes opens no page, so the arm the sidebar made for
      // it (a favourite that is a chat door) has nothing to ride
      // on: it goes here, as `open` takes it — or the next page opened at that
      // address would read as following the bookmark (WS-38).
      // A WEB CHAT'S DOOR is a chat door like any other (D1742): the panel
      // only; its tab comes with the doors that bring a chat's place
      // (claude-rail `showPlaceTab`, `openPlaceAndChat`).
      if (place.side === "right") {
        takeArmedHandoff();
        // Both panes when the door asked (`openChatBothPanes`): the file on the
        // left without piling up a duplicate tab, the chat in the panel.
        const both = place.both ? openChatBothPanes(n.url) : null;
        if (both) return thenLeave(both);
        return thenLeave(openRightView(place.view));
      }
      if (place.side === "session") {
        const view = viewForSession(place.sessionId, place.query);
        if (view) {
          takeArmedHandoff();
          return thenLeave(openRightView(view));
        }
      }
    }
    // A page's hop answers nothing: the form goes with it — when the hop
    // moves the tab that asked for the form off where it stands (the open
    // rules, `openMovesTab`; the wizard takes the whole window). A hop that
    // only shows or appends ANOTHER tab (a sidebar link to an open tab), or a
    // foreign address (a browser window), leaves that tab on its page: the
    // form stays.
    if (n && n.kind === "same" && (isWizard(n.url) || formAskerMovedBy(gitSideAsMode(n.url)))) leaveForm();
    // A HOP ON THE ASKING TAB'S OWN PAGE stays in that tab (D1585): App
    // Doctor's "Open in git" on a folder's listing is its Git mode.
    if (n && n.kind === "same" && opts?.from && !isWizard(n.url) && !ownTabKind(n.url)) {
      const self = st.order.findIndex((x) => frames.get(x)?.contentWindow === opts.from);
      if (self >= 0 && hopInTab(self, gitSideAsMode(n.url), undefined, true) !== null) return;
    }
    // `_side=git` opens the page in its Git mode (`open`, WS-25).
    open(raw, opts);
  };

  // AN IN-APP PAGE ASKED FOR "IN A NEW TAB" (§56 WS-51): an "Open in new
  // tab", a ⌘ / middle click, a native new-window open. A chat door goes where
  // it always goes (the panel, WS-15); every other page by the open rules
  // with `newTab` (a tab already on it is shown; Tasks and Bots their own
  // tab). False for what is no in-app page: the caller keeps its own way.
  const openInNewTab = (raw: string): boolean => {
    const url = tabPageUrl(raw, location.href);
    if (url === null) return false;
    const place = classifyNav(url);
    if (place.side === "right" || (place.side === "session" && viewForSession(place.sessionId))) void openHref(url);
    else void openHref(url, { newTab: true });
    return true;
  };

  // A HOP TAB `self`'s OWN PAGE MAKES TO `url` (D1585): null when it leaves
  // the page (cross-page: the caller opens it by the open rules — a new tab,
  // or the tab already on that address); else it stays in this tab, and the
  // answer is whether the host took it — true when another tab already
  // showed that page and was shown instead (WS-46: a crumb or a Git switch
  // onto a page another tab holds; the asking tab stays where it is), or the
  // host moved the tab itself (`navigate`: the page did not push it, or a
  // `_side=git` the page would push as it is); false: the page goes there
  // itself, its leave guard asking first.
  const hopInTab = (self: number, url: string, hint: HopHint | undefined, navigate: boolean): boolean | null => {
    const id = st.order[self];
    const asker = id === undefined ? undefined : st.tabs.get(id);
    if (!asker || !hopStaysInTab(asker.url, url, hint, asker.pinned)) return null;
    const urls = st.order.map((x) => st.tabs.get(x)?.url ?? HOME_URL);
    const hit = tabAlreadyOn(urls, self, url);
    if (hit !== -1) {
      // …and a hop that only asks that tab for another mode switches it by
      // its page's own switch (its edits flushed first), not by a load.
      const mode = modeOnlyHop(urls[hit], url);
      const other = st.order[hit];
      if (mode !== null) showOnMode(modeHost, other, mode, stripHash(url));
      else {
        activate(other, "push");
        if (showNavigates(urls[hit], url)) navigateTab(other, url);
      }
      return true;
    }
    if (!navigate) return false;
    navigateTab(id, url);
    return true;
  };

  // A FRAME'S HOP (workspace-bridge `takeHop`): true when the host took it.
  // `hint`: what the hop's call says of it (a folder, a replace) — the tab's
  // own page decides whether it stays in its tab (`hopStaysInTab`, D1585).
  const takeHop = (raw: string, role: WsRole, win?: Window, hint?: HopHint): boolean => {
    const n = normalizeOpenUrl(raw, location.href);
    if (!n || n.kind !== "same" || isWizard(n.url)) return false;
    // Preferences is only ever the modal (settings-modal.ts), never a tab.
    if (isAlwaysModalHref(n.url)) {
      openSettingsModal(n.url);
      return true;
    }
    // `_side=git` is the page's Git mode here (WS-25): opened as that, or the
    // frame would push the `_side` it never draws.
    const url = gitSideAsMode(n.url);
    const gitSide = url !== n.url;
    const self = win ? st.order.findIndex((x) => frames.get(x)?.contentWindow === win) : -1;
    // THE TASKS AND THE BOTS PAGE ARE EACH A TAB OF ITS OWN (WS-49, WS-50): a
    // hop to one from any other page opens it by the open rules — that tab,
    // or a new one — and the page that asked stays where it is. Only that
    // tab moves itself on it: the Tasks tab (a host navigation re-run inside
    // it, its own `?peek=` spent), the Bots tab (another bot, its Apps, its
    // own landing on the selected bot) — and its address follows, as any
    // tab's.
    const own = ownTabKind(url);
    if (own) {
      const at = self >= 0 ? st.tabs.get(st.order[self])?.url : undefined;
      if (role === "tab" && at !== undefined && ownTabKind(at) === own) return false;
      open(url);
      return true;
    }
    const place = classifyNav(url);
    if (place.side === "right") {
      // Both panes when the door asked (`_pane=both`): the panel's Recent chats
      // press hops here as a frame (`role:"panel"`), where without this a chat
      // door opened the panel ONLY and left the main pane where it was (Akshil
      // 2026-12-22). `openChatBothPanes` reuses the file's tab, no duplicate.
      if (place.both && openChatBothPanes(url)) return true;
      void openRightView(place.view);
      return true;
    }
    if (place.side === "session") {
      const view = viewForSession(place.sessionId, place.query);
      if (view) {
        void openRightView(view);
        return true;
      }
    }
    // From the panel, every page opens on the left (never inside the panel):
    // a new tab, or the tab already on it.
    if (role === "panel") {
      open(url);
      return true;
    }
    // A frame the host cannot place (gone mid-hop): its own push, unless it
    // would push the `_side`.
    if (self < 0) {
      if (!gitSide) return false;
      open(url);
      return true;
    }
    // A HOP ON THE TAB'S OWN PAGE stays in it (a pinned tab's — Home's — only
    // on its very page, WS-7); one to ANOTHER PAGE opens by the open rules,
    // and this tab stays where it is (D1585).
    const inTab = hopInTab(self, url, hint, gitSide);
    if (inTab !== null) return inTab;
    open(url, { newTab: true });
    return true;
  };

  // A TAB SWITCHING ITS OWN MODE ONTO A PAGE ANOTHER TAB SHOWS (WS-46,
  // workspace-bridge `takeModeSwitch`): asked before the switch; the rules
  // are mode-switch-host's — that tab shown, its page asked to switch by its
  // own path when the pick is another mode, the asking tab left as it is.
  const modeHost: ModeSwitchHost = {
    ids: () => st.order.slice(),
    urls: () => st.order.map((x) => st.tabs.get(x)?.url ?? HOME_URL),
    selfOf: (win) => st.order.findIndex((x) => frames.get(x)?.contentWindow === win),
    activeId: () => st.active,
    frame: (id) => {
      const f = frames.get(id);
      return f ? { win: f.contentWindow, loaded: wireOf(id).loaded } : null;
    },
    navigateTab: (id, url, replace) => navigateTab(id, url, replace ? { fn: "navigateUrl", url, opts: { replace: true } } : undefined),
    activate: (id, how) => activate(id, how),
    close: (id) => close(id),
  };
  const takeModeSwitch = (win: Window, raw: string, defaultMode: string, how?: "dry" | "settle"): boolean => {
    const n = normalizeOpenUrl(raw, location.href);
    if (!n || n.kind !== "same") return false;
    return takeModeSwitchOf(modeHost, win, n.url, defaultMode, how);
  };

  // A TAB BOOTING ON A CHAT DOOR (WS-25, workspace-lib `splitArrival`).
  const adoptArrival = (win: Window, url: string): string | null => {
    // A TAB BOOTING ON PREFERENCES (one from before it was only ever the
    // modal: a restored session, a reopened tab) closes, and the modal opens
    // on its page. The frame shows Home until it goes.
    if (isAlwaysModalHref(url)) {
      const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
      openSettingsModal(url);
      if (id) setTimeout(() => live.current.close(id), 0);
      return HOME_URL;
    }
    const shown = frames.get(st.active)?.contentWindow === win;
    const { keep, right } = splitArrival(url);
    // A CANVAS PAGE NAMING A SESSION stays a canvas tab (the page is real) and
    // shows that task's chat on the right too (WS-34) — once the listing has
    // the task, which a booting window may not yet. The tab keeps the canvas
    // without the session.
    const place = classifyNav(url);
    if (place.side === "session") {
      if (shown && st.right === null) adoptSession(place.sessionId, st.active, place.query);
      return keep;
    }
    // No chat — but a `_side=git` is kept as the page's Git mode.
    if (!right) return keep === url ? null : keep;
    // An explicit `_right` (a reload) wins over a tab's old door.
    if (shown && st.right === null) void openRightView(right, "replace");
    return keep;
  };

  // The session's chat on the right as soon as a row names it; given up after
  // a while, once the panel changed at all meanwhile (opened on anything
  // else — even if closed again since), or once the tab that asked (`origin`)
  // is closed: its chat is not opened beside another tab's page.
  const adoptSession = (sid: string, origin: string, query?: string) => {
    const now = viewForSession(sid, query);
    if (now) {
      void openRightView(now, "replace");
      return;
    }
    const gen = R.rightGen;
    let done = false;
    let unsub: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      done = true;
      unsub?.();
      if (timer) clearTimeout(timer);
    };
    // Subscribing replays the held listing synchronously: `stop` copes.
    unsub = subscribeListing(() => {
      if (done) return;
      if (R.rightGen !== gen || S.current?.right !== null || !S.current?.tabs.has(origin)) return stop();
      const view = viewForSession(sid, query);
      if (!view) return;
      stop();
      void live.current.openRightView(view, "replace");
    });
    if (done) unsub();
    else timer = setTimeout(stop, 30_000);
  };

  // A TAB'S PAGE SAYS WHERE ITS RAIL STANDS (WS-20). Plain data, cloned out
  // of the frame's realm; an unchanged publish keeps the old object, so the
  // rail's memoised derivations hold.
  const publishPlace = (win: Window, info: WsPublishedPlace | null) => {
    const id = st.order.find((x) => frames.get(x)?.contentWindow === win);
    if (!id) return;
    const doc = docOf(win);
    if (!info) {
      if (R.places.get(id)?.doc !== doc) return;
      R.places.delete(id);
    } else {
      let json: string;
      try {
        json = JSON.stringify(info);
      } catch {
        return;
      }
      const was = R.places.get(id);
      if (was && was.doc === doc && was.json === json) return;
      const clean = JSON.parse(json) as WsPublishedPlace;
      R.places.set(id, { doc, info: clean, json });
      // Remembered with the tab (its entry carries it across a reload).
      const t = st.tabs.get(id);
      if (t) {
        t.place = asRailPlace(clean.place);
        replaceMirror();
      }
    }
    // Every tab's place rides the rail (the others faded, WS-27).
    rerender();
  };

  // The panel chat's params are `_right`'s (panel-params.ts).
  const chatHost = useRef<PanelParamsHost | null>(null);
  const runSessions = useRef(new Map<string, string>());
  if (!chatHost.current) {
    chatHost.current = {
      query: () => {
        const v = parseRight(S.current?.right ?? null);
        return v?.kind === "chat" ? v.query : "";
      },
      write: (query, how, state) => {
        const st2 = S.current;
        const v = parseRight(st2?.right ?? null);
        if (!st2 || v?.kind !== "chat") return;
        const next = encodeRight({ ...v, query });
        if (next === st2.right) return;
        // A run that became its session (the fix chat): remembered, so the
        // canvas's "see chat" finds the chat on screen (workspace-lib).
        const pair = adoptedRun(v.query, query);
        if (pair) runSessions.current.set(pair[0], pair[1]);
        st2.right = next;
        // The shown mount's query follows its own writes (panel-chats.ts).
        seatsFor({ ...v, query }, "own");
        if (how === "push") {
          const { url, state: ws } = live.current.hostUrl();
          history.pushState({ ...(state && typeof state === "object" ? state : null), ...ws }, "", url);
        } else live.current.replaceMirror();
        rerender();
      },
      // A retired chat mount (another file, or remounted on an outside
      // change) writes nothing: its flush on unmount would land on the next.
      mount: () => (parseRight(S.current?.right ?? null)?.kind === "chat" ? R.chats.shown : null),
      // A kept, hidden mount reads and writes its own query (panel-params).
      heldQuery: (mount) => heldQuery(R.chats, mount),
      holdQuery: (mount, query) => {
        // A hidden run that became its session is remembered too, so a later
        // door on that run finds its seat (panel-chats.ts).
        const pair = adoptedRun(heldQuery(R.chats, mount) ?? "", query);
        if (pair) runSessions.current.set(pair[0], pair[1]);
        const was = R.chats;
        R.chats = holdQuery(was, mount, query);
        // It named a chat another seat holds: dropped, so its mount goes.
        if (R.chats.seats.length !== was.seats.length) rerender();
      },
    };
  }

  // ---- popstate: the strip becomes the entry's --------------------------------
  // BACK AND FORWARD UNDO AND REDO EVERY STEP (owner, 2026-11-27: "tab switch,
  // tab open or close, right-panel change … each one history step; Back undoes
  // the last one — a closed tab comes back, reloaded"). So an entry's tab set
  // is the truth on a traversal: a live tab the entry lacks is CLOSED (Back
  // over its opening, Forward over its closing) and a tab it names that is
  // gone COMES BACK, unmounted until shown. A tab both have is left exactly
  // as it is — its own history covers where it is — so nothing is navigated
  // and no kept frame reloads. (It used to keep every live tab, which made
  // Back a tab switch and Forward unable to redo a close.)
  const onPopState = () => {
    // The strip as it stands, for the order the reader dragged (below).
    const liveOrder = st.order.slice();
    // An entry naming the panel's old Tasks or Bots (WS-49, WS-50) is that
    // tab, as at boot; the entry is rewritten to say so once the strip
    // follows it.
    const base = parseHostUrl(location.pathname + location.search);
    const parsed = adoptLegacyRight(base);
    const legacy = parsed !== base;
    // The panel follows the entry (WS-22): a chat whose query a traversal
    // moved is remounted on it, and its params store drops a pending write.
    // A kept mount of the entry's chat shows as it was left, and the entry
    // takes its query (the `activate` below rewrites it).
    // A `_right` naming no view (an old `git:<path>`, WS-14) is none, as at boot.
    const nextRight = parseRight(parsed.right);
    const entryRight = nextRight ? parsed.right : null;
    const step = entryRight === st.right ? null : seatsFor(nextRight, "outside");
    st.right = step?.query != null && nextRight?.kind === "chat" ? encodeRight({ ...nextRight, query: step.query }) : entryRight;
    R.rightGen += 1;
    R.ask = null;
    R.chatEvents.dispatchEvent(new Event("popstate"));
    // (Not read by index when the entry's URL listed Home elsewhere: `reordered`.)
    const state = base.reordered ? null : (history.state as HistoryWsState | null);
    // Ids are an optimisation: an entry whose ids name none of the live tabs
    // matches by page instead, or every tab would come back beside itself.
    const stamped = stateIds(state, base.tabs.length);
    const ids = stamped && stamped.some((id) => st.tabs.has(id)) ? stamped : null;
    const titles = stateTitles(state, base.tabs.length);
    const places = statePlaces(state, base.tabs.length);
    const used = new Set<string>();
    const parsedIds: string[] = [];
    parsed.tabs.forEach((u, i) => {
      const want = ids?.[i];
      let id: string | undefined;
      if (want && st.tabs.has(want) && !used.has(want)) id = want;
      // …and by page where the entry names no id for it (no ids at all, or a
      // Tasks or Bots tab an old `_right` added, `adoptLegacyRight`) — the
      // Bots tab whatever bot it is on (`sameTab`).
      else if (!ids || want === undefined) id = st.order.find((x) => !used.has(x) && sameTab(st.tabs.get(x)!.url, u));
      if (!id) {
        // …under its own id, unless that id's old frame is still kept for
        // what it owes (`dropTab`): the tab that comes back is a new frame.
        const t = makeTab(u, want && !st.tabs.has(want) && !retiring.has(want) ? want : undefined, titles?.[i], places?.[i], i < parsed.pinned);
        st.tabs.set(t.id, t);
        const prev = parsedIds[parsedIds.length - 1];
        const order = st.order.slice();
        order.splice(prev ? order.indexOf(prev) + 1 : order.length, 0, t.id);
        st.order = order;
        id = t.id;
      }
      used.add(id);
      parsedIds.push(id);
    });
    // The entry's strip; what it does not name is closed.
    const keep = new Set(parsedIds);
    for (const id of st.order) if (!keep.has(id)) dropTab(id);
    // A DRAG IS NOT HISTORY (owner, 2026-12-06, WS-59): the tabs the entry
    // shares with the live strip keep the live order; a tab it brings back
    // keeps its seat. PINS ARE NOT HISTORY either (`setPinned`): a live tab
    // keeps its own, and the pinned stay the strip's first ones.
    const ordered = keepLiveOrder(liveOrder, parsedIds);
    const pinFirst = ordered.filter((x) => st.tabs.get(x)?.pinned);
    st.order = [...pinFirst, ...ordered.filter((x) => !st.tabs.get(x)?.pinned)];
    // …and the pins are the SHARED ones (WS-58): an entry's pin the list no
    // longer has comes back as this window's own tab, a pin the entry lacks
    // stands all the same.
    const pinList = sharedPins();
    if (pinList) applyPins(st, pinList, () => "demote");
    const idx = typeof state?.wsActive === "number" && !legacy ? state.wsActive : parsed.active;
    const target = parsedIds[idx] ?? parsedIds[parsed.active] ?? st.order[0];
    // The shown tab may be one just closed: `activate` reads only the target
    // (and the mounted list, already pruned), and a change it sees asks the
    // shown frame for focus.
    activate(target, "replace");
    // AN OLD ENTRY'S BOTS VIEW ON A LIVE BOTS TAB (`adoptLegacyRight` matched
    // it by `sameTab`): the tab goes to the entry's page of Bots when that
    // names another bot or sub-page — by a replace in its frame, the step
    // being a traversal — or the next mirror would write the tab's old bot
    // over the entry. A bare `bots` leaves it where it is.
    if (legacy) {
      const lid = parsedIds[parsed.active];
      const live = lid ? st.tabs.get(lid)?.url : undefined;
      const dest = live !== undefined ? legacyBotsDestination(live, parsed.tabs[parsed.active]) : null;
      if (lid && dest) navigateTab(lid, dest, { fn: "navigateUrl", url: dest, opts: { replace: true } });
    }
    rerender();
  };

  // ---- the Tasks page's dialogs, over the whole window (WS-49) ---------------
  // A Tasks page in a tab asks; this document draws (TasksDialogHost), one at
  // a time — a new ask replaces the one up, which hears "closed". The answer
  // that ends a dialog reaches its tab once the dialog has gone (the effect
  // below), so the tab's own focus restore runs last.
  const tellLater = (told: DeskTell<Window>[], changed: boolean) => {
    R.dialogTold.push(...told);
    if (changed || told.length) rerender();
  };
  const askTasksDialog = (win: Window, raw: unknown): string | null => {
    const known = st.order.some((x) => frames.get(x)?.contentWindow === win);
    const { id, told } = R.desk.ask(win, docOf(win), raw, known);
    if (id) tellLater(told, true);
    return id;
  };
  const tellTab = (win: Window, id: string, answer: TasksDialogAnswer) => {
    try {
      const Ctor = (win as Window & typeof globalThis).CustomEvent;
      win.dispatchEvent(new Ctor(WS_TASKS_DIALOG_EVENT, { detail: { id, answer } }));
    } catch {
      /* the tab went away meanwhile */
    }
  };
  const answerTasksDialog = (id: string, answer: TasksDialogAnswer) => {
    const form = R.desk.current?.id === id && R.desk.current.req.kind === "form";
    const told = R.desk.answer(id, answer);
    // "changed" keeps the dialog up: told now, nothing to wait for.
    if (answer === "changed") for (const t of told) tellTab(t.win, t.id, t.answer);
    // A FORM CLOSED WHILE ITS TAB IS NOT THE ONE SHOWN — a hop showed another
    // tab and left the form up (`openMovesTab`): the shown tab keeps the
    // keyboard, and the asking one hears "left" (it takes none back).
    else if (form && answer === "closed") {
      const shown = frames.get(st.active)?.contentWindow;
      if (told.some((t) => t.win !== shown)) R.dialogFocusShown = true;
      tellLater(
        told.map((t) => (shown === t.win ? t : { ...t, answer: "left" as const, focus: false })),
        false,
      );
    } else tellLater(told, false);
  };
  const closeTasksDialog = (win: Window, id: string) => {
    if (R.desk.close(win, id)) rerender();
  };
  // A QUESTION WHOSE ASKING PAGE IS GONE goes with it (tasks-dialog-desk
  // `drop`): its tab closed, or its frame loaded another document.
  const dropTabDialog = (win: Window | null | undefined, docNow?: Document | null) => {
    if (win && R.desk.drop(win, docNow ?? undefined)) rerender();
  };
  useEffect(() => {
    if (!R.dialogTold.length) return;
    const told = R.dialogTold.splice(0);
    for (const t of told) {
      // The keyboard goes back to the tab that asked (its frame first, so the
      // element it focuses there takes it).
      if (t.focus) {
        for (const f of frames.values()) {
          if (f.contentWindow !== t.win) continue;
          try {
            f.focus();
          } catch {
            /* frame gone */
          }
        }
      }
      tellTab(t.win, t.id, t.answer);
    }
    if (R.dialogFocusShown) {
      R.dialogFocusShown = false;
      const f = frames.get(st.active);
      try {
        f?.focus();
        f?.contentWindow?.focus();
      } catch {
        /* frame gone */
      }
    }
  });

  // THE PANEL'S CHAT, TOLD TO EVERY TAB (WS-49): the Tasks page in a tab
  // marks the row whose chat the panel shows. The tab reads it (`panelChat`)
  // when this says it changed — and once on its own mount.
  const panelChatJson = JSON.stringify(panelChatOf(parseRight(st.right)));
  useEffect(() => {
    for (const f of frames.values()) {
      const win = f.contentWindow;
      if (!win) continue;
      try {
        win.dispatchEvent(new (win as Window & typeof globalThis).Event(WS_PANEL_CHAT_EVENT));
      } catch {
        /* frame mid-navigation */
      }
    }
  }, [panelChatJson]);
  // …AND WHETHER IT IS OPEN AT ALL (D1784): a browser tab's page draws its
  // suggestion pills only while the panel is closed.
  const panelIsOpen = !!parseRight(st.right);
  useEffect(() => {
    for (const f of frames.values()) {
      const win = f.contentWindow;
      if (!win) continue;
      try {
        win.dispatchEvent(new (win as Window & typeof globalThis).Event(WS_PANEL_OPEN_EVENT));
      } catch {
        /* frame mid-navigation */
      }
    }
  }, [panelIsOpen]);

  // Handlers close over `st` and stable maps but are re-created per render, so
  // the effects below read them through a ref.
  const live = useRef({ modeHost, onPopState, open, close, requestClose, openHref, openInNewTab, openRightView, takeHop, takeModeSwitch, adoptArrival, publishPlace, tabArmed, pageArm, hostUrl, replaceMirror, askClaude, runTabPill, bindTabChat, tabAttention, openTabChat, openCallSummary, newTab, searchKey, openTabs, switchToTab, askTasksDialog, closeTasksDialog, onShared, reopenClosed, reopenTab, activate, appendTab });
  live.current = { modeHost, onPopState, open, close, requestClose, openHref, openInNewTab, openRightView, takeHop, takeModeSwitch, adoptArrival, publishPlace, tabArmed, pageArm, hostUrl, replaceMirror, askClaude, runTabPill, bindTabChat, tabAttention, openTabChat, openCallSummary, newTab, searchKey, openTabs, switchToTab, askTasksDialog, closeTasksDialog, onShared, reopenClosed, reopenTab, activate, appendTab };
  // The rail's + (and a new tab's new chat), set where its target is known.
  const openHomeRef = useRef<(overTab?: boolean, carry?: string, landed?: () => void) => void>(noop);
  // The active tab as a web tab, read at a panel chat's first send (D1742).
  const webTabRef = useRef<() => WebTabStart | null>(() => null);
  // The strip's + menu is up (NewTabMenu).
  const [newMenu, setNewMenu] = useState(false);
  // …and its copy on the left bar ("Tasks on the left"; D1616).
  const [railMenu, setRailMenu] = useState(false);
  // Where a right-click on a bar's empty space opened its menu (NewTabMenu
  // `at`); null when it was opened at its + (a click, ⌘T). Left as it is on
  // a close, so the menu's exit stays where it stood.
  type MenuAt = { x: number; y: number } | null;
  const [newMenuAt, setNewMenuAt] = useState<MenuAt>(null);
  const [railMenuAt, setRailMenuAt] = useState<MenuAt>(null);
  const [railHold, setRailHold] = useState(0);
  // That copy goes with its bar — the switch flipped off, or the bar gone
  // from under it (its box over the bar's icons, D1619; the rail's column
  // where there is no such box) — and a menu that unmounts open never says
  // it closed: ⌘T would then wait on a menu nobody sees (`newTab`).
  useEffect(() => {
    if (railMenu && !(tasksLeft && (railTopSeat || railSeat))) setRailMenu(false);
  }, [railMenu, tasksLeft, railTopSeat, railSeat]);
  // The frame ⌘T was pressed in, until a pick (or the +'s own click) says
  // the keyboard has somewhere else to be.
  const menuReturn = useRef<HTMLIFrameElement | null>(null);
  // The search's key closed the menu (`searchKey`): the keyboard is the
  // search's, not the +'s.
  const menuToSearch = useRef(false);

  const focusShownTab = () => {
    const id = S.current?.active;
    const frame = id ? frames.get(id) : undefined;
    if (!frame || R.desk.current) return;
    try {
      frame.focus({ preventScroll: true });
      frame.contentWindow?.focus();
    } catch {
      /* not loaded yet */
    }
  };

  // After a switch the shown frame takes focus, so the keyboard is in the page
  // the reader chose, not left on the strip or in a hidden frame.
  const focusPending = useRef(false);
  const bootStamped = useRef(false);
  // The rail's own word on its pinned cards (ClaudeRail `onCardPinned`), for
  // the canvas tab that would otherwise take the focus on a hover (WS-47).
  const railCardPinned = useRef(false);
  // A CLOSE FROM THE STRIP THAT LEFT HOME ALONE (`doors.onClose`): the tab
  // that had the keyboard is gone with the last tab after Home, so the shown
  // frame (Home) takes it — the element and its page, as the + menu hands it
  // back — rather than <body>.
  const focusFrameAfterClose = useRef(false);
  useEffect(() => {
    if (!focusFrameAfterClose.current) return;
    focusFrameAfterClose.current = false;
    focusPending.current = false;
    focusShownTab();
  });
  useEffect(() => {
    if (!focusPending.current) return;
    focusPending.current = false;
    // A Tasks dialog still up over the switch keeps the keyboard; the shown
    // frame takes it when the dialog goes (`dialogFocusShown`).
    if (R.desk.current) return;
    try {
      frames.get(st.active)?.contentWindow?.focus();
    } catch {
      /* not loaded yet */
    }
  });

  // A hidden frame is INERT (`FRAME_HIDDEN_STYLE`): no keyboard focus can stay
  // in, or be sent into, a page that is not on screen — what `display:none`
  // gave for free. React 18 has no `inert` prop.
  // …and A HIDDEN FRAME HOLDS ITS SIZE (workspace-lib `holdFrameSize`): the
  // shown one follows the box; one hidden just now is pinned at the size the
  // box has, which is the size it had — nothing in it moves.
  const framesBox = useRef<HTMLDivElement | null>(null);
  const hold = useRef({ size: null as FrameSize | null, settle: 0, step: 0 }).current;
  useLayoutEffect(() => {
    for (const [id, el] of frames) {
      const hidden = id !== st.active;
      el.toggleAttribute("inert", hidden);
      if (!hidden) releaseFrameSize(el);
      else if (!el.style.width && hold.size) holdFrameSize(el, hold.size);
    }
  });
  // The box's size, as it changes; the hidden frames follow once it has stood
  // still, one at a time (each is a layout of a whole page). A change while
  // they are following starts the wait again.
  useLayoutEffect(() => {
    const box = framesBox.current;
    if (!box) return;
    hold.size = { w: box.clientWidth, h: box.clientHeight };
    if (typeof ResizeObserver === "undefined") return;
    const follow = () => {
      hold.step = 0;
      // NOT WHILE THE PANEL'S SEAM IS HELD: a drag that pauses past the settle
      // is not over, and a catch-up then is a whole page's layout (the Tasks
      // tab's ~25 ms) in the frame the drag resumes on. Look again after the
      // settle; the release itself resizes nothing, so this is what follows it.
      if (box.closest("." + WS_SEAM_DRAG_CLASS)) {
        hold.settle = window.setTimeout(follow, FRAME_HOLD_SETTLE_MS);
        return;
      }
      const size = hold.size;
      const live = S.current;
      if (!size || !live) return;
      const [next, ...rest] = framesToSync(live.order, live.active, frames, size);
      if (!next) return;
      const el = frames.get(next);
      if (el) holdFrameSize(el, size);
      if (rest.length) hold.step = window.setTimeout(follow, FRAME_HOLD_STEP_MS);
    };
    const ro = new ResizeObserver((entries) => {
      const r = entries[entries.length - 1]?.contentRect;
      if (!r) return;
      if (hold.size && hold.size.w === r.width && hold.size.h === r.height) return;
      hold.size = { w: r.width, h: r.height };
      window.clearTimeout(hold.settle);
      window.clearTimeout(hold.step);
      hold.step = 0;
      hold.settle = window.setTimeout(follow, FRAME_HOLD_SETTLE_MS);
    });
    ro.observe(box);
    return () => {
      ro.disconnect();
      window.clearTimeout(hold.settle);
      window.clearTimeout(hold.step);
    };
  }, []);

  // The sink, the bridge and the listeners exist exactly while this is mounted.
  useLayoutEffect(() => {
    const browser = browserTabsActive()
      ? new BrowserHostController({
          // Live tabs only: a closed tab's frame kept for what it owes is none.
          frames: () => Array.from(frames).filter(([id]) => st.tabs.has(id)),
          activeTab: () => st.active,
          frameShown,
          tabs: () => st.order.map((id) => ({ id, url: st.tabs.get(id)?.url ?? "" })),
          showTab: (id) => live.current.activate(id, "push"),
          appendTab: (url) => live.current.appendTab(url),
          closeTab: (id) => live.current.close(id),
          openPage: (url) => live.current.open(url, { newTab: true }),
          // The strip redraws a driven tab's mark (D1745), a listening
          // tab's (D1781) and a sharing tab's (D1785).
          driveChanged: () => rerender(),
          callSummary: (tab, sid, shown) => live.current.openCallSummary(tab, sid, shown),
        })
      : null;
    browserCtl.current = browser;
    // The browser profiles (D1741), read once the tabs are on: the link
    // rule opens a web page in the last-used one.
    if (browser) void refreshProfiles();
    registerWorkspaceImpl({
      ...(browser ? { browser, browserEvent: (e) => browser.onNative(e) } : {}),
      openPage: (url, opts) => live.current.open(String(url), { newTab: opts?.newTab }),
      openHref: (url, opts) => live.current.openHref(String(url), { newTab: opts?.newTab, from: opts?.from }),
      openInNewTab: (url) => live.current.openInNewTab(String(url)),
      joinNextRight: () => {
        R.joinRightUntil = performance.now() + 1500;
      },
      openRight: (view, opts) => void live.current.openRightView(parseRight(view), opts?.replace ? "replace" : "push"),
      takeHop: (url, role, win, hint) => live.current.takeHop(String(url), role, win, hint),
      returnToCatalog: (win) => returnToCatalog(live.current.modeHost, win),
      takeModeSwitch: (win, url, defaultMode, how) =>
        live.current.takeModeSwitch(win, String(url), String(defaultMode), how === "dry" || how === "settle" ? how : undefined),
      adoptArrival: (win, url) => live.current.adoptArrival(win, String(url)),
      publishPlace: (win, info) => live.current.publishPlace(win, info),
      tabArmed: (win, arm) => live.current.tabArmed(win, arm),
      pageArm: () => live.current.pageArm(),
      focusPanelChat: () => focusAnyChatComposer(),
      askClaude: (file, prompt, opts) => live.current.askClaude(String(file), String(prompt), opts?.backend ? String(opts.backend) : undefined),
      // The window's terminal drawer is this document's (WS-37).
      canRunInTerminal: () => canRunInTerminal(),
      openTerminal: (req) =>
        openTerminal({
          ...(typeof req?.cwd === "string" ? { cwd: req.cwd } : {}),
          ...(typeof req?.command === "string" ? { command: req.command } : {}),
          ...(typeof req?.execute === "boolean" ? { execute: req.execute } : {}),
        }),
      newTab: () => live.current.newTab(),
      closeShownTab: () => live.current.requestClose(st.active),
      reopenClosed: () => live.current.reopenClosed(),
      searchKey: (chord, blocked, from) => live.current.searchKey(chord, blocked === true, from ?? null),
      openTabs: (from) => live.current.openTabs(from),
      switchToTab: (from, id) => live.current.switchToTab(from, String(id)),
      openClaudeHome: () => openHomeRef.current(),
      railCardPinned: () => railCardPinned.current,
      panelChat: () => panelChatOf(parseRight(S.current?.right ?? null)),
      panelOpen: () => !!parseRight(S.current?.right ?? null),
      runTabPill: (win, prompt) => live.current.runTabPill(win, String(prompt)),
      bindTabChat: (win, session) => live.current.bindTabChat(win, String(session)),
      tabAttention: (win) => live.current.tabAttention(win),
      openTabChat: (win, session) => live.current.openTabChat(win, String(session)),
      tasksDialog: (win, req) => live.current.askTasksDialog(win, req),
      closeTasksDialog: (win, id) => live.current.closeTasksDialog(win, String(id)),
      pageUrl: () => {
        const t = st.tabs.get(st.active);
        return t ? t.url : pageUrlOf(location.pathname + location.search);
      },
      // One document saved the bookmarks: every OTHER one of this window (the
      // sidebar here, each loaded tab) re-reads now. Each event is made by the
      // realm it is dispatched in.
      bookmarksWritten: (from) => {
        const wins: Window[] = [window];
        for (const f of frames.values()) if (f.contentWindow) wins.push(f.contentWindow);
        for (const w of wins) {
          if (w === from) continue;
          try {
            w.dispatchEvent(new (w as Window & typeof globalThis).Event(WS_BOOKMARKS_EVENT));
          } catch {
            /* frame mid-navigation */
          }
        }
      },
    });
    // Every hop from the host's own chrome follows the open rules — except to
    // the wizard, which is an ordinary push (App then shows it, whole-window).
    // …and a chat door opens in the right panel (WS-15).
    installNavSink((href, call) => {
      if (isWizard(href)) return false;
      live.current.openHref(href, { call });
      return true;
    });
    // THE PANEL'S MODE FRAME's "Fix with AI" climbs to the nearest
    // `_fusedClaudeAsk` (runtime.js `noteAskClaude`), which is this window:
    // its file's Claude home in the panel takes the ask (WS-36).
    window._fusedClaudeAsk = (text: unknown) => {
      if (typeof text !== "string" || !text) return false;
      const v = parseRight(S.current?.right ?? null);
      const file = v?.kind === "mode" ? v.file : null;
      if (!file) return false;
      live.current.askClaude(file, text);
      return true;
    };
    const onPop = () => live.current.onPopState();
    window.addEventListener("popstate", onPop);
    // SHIFT+CLICK = NEW TAB on the sidebar's links (and its Settings menu).
    // Capture phase, before any row's own handler: rows that bail out on a
    // modified click would otherwise leave it to the browser, which opens a
    // window. Cmd/Ctrl-click stays the browser's.
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || !a.closest("#sidebar, .sidebar-prefs-menu")) return;
      const n = normalizeOpenUrl(a.href, location.href);
      if (!n || n.kind !== "same") return;
      e.preventDefault();
      e.stopPropagation();
      live.current.open(n.url, { newTab: true });
    };
    document.addEventListener("click", onClick, true);
    // A WEB LINK IN THE RIGHT PANEL'S CHAT (D1742) goes by the open rule, so
    // it opens in the profile of the web chat shown there (`open`'s foreign
    // arm) — never through the native link policy, which knows no profile.
    // Bubble phase: a link a component took (a path, a remote link) is its own.
    const onPanelLink = (e: MouseEvent) => {
      if (!browserCtl.current) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || !a.closest(".ws-panel-chat")) return;
      const href = panelWebLinkUrl({
        type: e.type,
        button: e.button,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        defaultPrevented: e.defaultPrevented,
        href: a.getAttribute("href"),
        resolved: a.href,
        download: a.hasAttribute("download"),
      });
      // Only a web page: a link to the app's own pages is the new-tab rule's.
      if (!href || normalizeOpenUrl(href, location.href)?.kind !== "foreign") return;
      e.preventDefault();
      live.current.open(href);
    };
    document.addEventListener("click", onPanelLink);
    document.addEventListener("auxclick", onPanelLink);
    // A WINDOW OPENED ON AN APP OR A CANVAS opens it (`bootOpenStamp`): read
    // off the boot URL before the first mirror writes `_tabs` into it, once
    // for the document (a remount finds `_tabs` there, and the guard).
    if (!bootStamped.current) {
      bootStamped.current = true;
      let navType: unknown;
      try {
        navType = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
      } catch {
        navType = undefined;
      }
      const stamp = bootOpenStamp(location.pathname + location.search, navType, readDesk);
      if (stamp) stampDeskOpen(stamp);
    }
    // The first mirror: the canonical spelling, with ids in the entry so Back
    // into it matches tabs by id.
    replaceMirror();
    syncTitle();
    // THE SHARED PINS, followed from here on (WS-58) — and the boot's own
    // pins written into the list now, when it is known (else `onShared`
    // merges them the first time it is).
    const offPins = onSharedPins((list, how, kept) => live.current.onShared(list, how, kept));
    shareBootPins();
    // …and a list that landed between the first render and this effect
    // (the boot's read past its bound) is applied now.
    const landed = sharedPins();
    if (landed !== null) live.current.onShared(landed, "remote");
    return () => {
      offPins();
      registerWorkspaceImpl(null);
      browser?.dispose();
      browserCtl.current = null;
      installNavSink(null);
      delete window._fusedClaudeAsk;
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("click", onPanelLink);
      document.removeEventListener("auxclick", onPanelLink);
      for (const id of Array.from(wiring.keys())) unwire(id);
    };
  }, []);

  const noteCounts = tabNoteCounts(
    tabPages(),
    shownSeatNotes(seatNotes, parseRight(st.right)?.kind === "chat" ? R.chats.shown : null),
  );
  // HOME IS DRAWN, THE STRIP'S FIRST TAB (owner, 2026-12-04; supersedes
  // 2026-12-03's "Home is not drawn"): tab 0, its house icon alone, "Home",
  // fixed — no ×, no menu (TabStrip `home`). While it is the page it is the
  // active tab.
  // A TAB ON A DESK APP'S ENTRY PAGE wears the app's name and icon until its
  // frame says its own (D1595: a quick link opens the app there, and the
  // strip read "index.html" and a file glyph while it loaded). Read off the
  // desk memo only for an `.html` view that still lacks one of the two.
  let deskApps: CurrentApp[] | null = null;
  const loadingEntryApp = (t: Tab): CurrentApp | null => {
    // Titled with the file's own name is not titled yet (`tabLabel`).
    if (t.icon && t.docTitle.trim() && tabLabel(t.url, t.docTitle, brand) !== urlFileLeaf(t.url)) return null;
    if (!t.url.startsWith(VIEW_PREFIX) || !/\.html$/i.test(t.url.split(/[?#]/, 1)[0])) return null;
    deskApps ??= currentApps(readDesk());
    return deskAppOfEntryUrl(t.url, deskApps);
  };
  const drivenTabs = browserCtl.current?.drivenTabs(runningChats(taskRows));
  // The close question goes when its tab does, or the chat is done with it.
  // Not under a press already closing the dialog (its exit runs first).
  const closeStands = closeAsked === null || (st.tabs.has(closeAsked) && !!drivenTabs?.has(closeAsked));
  useEffect(() => {
    if (closeStands) return;
    const timer = window.setTimeout(() => {
      setCloseAsked(null);
      focusShownTab();
    }, OVERLAY_EXIT_MS + 50);
    return () => window.clearTimeout(timer);
  }, [closeStands]);
  // Tabs Claude listens to (D1781): the strip's dashed mark, the panel's row.
  // Only while Listen is offered (both switches on): either going off drops
  // every mark here at once, before native's own off events land.
  const listenOn = useListenOffered();
  // A call question's dot goes with it, and does not come back (D1815).
  if (!listenOn) R.attention.clear();
  const heardTabs = listenOn ? browserCtl.current?.listeningTabs() : undefined;
  const sharingTabs = browserCtl.current?.sharingTabs();
  // Tabs using the camera / microphone now, as the engine counts it (D1788).
  const capturingTabs = browserCtl.current?.capturingTabs();
  const stripNow = st.order.map((id, i) => {
    const t = st.tabs.get(id)!;
    const kind = tabKindOf(t.url, t.place);
    const notes = noteCounts.get(id);
    const entryApp = i === 0 ? null : loadingEntryApp(t);
    return {
      id,
      label: i === 0 ? "Home" : labelOf(t, entryApp?.name),
      kind,
      icon: tabIconOf(kind, t.icon ?? entryApp?.iconUrl ?? null),
      canvas: tabCanvasName(t.url),
      active: id === st.active,
      home: i === 0,
      pinned: t.pinned,
      // No × on a pinned tab (owner, 2026-12-02), Home's among them; the last
      // other tab has one.
      closable: !t.pinned,
      ...(notes ? { notes } : {}),
      ...(drivenTabs?.has(id) ? { driven: true } : {}),
      ...(heardTabs && heardTabs.get(id) && heardTabs.get(id)?.state !== "error" ? { listening: true } : {}),
      ...(sharingTabs?.has(id) ? { sharing: true } : {}),
      ...(R.attention.has(id) && id !== st.active ? { attention: true } : {}),
      ...(capturingTabs?.get(id)?.camera ? { camera: true } : {}),
      ...(capturingTabs?.get(id)?.microphone ? { microphone: true } : {}),
    };
  });
  // THE SAME ARRAY WHILE THE STRIP SAYS THE SAME (2026-12-03): the host
  // re-renders for much that is not the strip's (a place published, the
  // panel's chat, a dialog), and a new array each time re-rendered every tab.
  // Plain data, so its JSON is its identity.
  // The panel's "Claude is listening" row (D1781): the first tab of this
  // window whose switch is on; plain data so the memoed panel keeps it.
  // …and its live view (D1786): a listening tab first, else one that
  // cannot listen (its reason stays in sight until dismissed).
  const heardList = heardTabs ? Array.from(heardTabs) : [];
  const heardFirst = heardList.find(([, m]) => m.state !== "error") ?? heardList[0];
  const panelListenJson = heardFirst
    ? JSON.stringify({ tab: heardFirst[0], view: heardFirst[1].view, site: heardFirst[1].site ?? "this tab", state: heardFirst[1].state, detail: heardFirst[1].detail })
    : "";
  const panelListenAll = useMemo(() => (panelListenJson ? (JSON.parse(panelListenJson) as PanelListen & { tab: string }) : null), [panelListenJson]);
  const panelListening = useMemo<PanelListen | null>(
    () => (panelListenAll ? { view: panelListenAll.view, site: panelListenAll.site, state: panelListenAll.state, detail: panelListenAll.detail } : null),
    [panelListenAll],
  );
  const listenTabRef = useRef<string | null>(null);
  listenTabRef.current = panelListenAll?.tab ?? null;
  const stopPanelListening = useCallback(() => {
    if (listenTabRef.current) browserCtl.current?.stopListening(listenTabRef.current);
  }, []);
  const stripJson = JSON.stringify(stripNow);
  const stripTabs = useMemo(() => JSON.parse(stripJson) as typeof stripNow, [stripJson]);
  // The window's own icon follows the shown page's, as it did before tabs.
  // …but not a Git view's (it wears the Git glyph, `tabIconOf`).
  const shownTab = st.tabs.get(st.active);
  useFavicon(shownTab ? tabIconOf(tabKindOf(shownTab.url, shownTab.place), shownTab.icon) : null);

  // ---- the right panel and the window's one rail (WS-16, WS-20, WS-21) ------
  // One object per `_right` string: the panel and the rail compare it.
  const rightNow = st.right;
  const view = useMemo(() => parseRight(rightNow), [rightNow]);
  // A chat view with no mount (the URL the window opened on): its first.
  if (view?.kind === "chat" && !R.chats.shown) seatsFor(view, "outside");
  const activePub = liveInfo(R.places.get(st.active), frames.get(st.active));
  const activeFrameWin = () => frames.get(st.active)?.contentWindow ?? null;
  // …and UNTIL ITS PAGE HAS SAID (a tab still loading), the place its URL
  // names: its tasks stand on top from the first paint, not among the faded
  // ones until the page publishes.
  const activeUrl = st.tabs.get(st.active)?.url ?? "";
  const activeKnown = st.tabs.get(st.active)?.place ?? null;
  const activeKnownJson = JSON.stringify(activeKnown);
  const urlPlace = useMemo(
    () => (JSON.parse(activeKnownJson) as RailPlace | null) ?? placeOfUrl(activeUrl),
    [activeUrl, activeKnownJson],
  );
  const railPlace = (activePub?.place as RailPlace | undefined) ?? urlPlace ?? NO_PLACE;
  // A BROWSER TAB'S SITE IS ITS FOLDER ON THE RAIL (D1816; `webTabPlace`): the
  // rail alone reads this; the panel, the + and the tags keep `railPlace`.
  // A tab whose page has not said yet asks the server for its site.
  const webSites = useWebSites(
    st.order
      .filter((id) => !liveInfo(R.places.get(id), frames.get(id)))
      .map((id) => st.tabs.get(id)?.url ?? "")
      .filter(isBrowserUrl),
  );
  // While its page waits for the server to name a new site, a tab keeps the
  // last one it had, so the rail never empties in between.
  const lastSite = useRef(new Map<string, string>());
  const seatPlaceOf = (id: string): RailPlace | null => {
    const t = st.tabs.get(id);
    const said = liveInfo(R.places.get(id), frames.get(id))?.place as RailPlace | undefined;
    const at = said ?? t?.place ?? placeOfUrl(t?.url ?? "");
    if (!t || !isBrowserUrl(t.url)) return at;
    const named = said ? (said.kind === "folder" ? said.file : null) : webSites.get(t.url);
    const kept = at?.kind === "folder" ? (at.file ?? lastSite.current.get(id)) : null;
    const dir = at?.kind === "folder" ? at.dir : null;
    const out = webTabPlace(t.url, at, named ?? (kept && kept.slice(0, kept.lastIndexOf("/")) === dir ? kept : null));
    if (out?.kind === "folder" && out.file) lastSite.current.set(id, out.file);
    return out;
  };
  const seatPlaceJson = JSON.stringify(seatPlaceOf(st.active) ?? NO_PLACE);
  const seatPlace = useMemo(() => JSON.parse(seatPlaceJson) as RailPlace, [seatPlaceJson]);
  // EVERY OTHER TAB'S PLACE (WS-27), in strip order: what its page published,
  // else what its URL names (a tab not loaded since a reload has published
  // nothing). One per place, none the active tab's. Keyed by its JSON, so the
  // rail's seats re-derive only when a place changed.
  const othersJson = JSON.stringify(
    st.order
      .filter((id) => id !== st.active)
      // Not loaded: the place its page last said, else its URL's best guess.
      .map(seatPlaceOf),
  );
  const railRoot = placeRoot(railPlace);
  // THE BOTS TABS (rail-inbox `botsTabsOf`; D1673, D1719): every tab's URL,
  // the active one's included — the bot a Bots tab shows is listed in the
  // inbox.
  const botsTabsJson = JSON.stringify(botsTabsOf(st.order.map((id) => st.tabs.get(id)?.url ?? "")));
  const botsTabs = useMemo(() => JSON.parse(botsTabsJson) as BotsTabs, [botsTabsJson]);
  const seatKey = railTabKey(seatPlace);
  const otherPlaces = useMemo(() => {
    const roots = new Set([seatKey]);
    const out: RailPlace[] = [];
    for (const p of JSON.parse(othersJson) as (RailPlace | null)[]) {
      if (!p || roots.has(railTabKey(p))) continue;
      roots.add(railTabKey(p));
      out.push(p);
    }
    return out;
  }, [othersJson, seatKey]);
  // The +'s target meanwhile: the folder or file that URL names.
  const urlTask = useMemo((): NewTaskSeed => {
    const target = !urlPlace ? null : urlPlace.kind === "folder" ? urlPlace.dir : urlPlace.kind === "file" ? urlPlace.file : null;
    return target ? { target, waiting: null, on: null } : NO_TASK;
  }, [urlPlace]);
  const railNewTask = (activePub?.newTask as NewTaskSeed | undefined) ?? urlTask;
  const pubModes = activePub?.fileModes ?? null;
  // NO MODE DOORS ON THE RAIL (owner, 2026-12-03: "the icon modes from the
  // right rail, we don't need it any more"): a file's modes are the page's
  // own switcher in its tab (WS-25), so the rail is handed no `fileModes`
  // here. What the page published (`pubModes`) still describes it to the
  // panel's chat (`annotatePageOf`) and to a mode view opened by a link.
  // A canvas tab's node chip and place tags select INSIDE that tab.
  const canvasSelect = !!activePub?.canvasSelect;
  const selectInTab = (udfName: string | null, sessionId: string | null | undefined, tag: boolean) => {
    const win = activeFrameWin();
    if (!win) return;
    try {
      const Ctor = (win as Window & typeof globalThis).CustomEvent;
      win.dispatchEvent(new Ctor(WS_SELECT_NODE_EVENT, { detail: { udfName, sessionId: sessionId ?? null, tag } }));
    } catch {
      /* frame mid-navigation */
    }
  };
  // The + is the ACTIVE TAB's Claude home, fixed at the click (WS-21): the
  // place's target, else the default Fused folder.
  openHomeRef.current = (overTab = false, carry = "", landed?: () => void) => {
    const file = railNewTask.target || config.fused_dir;
    if (!file) return;
    // THE KEYBOARD GOES TO ITS COMPOSER: a chat focuses itself only as its
    // view comes on screen (ChatView), so a home that already stands, or one
    // that takes a standing chat's place, is handed it here — a frame on,
    // after the menu that asked has closed (CodeRabbit on #2883). Not when
    // a leave guard kept the old chat.
    // A panel that was closed mounts its chat a moment later, and the asker
    // (the tab bar's Ask AI, which stays; D1626) still holds the keyboard:
    // asked again for a second and a half, until a composer takes it — and
    // not once the reader has put the keyboard anywhere else: a field, a
    // tab's page (its frame), another button (Bugbot on #2885).
    const asker = document.activeElement;
    const hand = (left: number) => {
      const at = document.activeElement;
      // …a tab's frame aside when this open brought that tab itself
      // (`overTab`, D1637): the frame took the keyboard as it came on
      // screen, not the reader.
      const cameWithTab = overTab && at instanceof HTMLIFrameElement && at.classList.contains("ws-frame");
      if (at && at !== asker && at !== document.body && !cameWithTab) return;
      if (focusAnyChatComposer()) {
        // …WITH THE WORDS IT WAS HANDED (D1689: the place-switch row's
        // "+ New Task"), and the giver told once they are in.
        if (carry && writeBoxText(document.activeElement, carry, "append")) landed?.();
        return;
      }
      if (left <= 0) return;
      window.setTimeout(() => hand(left - 1), 100);
    };
    void openRightView({ kind: "chat", file, query: "" }).then((ok) => {
      if (ok) requestAnimationFrame(() => hand(15));
    });
  };
  // THE OPEN PANEL'S EMPTY HOME FOLLOWS THE ACTIVE TAB'S (owner, 2026-12-07:
  // "like canvas a and canvas b, if i switch, if right side is in new chat
  // switch it here as well"): keyed on the home only, so a chat's Back that
  // leaves another folder's home stays until the tab changes. A replace (Back
  // takes the tab, not each re-point); a chat holding notes or a round (a
  // leave guard) stays put rather than ask on every switch, and so does an
  // empty chat whose box holds words or files (D1663). Not at load: the URL's panel is kept.
  // …ONLY ONCE THE HOME IS KNOWN: a canvas says no target until its clone
  // exists, and its `config.fused_dir` stand-in meanwhile is no home of its
  // own — following it re-pointed the chat twice (default folder, then the
  // clone) and lost the URL's panel at load (Bugbot on #2765). The first
  // known home is where the panel stands, not a change.
  const homeOf = railNewTask.target || config.fused_dir;
  // THE FOLDER THAT HOME IS, BY NAME (D1624; Akshil, 2026-12-12: "based on
  // active tab it should be called + new task in <folder tag> … in other
  // views it will be Fused by default and for specific folders … it will be
  // that tab, like fused-render or application"): the canvas, else the
  // folder (a file's own folder) — "Fused" for the default workspace and for
  // every page with no place of its own.
  const newTaskTag = useMemo(() => {
    const trim = (p: string) => p.replace(/\/+$/, "");
    const last = (p: string) => p.slice(p.lastIndexOf("/") + 1);
    const target = trim(railNewTask.target || "");
    // A canvas by its name only once its folder is known (its clone exists):
    // until then the row opens the default folder, and says so (Bugbot on
    // #2883).
    if (railPlace.kind === "canvas" && railPlace.name && target) return railPlace.name;
    if (!target || target === trim(config.fused_dir || "")) return "Fused";
    const dir = railPlace.kind === "file" && trim(railPlace.file) === target ? target.slice(0, Math.max(target.lastIndexOf("/"), 0)) : target;
    return last(dir) || dir || "Fused";
  }, [railPlace, railNewTask.target, config.fused_dir]);
  const homeKnown = !!railNewTask.target || railPlace.kind !== "canvas";
  // The default folder's page, for a tab that names no folder of its own
  // (D1637); null on a tab that does, and on a canvas whose folder is not
  // known yet.
  const homeTabHref = !railNewTask.target && homeKnown && config.fused_dir ? urlForFsPath(config.fused_dir) : null;
  // …before the switch is painted (home-follow.ts).
  // …and an empty chat holding a draft (words, files) stays on its folder
  // too: the reader is still writing there (D1663). A held follow is asked
  // again on the next tab switch (home-follow.ts).
  useHomeFollow(
    homeOf,
    homeKnown,
    (home) => {
      const next = homeFollowsTab(st.right, home);
      if (!next) return true;
      if (leaveWouldAsk() || draftWouldHold(parseRight(st.right)?.file ?? "")) return false;
      setRight(next, "replace");
      return true;
    },
    st.active,
  );
  // …AND EVERY TAB'S HOME IS STATTED WHILE A HOME SHOWS (same report): the
  // home a switch brings is a new chat mount, and one that knows its target's
  // noun paints its place tags in its first frame (apps/claude known-nouns).
  // Each tab's as the + would open it: what its page said, else its URL's
  // place, else the default folder.
  const homesJson = JSON.stringify(
    st.order.map((id) => {
      const info = liveInfo(R.places.get(id), frames.get(id));
      const said = (info?.newTask as NewTaskSeed | undefined)?.target;
      if (said) return said;
      const t = st.tabs.get(id);
      const p = (info?.place as RailPlace | undefined) ?? (t ? (t.place ?? placeOfUrl(t.url)) : null);
      return (p?.kind === "folder" ? p.dir : p?.kind === "file" ? p.file : null) || config.fused_dir || "";
    }),
  );
  const homeShown = view?.kind === "chat" && blankChat(view.query);
  useEffect(() => {
    if (!homeShown) return;
    for (const f of new Set(JSON.parse(homesJson) as string[])) if (f) void primePaneNoun(f);
  }, [homeShown, homesJson]);
  // WHAT THE STRIP, THE PANEL AND THE RAIL CALL, UNDER ONE IDENTITY FOR LIFE
  // (2026-12-03). The handlers above are made anew each render (they close
  // over nothing stale that way); handed down as they are, they made every
  // prop of TabStrip, WorkspacePanel and the rail new on every host render,
  // so nothing below could skip one. These are made once and read the
  // render's own through a ref — written here, before anything can call them.
  const now = useRef({ activate, close, closeUnlessDriven, requestClose, setPinned, reorder, open, openHref, openRightView, showPage, selectInTab, pubModes });
  now.current = { activate, close, closeUnlessDriven, requestClose, setPinned, reorder, open, openHref, openRightView, showPage, selectInTab, pubModes };
  const doors = useRef({
    onSelect: (id: string) => now.current.activate(id, "push"),
    onClose: (id: string) => {
      now.current.requestClose(id, "Delete");
      // The last tab after Home closed: the keyboard goes to the shown frame
      // (Home).
      if (st.order.length <= 1) focusFrameAfterClose.current = true;
    },
    onMenuClose: (id: string) => now.current.closeUnlessDriven(id),
    onReorder: (id: string, to: number) => now.current.reorder(id, to),
    onPin: (id: string, on: boolean) => now.current.setPinned(id, on),
    onHide: () => void now.current.openRightView(null),
    onDragClose: () => now.current.openRightView(null),
    // The chat's head dragged out into a floating window (WorkspacePanel
    // `onDetachView`): the chat moved, it did not go — no history entry, and
    // an Escape's reopening none either.
    onDetachView: (view: RightView | null) => now.current.openRightView(view, "replace"),
    onNavigate: (url: string) => void now.current.openHref(url),
    onShowPage: (p: { key: string; url: string | null }) => now.current.showPage(p),
    onOpenChat: (href: string) => now.current.openHref(href),
    onCardPinned: (on: boolean) => {
      railCardPinned.current = on;
    },
    onSelectNode: (udfName: string | null) => now.current.selectInTab(udfName, null, false),
    onTagSelect: (udfName: string | null, sessionId?: string | null) => now.current.selectInTab(udfName, sessionId, true),
    openChat: (t: Parameters<RailPanel["openChat"]>[0], row: Parameters<RailPanel["openChat"]>[1], first?: () => void) => {
      const merged = row ? { ...row, status: t.status } : t;
      const file = taskChatTarget(merged);
      if (!file) return false;
      // `first`: what goes before the chat once the panel will take it — the
      // rail's place tab (claude-rail place-tab), the left side first.
      if (t.session_id) {
        first?.();
        void now.current.openRightView({ kind: "chat", file, query: "session_id=" + encodeURIComponent(t.session_id) });
        return true;
      }
      const queued = pendingEntryId(t.key);
      if (queued && t.status === "queued") {
        first?.();
        void now.current.openRightView({ kind: "chat", file, query: "queued=" + encodeURIComponent(queued) });
        return true;
      }
      // A DRAFT (D1692): the panel's new chat on the draft's target, its
      // words, settings and time handed into that landing's box
      // (held-draft-handoff) — what the New task card's Open does, without
      // the card. Only a draft the landing can hold (rail-panel
      // `panelTakesDraft`); the rest keep their card.
      if (row && panelTakesDraft(row) && row.draft_id) {
        const at = row.target || row.project;
        if (!at) return false;
        first?.();
        const key = taskDraftKey(row.draft_id);
        const version = draftVersion(key);
        handHeldDraft({
          file: at,
          key,
          form: (row.form ?? null) as TaskDraftForm | null,
          ...(version !== undefined ? { version } : {}),
        });
        void now.current.openRightView({ kind: "chat", file: at, query: "" });
        return true;
      }
      return false;
    },
    openMode: (mode: string) => {
      const m = now.current.pubModes;
      if (m) void now.current.openRightView({ kind: "mode", mode, file: m.path, ...(m.rev ? { rev: m.rev } : {}) });
    },
    openHome: () => openHomeRef.current(),
    hide: () => void now.current.openRightView(null),
  }).current;

  // THE PANEL CHAT'S "Create New Task for <place>" (ui/PlaceSwitchRow): the
  // + menu's new task, named as the menu names it. One object per name.
  // A page with no place of its own (Home, Tasks, Bots…) still opens the
  // default folder's, but the row names none (Akshil, 2026-12-15).
  // …and on a canvas with a node selected, the node too: the new task opens
  // on it (its target is the node's file), so the row says where it lands.
  const newTaskNode =
    railPlace.kind === "canvas" && railNewTask.target && /\.(py|json|md|html)$/.test(railNewTask.target)
      ? nodeName(railNewTask.target.slice(railNewTask.target.lastIndexOf("/") + 1))
      : null;
  // …and on a file's tab, the file: its new task works on it (D1698), so
  // the row says `folder/file` as a canvas says `canvas/node`.
  const newTaskFile =
    railPlace.kind === "file" && railNewTask.target && railPlace.file.replace(/\/+$/, "") === railNewTask.target.replace(/\/+$/, "")
      ? railNewTask.target.slice(railNewTask.target.lastIndexOf("/") + 1) || null
      : null;
  // THE ROW SAYS WHERE IT LANDS (Akshil, 2026-12-15: "+ new task in
  // what?"): a page with a place whose folder is not known yet (a canvas
  // whose clone is not here, or synced by another process) opens the default
  // folder — so it says "Fused", not the canvas. Only a page with no place
  // of its own (Home, Tasks, Bots…) leaves the name off.
  const newTaskWord = railNewTask.target
    ? newTaskNode || newTaskFile
      ? `${newTaskTag}/${newTaskNode || newTaskFile}`
      : newTaskTag
    : railRoot === placeRoot(NO_PLACE)
      ? null
      : "Fused";
  // …AND TO THE PANEL'S CHAT SUCH A PAGE STANDS ON THAT DEFAULT FOLDER
  // (D1689; Akshil, 2026-12-15: "empty state fused on home, tasks etc …
  // if i click on new task here it takes me nowhere"): a Fused chat there is
  // not "another place", so its tag stays plain and its composer says
  // nothing. The rail keeps `railRoot`.
  const noPlaceRoot = placeRoot(NO_PLACE);
  const panelRoot =
    railRoot === noPlaceRoot && config.fused_dir ? placeRoot({ kind: "folder", dir: config.fused_dir }) : railRoot;
  // THE ACTIVE TAB AS A WEB TAB (D1742, BT-16; contract §5), read when a
  // panel chat's first message goes: its profile folder (the place its page
  // published), the profile's name, the site its page is on — and the attach
  // the start owes it: the server told, and the tab's address stamped with
  // `chat=<session>` (the only tab state that is kept: reload, restore and
  // reopen-closed-tab bring it back attached).
  webTabRef.current = (): WebTabStart | null => {
    const id = st.active;
    const t = st.tabs.get(id);
    if (!t || !browserCtl.current || !profilesOn()) return null;
    const href = readFrameLoc(frames.get(id)) ?? t.url;
    if (!isBrowserUrl(href)) return null;
    const said = liveInfo(R.places.get(id), frames.get(id))?.place as RailPlace | undefined;
    const placeNow = said ?? t.place;
    if (!placeNow || placeNow.kind !== "folder") return null;
    const profile = profileOf(href) ?? defaultProfileId();
    const row = profileById(profile);
    if (!row) return null;
    const web = webUrlOf(href);
    return {
      folder: placeNow.dir,
      profile,
      name: row.name,
      site: siteOfPath(placeNow.file ?? null),
      url: web,
      start: isStartPage(href),
      attach: (sid) => attachWebChat(id, sid, profile, web),
    };
  };
  // A profile's History page: its home is the profile's, by name alone.
  const onHistory = historyProfileOf(st.tabs.get(st.active)?.url ?? "") !== null;
  const newTaskHere = useMemo(
    (): NewTaskHere => ({
      word: newTaskWord,
      fallback: !railNewTask.target && newTaskWord !== null,
      target: railNewTask.target || null,
      open: (carry, landed) => openHomeRef.current(false, carry, landed),
      webTab: () => webTabRef.current(),
      history: onHistory,
    }),
    [newTaskWord, railNewTask.target, onHistory],
  );

  // THE PANEL'S STATE PICKS THE RAIL'S MODE (WS-41): open, the rail drives
  // it and its hovers say the title only; closed, the rail reads what the
  // panel shows and drives nothing — a click shows its card, held and
  // pinnable as a favourite's, and the panel opens from a card's Open,
  // which reaches this host like any hop.
  // THE + IS LIT ONLY FOR THE HOME IT WOULD OPEN: a chat's Back leaves the
  // panel on ITS folder's home, which is not the active tab's — the + must
  // not read as open there (its click then brings the active tab's).
  const panelOpen = !!view;
  const showsJson = JSON.stringify(
    ((): RailPanelShows => {
      const shows = showsOf(view);
      return shows.kind === "home" && view?.kind === "chat" && view.file !== homeOf
        ? { kind: "chat", sessionId: null, queued: null }
        : shows;
    })(),
  );
  // One object while it says the same (the rail is memoed on it).
  const panel = useMemo(
    (): RailPanel => ({
      open: panelOpen,
      shows: JSON.parse(showsJson) as RailPanelShows,
      openChat: doors.openChat,
      openMode: doors.openMode,
      openHome: doors.openHome,
      hide: doors.hide,
    }),
    [panelOpen, showsJson, doors],
  );

  // The strip's + and its menu: one element while the menu's state stands.
  const home = config.home;
  // …and the left bar's copy of it (D1616): the same menu behind a door of
  // that bar, with its own open state.
  const plusOf = (open: boolean, setOpen: (open: boolean) => void, rail: boolean, at: MenuAt) => (
      <NewTabMenu
        home={home}
        browser={!rail && browserTabsActive()}
        open={open}
        onOpenChange={(next) => {
          // Opened at its + (its door's click): not at an earlier
          // right-click's point.
          if (next) (rail ? setRailMenuAt : setNewMenuAt)(null);
          setOpen(next);
        }}
        rail={rail}
        at={at}
        holdSeq={rail ? railHold : 0}
        onOpenPage={(href) => {
          menuReturn.current = null;
          now.current.open(href, { newTab: true });
        }}
        newTaskIn={newTaskTag}
        onNewTask={() => {
          // The panel's new chat on the shown tab's folder, opened if it is
          // closed (D1624; `openHomeRef`): what the bar's New task door's
          // double-click did, now that the bar has no such door.
          menuReturn.current = null;
          // FROM THE LEFT BAR, THE FOLDER'S TAB COMES TOO (D1637; Akshil,
          // 2026-12-13: "if not already open it should open the left tab as
          // well. so in home tasks etc it will open fused"): a page with no
          // folder of its own (Home, Tasks, Bots…) gets the default folder
          // as the active tab — the tab already on it, else a new one — and
          // the new chat rides on that history step, as a ring's open does
          // (D1633). A canvas, folder or file tab is the row's folder
          // already: it stays.
          const withTab = rail && !!homeTabHref;
          if (withTab) {
            now.current.open(homeTabHref, { newTab: true });
            R.joinRightUntil = performance.now() + 1500;
          }
          openHomeRef.current(withTab);
        }}
        onSearch={(seed) => {
          menuReturn.current = null;
          openSearch(undefined, seed);
        }}
        returnFocus={(toShownTab) => {
          // The search's key closed it: the search has the keyboard.
          if (menuToSearch.current) {
            menuToSearch.current = false;
            menuReturn.current = null;
            return false;
          }
          // A page was picked, or the page was pressed: the tab on
          // screen takes the keyboard — a new one, the one switched
          // to, or the one already there (where nothing else would
          // move the keys).
          const frame = toShownTab ? (frames.get(st.active) ?? null) : menuReturn.current;
          menuReturn.current = null;
          return frame && frame.isConnected && frameShown(frame) ? frame : null;
        }}
      />
  );
  const plus = useMemo(() => plusOf(newMenu, setNewMenu, false, newMenuAt), [home, newMenu, newMenuAt, frames, st, newTaskTag]);
  // A RIGHT-CLICK ON THE STRIP'S EMPTY SPACE (TabStrip `onEmptyMenu`) opens
  // the strip's + menu, as ⌘T does (`newTab`), at the pointer. One callback
  // for the memoed strip.
  const openNewMenuFromStrip = useCallback((at: { x: number; y: number }) => {
    live.current.newTab();
    setNewMenuAt(at);
  }, []);
  // …AND ON THE LEFT BAR'S EMPTY SPACE, the bar's + menu (D1616), at the
  // pointer, held as a click on its door holds it. The bar is the shell's (GlobalSidebar) and
  // the rail is drawn into it through a portal, so this listens on the
  // document: a right-click inside #sidebar that nothing else took (a door's
  // or a row's own menu prevents the default) and that is not on a control.
  const railPlusShown = tasksLeft && !!(railTopSeat || railSeat);
  useEffect(() => {
    if (!railPlusShown) return;
    const onMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const at = e.target instanceof Element ? e.target : null;
      if (!at?.closest("#sidebar")) return;
      if (at.closest("button, a, input, textarea, select, [role='button'], [role='menuitem'], [role='tab'], [role='link']")) return;
      e.preventDefault();
      setRailMenuAt({ x: e.clientX, y: e.clientY });
      setRailMenu(true);
      setRailHold((n) => n + 1);
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, [railPlusShown]);
  const railPlus = useMemo(
    () => (tasksLeft ? plusOf(railMenu, setRailMenu, true, railMenuAt) : undefined),
    [home, railMenu, railMenuAt, railHold, frames, st, tasksLeft, newTaskTag, homeTabHref],
  );
  // THE STRIP'S END (D1624, D1625; Akshil, 2026-12-12: "ask ai in the
  // remaining 80px with the default harness icon. instead of the expand
  // sidebar icon. in tabbar"): with the task rail on the left bar nothing
  // stands at the window's right edge while the panel is closed, and the bar
  // has no New task door — "Ask AI", under the default agent's mark, is the
  // panel's way back, on the shown tab's new chat (`openHomeRef`, the +
  // menu's "New task in …"). IT NEVER GOES (D1626; Akshil, 2026-12-12: "the
  // ask ai button should never go away when click on it, it opens new chat
  // page for the active tab"): with the panel open it is the new chat's
  // door from any chat the panel shows.
  // GREYED WHILE THE PANEL ALREADY SHOWS THAT NEW CHAT (D1627; Akshil,
  // 2026-12-12: "if sidebar is visible and in new chat mode, we grey it out.
  // if it is not in new chat mode or collapsed we show it as is"): the click
  // would open what stands. Another folder's new chat (a chat's Back) is not
  // this one, so the button stays live there; nor is a chat known only by
  // its run (a first send, before its session id exists).
  // IT SAYS "New task", IN A BORDER (D1710; user, 2026-12-18: "we just want
  // a simple way for the user to create a new task for what they are
  // seeing"): on a soft plate, so it reads as a button, in the seat Ask AI had
  // ("don't move the button"). No folder name on it: names look alike
  // (canvas_47, canvas_48).
  const askStands = !!view && view.kind === "chat" && blankChat(view.query) && view.file === homeOf;
  // …nor on Home (user, 2026-12-18: "same with home page, remove the button
  // there as well").
  const onTasksPage = isTasksUrl(activeUrl) || isBotsUrl(activeUrl) || isHomeUrl(activeUrl);
  const stripTail = useMemo(
    () =>
      // NOT ON THE TASKS PAGE (D1711; user, 2026-12-18: "remove the new task
      // button when in task list page"; "same with bots page"): the page has
      // its own.
      tasksLeft && !onTasksPage ? (
        <button
          type="button"
          className="ws-strip-ask"
          data-ws-ask=""
          // Its name, also while the bar is full and it is its mark alone
          // (D1680, workspace.css `.is-full`).
          aria-label="New task for this tab"
          title={`New task in ${newTaskTag}`}
          disabled={askStands}
          onClick={() => openHomeRef.current()}
        >
          <svg width="13" height="13" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 4.5H5.5A1.5 1.5 0 0 0 4 6v10.5A1.5 1.5 0 0 0 5.5 18H16a1.5 1.5 0 0 0 1.5-1.5V12" />
            <path d="m15.5 3.8 2.7 2.7L11 13.7l-3.2.5.5-3.2z" />
          </svg>
          <span className="ws-strip-ask-label">New task</span>
        </button>
      ) : null,
    [tasksLeft, newTaskTag, askStands, onTasksPage],
  );

  // THE ACTIVE TAB'S HOME, SAID TO THE PANEL (D1682): its new chat's target
  // and the tab's place, so the panel's home on that target lists the rail's
  // two sections — the open file's chats then its folder's, the selected
  // node's then the canvas's (apps/claude `PanelHomeContext`). Keyed by the
  // place's JSON: a page republishing the same place moves nothing.
  const railPlaceJson = JSON.stringify(railPlace);
  const panelHome = useMemo(
    (): PanelHome => ({ home: homeOf, place: JSON.parse(railPlaceJson) as RailPlace }),
    [homeOf, railPlaceJson],
  );
  // Closed, it draws nothing (WorkspacePanel).
  const rightPanel = (
    <WorkspacePanel
      view={view}
      chats={R.chats}
      ask={R.ask}
      chatHost={chatHost.current}
      chatEvents={R.chatEvents}
      onHide={doors.onHide}
      onDragClose={doors.onDragClose}
      onDetachView={doors.onDetachView}
      onNavigate={doors.onNavigate}
      annotateTarget={annGetters.current.target}
      annotatePage={annGetters.current.page}
      pageSignal={st.active + "\n" + (st.tabs.get(st.active)?.url ?? "")}
      pageBarHost={pageBar}
      onShowPage={doors.onShowPage}
      onPageNotes={onPageNotes}
      pageRoot={panelRoot}
      // NO "THIS TASK IS FOR …" ON THE TASKS PAGE (D1704; Akshil,
      // 2026-12-15): every task listed there belongs to it, so a panel chat
      // opened from it is not on "another place".
      newTaskHere={isTasksUrl(activeUrl) ? null : newTaskHere}
      // …NOR A BACK (D1711; user, 2026-12-18: "remove the back button when in
      // tasks list page"; "same with bots page"): the list a chat's Back would
      // go to is the page.
      noBack={isTasksUrl(activeUrl) || isBotsUrl(activeUrl)}
      listening={panelListening}
      onStopListening={stopPanelListening}
      onOpenNotes={(path) => void openInNewTab(urlForFsPath(path))}
    />
  );

  // "TASKS ON THE LEFT" (platform/lib/tasks-left-flag; Akshil and Isaac,
  // 2026-12-11): the rail rides the left bar's column (platform/lib/
  // rail-seat) and the panel keeps the row's right edge (D1615). THE ROW'S
  // CHILDREN KEEP THEIR ORDER IN THE TREE — tabs, panel, rail — on either
  // side: the rail's column is drawn in its seat through a portal, so no tab
  // frame moves, and a moved frame reloads (TM-5). The rail waits for its
  // seat, and is a fresh mount on each side (the key): its cards' places are
  // worked out for the side it stands on.
  return (
    <div className="shell-main-row ws-row">
      <div className="ws-left">
        <TabStrip
          tabs={stripTabs}
          onSelect={doors.onSelect}
          onClose={doors.onClose}
          onMenuClose={doors.onMenuClose}
          onPin={doors.onPin}
          onReorder={doors.onReorder}
          plus={plus}
          onEmptyMenu={openNewMenuFromStrip}
          endGap={tasksLeft}
          tail={stripTail}
        />
        <div className="ws-pagebar" ref={setPageBar} />
        <div className="ws-frames" ref={framesBox}>
          {/* MOUNT order, append/remove only (TM-5) — never strip order. */}
          {st.mounted.map((id) => {
            const live = st.tabs.get(id);
            const t = live ?? retiring.get(id);
            if (!t) return null;
            if (live && waitsForKept(id, live)) return null;
            return (
              <iframe
                key={id}
                // BEFORE src: the page reads its role off this element at
                // module init (router.ts WS_ROLE).
                // Every tab frame is a "tab" (the role is read once, at load,
                // and a tab may show Home now and a canvas later): a pinned
                // tab's rules are the host's own (`takeHop`, `readTab`).
                data-ws-role="tab"
                ref={(el) => {
                  if (el) frames.set(id, el);
                  else if (!st.tabs.has(id) && !retiring.has(id)) frames.delete(id);
                }}
                className="ws-frame"
                title={labelOf(t)}
                src={t.src}
                onLoad={(e) => onFrameLoad(id, e.currentTarget)}
                style={id === st.active ? undefined : FRAME_HIDDEN_STYLE}
              />
            );
          })}
        </div>
      </div>
      <PanelHomeContext.Provider value={panelHome}>{rightPanel}</PanelHomeContext.Provider>
      {/* THE WINDOW'S ONE RAIL (WS-20): fed by what the active tab's page
          published, its clicks the panel's (`panel`). No Git door (WS-21):
          Git is a page mode in the tab. */}
      {(!tasksLeft || railSeat) && <Rail
        key={tasksLeft ? `left-${railSeatCount()}` : "right"}
        seat={tasksLeft ? railSeat : null}
        navTop={railTopSeat ? undefined : railPlus}
        place={seatPlace}
        newTask={railNewTask}
        activeSessionId={rightSession(view)}
        onOpenChat={doors.onOpenChat}
        onCardPinned={doors.onCardPinned}
        {...(canvasSelect ? { onSelectNode: doors.onSelectNode, onTagSelect: doors.onTagSelect } : {})}
        panel={panel}
        otherPlaces={otherPlaces}
        botsTabs={botsTabs}
      />}
      {/* THE BAR'S + STANDS OVER THE BAR'S OWN ICONS (D1619; Akshil,
          2026-12-11: the bar reads +, Bots, Tasks, New task): drawn in the
          frame's box above them (platform/lib/rail-seat `setRailTopSeat`),
          not in the rail's column, which starts under Tasks. */}
      {railPlus && railTopSeat && createPortal(railPlus, railTopSeat)}
      {/* THE WINDOW'S IN-APP SEARCH (SPEC §57): drawn here, over every tab,
          since a frame could only cover itself. A
          pick, or a close, gives the keyboard to the tab on screen when what
          had it is gone. */}
      <InAppSearch home={config.home} onPick={openSearchRow} afterPick={focusShownTab} fallbackFocus={focusShownTab} />
      <TasksDialogHost dialog={R.desk.current} onAnswer={answerTasksDialog} />
      {closeAsked && st.tabs.has(closeAsked) && (
        <ConfirmDialog
          title="Claude is working in this tab"
          message="Closing it stops that step. The chat can open the page again."
          confirmLabel="Close tab"
          cancelLabel="Keep"
          onConfirm={() => {
            setCloseAsked(null);
            // The dialog had the keyboard: the shown frame takes it.
            focusFrameAfterClose.current = true;
            closeByUser(closeAsked);
          }}
          onCancel={() => {
            setCloseAsked(null);
            focusShownTab();
          }}
        />
      )}
    </div>
  );
}
