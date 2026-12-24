// THE RAIL (the owner's name for it, 2026-11-05): the 48px column at the
// window's right edge (owner, 2026-10-26: "a very min width column, like we
// have for the fused render left sidebar, just a single width column with the
// button"). WHERE it stands is a `RailPlace` (claude-rail-lib): a canvas, a
// folder, a file — the active tab's page — which decides whose chats ride it
// and what the + makes a task on; everything below is the same on each. The
// canvas-specific parts (a node narrows the rail; the card's node chip
// selects in the workbench) are the `canvas` place's alone and are said so.
//
// The same 48px column as the global sidebar's rail, in the same vocabulary
// (sidebar.css: .sidebar-rail-btn, .sidebar-rail-items),
// so the two edges of the window read as one idea. Top to bottom:
//   - THE PANEL BUTTON (platform/ui/PanelIcon, right half): "Show the panel" /
//     "Hide the panel", the workspace's right panel's toggle (rail-panel.ts).
//     No Tasks or Bots door stands here on a rail at the window's right:
//     those pages are icons on the LEFT rail. Riding the left bar the rail
//     draws the Bots door itself, with its window A card (`navDoor`; D1620),
//     at its FOOT; it draws no Tasks door and no New task door there (D1624).
//   - NEW TASK, at the head of the list (owner, 2026-10-28: "the + icon
//     should be at the top of the list and it should show a new task modal
//     when we click it, instead of opening the sidebar"). It opens the Tasks
//     page's own card (shell/NewJobModal), prefilled and locked on the place,
//     and the task lands on the rail through the pulse like any other.
//   - EVERY LIVE CHAT OF THE PLACE, in the List view's order (owner,
//     2026-10-27: "show all chats we have here, and when we hover we see
//     recap, title — whatever we show in list view"; 2026-10-28: no archived
//     rows, the List's sort — claude-rail-lib.ts), then the other tabs' under
//     a hairline, each section capped with a count item (`capSections`). One
//     status ring each — the Tasks page's own (`StatusIcon`: lane colour,
//     unread fill, "!" when it is waiting on you) — and the hover is the list
//     row's own caption: the same `data-hint-title` / `data-hint-reply` the
//     row's title carries (platform/lib/hints), built from the same
//     `cardTitleLine`.
//
// THE WORKSPACE'S RAIL, AND ITS ONLY MOUNT (shell/workspace/WorkspaceHost):
// at the window's right edge, past the host's right panel, open or shut.
// Claude's chats live in that one panel (rail-panel.ts).
//   - A LIST RING'S PRESS PINS ITS CARD while the panel is closed (claude-
//     rail-lib `ringPress`; owner, 2026-11-08); beside the open panel it
//     drives the panel (`railDrives`). A favourite's ring is its card's.
//   - THE LIST SCROLLS, every ring drawn, its scrollbar hidden (`.is-scroll`).
//
// THE RAIL'S FOOT, 2026-11-05 (owner): the LIST is at most ten rings tall
// and scrolls, its edges fading where there is more (`listEdges`); a new
// place starts it at the top, and the active ring is scrolled into view
// without reordering anything. The BLOCKED chats (rail-peek-lib `favLike`,
// claude-rail-lib `favSeats`) stand at the head of the favourites' section
// as favourites in all but the star — temporary favourites. The starred
// stand newest star first.
// The PINNED BOTS (`pinnedBots`, platform/lib/botsPulse `useBotsRows`) stand
// under them, each a door to its page. The list stands beside the open panel
// on its HOME too (owner, 2026-11-06: the same rings whether a chat is open or
// the panel is on Recent). While the rail stands the document carries its width
// (`railUp`, `--claude-rail-w`) and the notification column and the shadcn
// menus keep off it (platform/lib/rail-gutter).
//
// A SELECTED NODE SORTS THE RAIL (owner, 2026-11-10; it narrowed it from
// 2026-10-29): every chat on the canvas stays, the node's first, then a
// hairline, then the rest faded (claude-rail-lib `railRows`, `off`) — and the
// + makes a task ON the node — the card locked on the node's file, so the new
// task is filed under the node (`task.canvas.file`).
//
// AN OPEN FILE SORTS ITS FOLDER'S RAIL THE SAME WAY (owner, 2026-11-16: "let's
// do the same with file explorer, when we open a file"): the explorer's file
// page hands its folder with the file (`place.dir`), and the rail is the
// folder page's own list — the file's chats first, the hairline, the folder's
// and its other files' chats faded. The + still makes a task on the file.
//
// THE + WAITS FOR ITS PLACE (`NewTaskSeed.waiting`): until the clone exists
// ("Loading the canvas…") or while the selected node's file is still being
// written ("Saving <file>…") the + is held. A task made before the node's
// file is on disk would have nothing to be filed under.
//
// A HOVER OPENS THE CHAT ITSELF (owner, 2026-10-30): resting on a ring — or
// focusing it — opens
// that chat as a live card beside the rail (RailPeek.tsx): the transcript to
// scroll, the composer to type into, every seat a chat has. The
// timings (open after 150ms, swap between rings without closing, 250ms of
// grace to cross to the card, never close under a card that holds the
// keyboard) are rail-peek-lib's `PeekIntent`; this file only reports the
// rings' pointer and focus to it and draws what it says. A HOVER-ONLY card
// goes with the pointer (on the grace); a card a click has opened is held
// (next paragraph). ArrowLeft on a focused ring is the keyboard's way into the
// card. Off, the rings keep their one-line pointer caption (`data-hint`); on,
// the card replaces it — two captions for one hover would be noise.
//
// A CLICK HOLDS IT (owner, 2026-10-31: "when I hover on an item we show the
// preview; if I click, the preview stays"; 2026-11-03: "a click keeps it open
// — remove the pin button"). A press on a ring (PeekIntent `press`) — or
// anywhere in the card (`pressStart`) — PINS the card, and a pinned card is
// HELD, the one thing: the pointer leaving no longer closes it, and neither
// does a press outside (the +, the panel button and the seam included), a
// press into the workbench frame, Escape, or the all-chats seat — only the
// card's × and its Open do. (Until 2026-11-03 the hold was a second step, a
// pin button in the card's head; the press does both now, `pin` below.) A
// press on a ring never closes it. The card's Open opens the chat in the
// panel, and a modified press still follows the link. THE PRESS LANDS IN THE
// COMPOSER: a plain press puts the keyboard in the card's composer
// (`focusComposerSoon`), ready to type. With no room for a card, the press
// is the chat's door (`openChat`; the first such press included).
//
// FAVOURITES (owner, 2026-11-03): the card's STAR (RailPeek) makes a chat a
// favourite — server-side, global, so every window lists the same ones (api
// `setTaskFavourite`; `starred` on the pulse); the rail's normal list leaves
// them out; the panel's Recent lists them (with their star) (owner, 2026-11-05). Which favourite's card
// is OPEN is per window (2026-11-04, below). The consequences here:
//   - THE RAIL'S LAST SECTION HOLDS THEM: a ring for
//     every starred chat from ANY place (claude-rail-lib `favSeats` — not
//     `onRail`), newest first. A starred chat on this place keeps its ring
//     in the list above too (`onStarred`, below: a star moves nothing). The
//     node's narrowing is the list's alone — the section holds every
//     favourite, node or no node.
//   - A FAVOURITE'S RING HOVERS LIKE A LIST RING (owner, 2026-11-04: "when we
//     hover over favourites we don't show preview if there is no favourite
//     open — why?"): resting on it previews that chat in window B (hover
//     mode) when no favourite's card is open; with one open, every favourite
//     ring's hover is its caption alone (owner, 2026-11-04: "only the
//     tooltip with the title").
//     The two windows are independent: window A (the list's card) and window
//     B (the favourite's card, FavouritePeek). A fav ring's hover previews in
//     B and never touches A's pin; nothing in one section opens or closes
//     the other except star / unstar; A shrinks while B is open.
//     Its press opens the favourite's card and lets the hover card go — and
//     so does a press on that hover card's where-chip that leaves the page
//     (`onChipLeave`): the chat goes with the reader, in its own card.
//   - ONE ACTIVE RING PER SECTION (owner, 2026-11-04: "in one section at a
//     time only one item should be active"): the favourites' is their open
//     card's ring, else their last-pressed ring; the list's is the ring its
//     pinned card shows, else its last-pressed ring, else the URL's session
//     (claude-rail-lib `activeRing`). A hover's wash is a hover, not a mark.
//   - TWO LAST MARKS (owner, 2026-11-04: "last select of fav is diff from
//     last selected of the list, both of them should show their last
//     selected"): the list's last press (platform/lib/last-chat
//     `setLastChat`, which its `activeRing` reads) and the section's
//     (`setLastFav`) are two stores; a press in one moves only its own.
//   - ONE FAVOURITE'S CARD MAY BE OPEN AT A TIME, PER WINDOW (owner,
//     2026-11-04: "if I have multiple windows open, the open favourite
//     shouldn't sync; the list items (stars) do sync"): this window's open
//     key is client-side (platform/lib/last-chat `useFavOpen`), not the
//     server's `starred_open`. That card is the SHELL'S (FavouritePeek), not
//     this rail's: it stands at the bottom right beside whichever rail is on
//     the page, so a page hop never remounts it. A press on a favourite's ring
//     opens it (`openFavourite`), the card's × closes it — nothing is written
//     to the server; this rail only registers itself for it (fav-peek-store)
//     and keeps its own card clear of it (`avoid`: above it, else to its left).
//   - NO ACCENT on a favourite's ring or card — the held accent of 2026-11-02
//     is gone for every card, held ones included.
//
// A PINNED CARD MOVES ONLY ON A PRESS (owner, 2026-11-02: "click only" — the
// click-or-hover trigger pref of 2026-10-31 is gone): resting on another
// LIST ring shows that ring's title and moves nothing; its press swaps the
// chat. (A favourite's ring is the exception, above.)
// A pinned card can also be RESIZED from its left corners, and keeps that
// size for the next pin (RailPeek). The hover card and the pinned one are ONE
// SIZE — the remembered one — and either resizes it (RailPeek `oneSize`).
//
// A press into the workbench frame is not seen by this document; it is heard
// as the window's blur with the frame holding the focus — which is why the
// page stops handing the frame focus on a mere pointer ENTER while a pinned
// card is up (`onCardPinned`, CanvasWorkspace `focusCanvasOnEnter`):
// otherwise crossing the canvas would read as a click on it. (A held card
// ignores that blur too; the rule stays for the moment a hold is let go while
// the pin is still up — a chat filed from its card.)
//
// A PRESS CLEARS THE DOT (owner, 2026-11-01: "if I click on the item it
// should unread and go away"): a plain press on a ring — whether it opens
// the card or the panel — is the reader opening that chat, and opening a
// thread is what clears its badge everywhere else (ScheduleTaskViews
// `openBorrowed`, task-open-read.ts). The write is the List's whole-task
// read; the ring goes hollow at once and stays so until the pulse confirms
// it (claude-rail-lib `readMark` / `keepMarks`: a refused write, or news
// that lands after the press, brings the dot back). A modified press (a new
// tab) clears nothing: the page it opens does its own reading.
//
// NO WAY-BACK SEAT (owner, 2026-11-10: "remove back to canvas button"): the
// canvas glyph that deselected the node (2026-11-01) is gone — with every
// chat on the canvas listed, there is no filter to get out of.
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { SquarePen } from "lucide-react";
import { getSchedule, markWholeTaskRead, type Task, type TaskPulseTask } from "@platform/lib/api";
import { BotDot } from "@platform/ui/BotDot";
import ContextMenu from "@platform/ui/ContextMenu";
import { useUrlVersion } from "@platform/lib/hooks";
import { TaskContextMenu, primeTaskMenu } from "@apps/claude/ui/Kebab";
import { AgentProvider } from "@apps/claude/ui/agent-context";
import { botFailed } from "@platform/lib/bot-status";
import { loadStuck, stuckKnown, stuckNow } from "@apps/bots/state/stuck-actions";
import { archiveAllTasks, botRingRows, fromKeyboard, markAllBotsRead, markAllTasksRead, markBotsRead, railDoorRows, railTasksRows } from "@shell/rail-menu-lib";
import { useBotsAvailable, useBotsMissing } from "@platform/lib/bots-available";
import type { ScreenPlace } from "@platform/lib/screen-context";
import {
  draftDeltaMoved,
  listingReadFailed,
  onDraftChange,
  readListing,
  refreshListing,
  subscribeListing,
  useTasksPulseRows,
  readTasksRows,
  tasksPulseLoaded,
} from "@shell/tasksPulse";
import {
  cardTitleLine,
  draftRing,
  isChatDraftTask,
  isDraftTask,
  liveJobRow,
  relativeWhen,
  taskColumn,
  taskHref,
  taskWhen,
} from "@shell/tasks-lib";
import { StatusIcon } from "@shell/ScheduleTaskViews";
import NewJobModal, { chatHopSeed, reopenTime, type DraftSeed } from "@shell/NewJobModal";
import { fetchDrafts } from "@platform/lib/drafts";
import {
  clearFavOpen,
  favOpen,
  favOpenedAtMs,
  aPins,
  addAPin,
  botPinId,
  dropAPin,
  favPinId,
  favPins,
  hasAPin,
  hasBotPin,
  hasFavPin,
  lastChatId,
  useADetached,
  setFavOpen,
  setLastChat,
  setLastFav,
  useAPins,
  useBotPins,
  useFavOpen,
  useFavPins,
  useLastChat,
} from "@platform/lib/last-chat";
import { draftHref, preloadChat } from "@apps/claude";
import { hideHint } from "@platform/lib/hints";
import {
  activeRing,
  dotCleared,
  dragging,
  favSeats,
  keepMarks,
  nodeName,
  pinnedBots,
  holdBotOrder,
  botRingRoute,
  botStatusWords,
  ringPress,
  placeName,
  placeLabel,
  webPlaceName,
  placeRoot,
  heldThroughTab,
  capList,
  flatRail,
  moreLabel,
  moreWords,
  slotsThatFit,
  SECTION_SLOTS_MAX,
  type RailSection,
  queuedEditHref,
  railRingFailed,
  railRows,
  railScope,
  readMark,
  ringMarks,
  type RailHere,
  type RailPlace,
  type RailRow,
  type ReadMark,
  windowAHovers,
} from "./claude-rail-lib";
import {
  FAV_SETTLE_MS,
  PEEK_MAX_WIDTH,
  PEEK_MIN_HEIGHT,
  PEEK_MIN_WIDTH,
  PeekIntent,
  PEEK_GAP,
  PEEK_INSET,
  clampAnchor,
  railCardSize,
  favLike,
  keepAlive,
  railOnChipLeave,
  railOnStarred,
  railOpenFav,
  pulseFace,
  rowOf,
  railGap,
  railNearEdge,
  statusWords,
  bottomClear,
  type Box,
} from "./rail-peek-lib";
import { publishWindowABox, setSnapGuides } from "./card-snap";
import { popoverDrag } from "@platform/ui/modal/popover-place";
import {
  FLOAT_GRIPS,
  POPOVER_HEAD_SELECTOR,
  dockEdge,
  dockGrips,
  floatPlacement,
  floatResize,
  isDockEdge,
  railPressWindow,
  snapResize,
  viewportOf,
} from "./rail-move-lib";
import { railIntoKey, railOnLeft, railOpensTo } from "@platform/lib/rail-side";
import {
  freezeFromDock,
  magnetBox,
  noteFrontWindow,
  publishPusher,
  publishWindowBox,
} from "./rail-move-store";
import { useTaskSpriteSettled } from "@shell/task-sprite";
import { aPinTask, aPinTasks, pinOf, placeColumn } from "./rail-slots-lib";
import { focusPin, pinSlot, registerPinFocus, syncSlots, useSlots, type Slot } from "./rail-slots-store";
import { PIN_A_ID, pinDomId, usePinHasBox } from "./use-pin-box";
import { publishListCards, useListHosted, withdrawListCards } from "./rail-list-host-store";

const pinNoop = () => {};
const pinNoRing = () => null;
import { setRailResizing, useCardMove } from "./useCardMove";
import { BRIDGE_SELECTOR, aPinWord, cardMode, doorSelector, inFullModal, inRailView, readAPin, ringClick, ringSelector, viewPress, type APin } from "./rail-pin-lib";
import { RailPinButton, useTempOutside, type PressFlag } from "./RailPin";
import {
  dismissFavHover,
  favHoverIntent,
  favPress,
  focusRail,
  registerRail,
  requestFavFocus,
  setRailPage,
  takeQuietFocus,
  useFavHoverKey,
  useFavPeekState,
} from "./fav-peek-store";
import { FAV_PEEK_ID } from "./FavouritePeek";
import { chatDraftKey, peekDraftSyncer } from "@platform/lib/drafts";
import { PLUS_DOOR, PlusPopIntent } from "./plus-pop-lib";
import { installRailZone, railPace } from "./rail-zone";
import { publishPlusRender, registerPlusDoor, usePlusCard, usePlusHosted, withdrawPlusRender } from "./plus-card-store";
import { RailPeek, storedPeekSize, type RailPeekHandle, type RailPeekProps } from "./RailPeek";
import { botHasUnread, botsPulseAnswered, useBotsRows, type BotPulseRow } from "@platform/lib/botsPulse";
import { navigateUrl } from "@platform/lib/router";
import { isMac } from "@platform/lib/platform";
import { onTaskKeptUnread, useCardHeldTasks } from "@shell/task-open-read";
import { isNewTabModClick } from "@platform/lib/new-tab-gesture";
import { showPlaceTab } from "./place-tab";
import { topWorkspaceHost, workspaceHost } from "@platform/lib/workspace-bridge";
import { Face } from "@apps/bots/components/Face";
import type { FaceSubject } from "@apps/bots/lib/face";
import { BOT_PEEK_ID, botHref } from "./BotPeek";
import {
  botCardHandle,
  botCardIntent,
  botCardState,
  botPress,
  botPressed,
  botRing,
  clearBotRing,
  setBotCardHeld,
  setBotCardNoRoom,
  setBotRing,
  useBotCardState,
} from "./bot-card-store";
import { getUiLayout, patchUiLayout, subscribeUiLayout } from "@platform/lib/ui-layout";
import {
  TASKS_CARD_KEY,
  TASKS_PEEK_ID,
  closeTasksCard,
  registerTasksDoor,
  tasksCardIntent,
  tasksCardStore,
  useTasksCard,
} from "./tasks-peek-store";
import {
  BOTS_PEEK_ID,
  botsCardStore,
  closeBotsCard,
  registerBotsDoor,
  useBotsCard,
} from "./bots-peek-store";
import { doorLook, panelShowsTask, panelTakesDraft, railDrives, type RailPanel, type RailPanelShows } from "./rail-panel";
import { RailPanelTab } from "./RailPanelTab";
import RailMoreList, { CountIcon, type MoreListItem, type RingFacts } from "./RailMoreList";
import { setRailWindowOpen, usePlusMenuHeld } from "./plus-menu-store";
import { offerRailMenuTasks } from "./rail-menu-tasks";
import { menuRank } from "./rail-menu-rows";
import { inboxBotKeep, inboxItems, inboxListBots, inboxKeep, inboxSeatOrder, inboxWantsBot, NO_BOTS_TABS, tabsAndUnread, unreadAnywhere, type BotsTabs, type InboxItem } from "./rail-inbox";
import { useTasksInbox } from "@platform/lib/tasks-inbox-flag";
import { railTaskMenu, readFromMenu, starFromMenu } from "./rail-task-menu";

/** THE RAIL'S WIDTH, SAID TO THE DOCUMENT (owner, 2026-11-05: "move the
 *  notification modal to the right a little bit so it doesn't cover the mini
 *  sidebar … basically all menus will shift"): while a rail stands, the
 *  document's `--claude-rail-w` is its width, and every fixed surface on the
 *  window's right edge — the notification column (notifications.css), the
 *  shadcn menus and popovers (platform/lib/rail-gutter `railGutter`) — keeps
 *  off it. A hidden rail says nothing. Counted, so the width is held while any rail stands. */
let railsUp = 0;
/** `width`: the rail's own column on the window's right edge — or 0 for a
 *  rail that rides the left bar's column ("Tasks on the left", platform/lib
 *  rail-seat): nothing stands on the right edge then, and said as 0 rather
 *  than left unsaid, because the panel's own width rule falls back to a
 *  rail's 48px when it hears nothing (workspace.css `.ws-panel`). */
function railUp(width: number): () => void {
  // A test renderer's document has no root element: nothing to say it to.
  const root = typeof document !== "undefined" ? document.documentElement : null;
  railsUp += 1;
  root?.style.setProperty("--claude-rail-w", `${width}px`);
  return () => {
    railsUp -= 1;
    if (railsUp <= 0) {
      railsUp = 0;
      root?.style.removeProperty("--claude-rail-w");
    }
  };
}


/** The hover card's DOM id (one rail per page; the ring's `aria-controls`). */
const PEEK_ID = "claude-rail-peek";


/** The rail's width (claude-rail.css `.claude-rail`). The global sidebar's
 *  rail is the same 48px (platform/lib/sidebarstate SIDEBAR_RAIL_WIDTH). */
const RAIL_W = 48;

/** How long a press's read may stay in flight before the rail gives the dot
 *  back (CodeRabbit on #2049): a write that hangs would otherwise hold the
 *  ring hollow — and a re-press mute — for as long as the browser waits. The
 *  request itself is not cancelled; a write the server applies after the
 *  deadline shows as the pulse's next zero. */
const READ_WAIT_MS = 8000;

/** How long a press waits for the card's composer to mount before it gives up
 *  putting the keyboard there (a cold chat chunk takes ~1s). */
const FOCUS_WAIT_MS = 2500;

/** THE WAIT FOR A CARD'S COMPOSER (`focusComposerSoon`, the bot card's too):
 *  retried by frame until the composer exists and took the keyboard, for
 *  FOCUS_WAIT_MS at most; over the moment the card no longer shows the chat
 *  (`still`), the reader moves the keyboard to a control outside the card
 *  (not the body, not the pressed ring), or does anything themselves — any
 *  later press, and any later key when `keys` (capture, document-wide).
 *  Returns the stop. */
function composerWaitFor(o: {
  still: () => boolean;
  cardId: string;
  focus: () => boolean;
  ring: () => HTMLElement | null;
  keys: boolean;
  onStop: () => void;
}): () => void {
  let live = true;
  let raf = 0;
  const stop = () => {
    live = false;
    cancelAnimationFrame(raf);
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", stop, true);
    o.onStop();
  };
  document.addEventListener("pointerdown", stop, true);
  if (o.keys) document.addEventListener("keydown", stop, true);
  const until = performance.now() + FOCUS_WAIT_MS;
  const attempt = () => {
    if (!live) return;
    if (!o.still()) return stop();
    const card = document.getElementById(o.cardId);
    const a = document.activeElement;
    if (a && a !== document.body && !card?.contains(a) && a !== o.ring()) return stop();
    if (o.focus() && card?.contains(document.activeElement)) return stop();
    if (performance.now() < until) raf = requestAnimationFrame(attempt);
    else stop();
  };
  raf = requestAnimationFrame(attempt);
  return stop;
}

/** Focus into a card once it is drawn (`focusCardSoon`): the class lands a
 *  frame after the show, and a focus on a `visibility: hidden` box does
 *  nothing, so try for a few frames rather than guess the one. */
function cardFocusSoon(cardId: string, focus: () => boolean): void {
  let tries = 0;
  const attempt = () => {
    const card = document.getElementById(cardId);
    if (focus() && card?.contains(document.activeElement)) return;
    if (++tries < 12) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}

/** What the New task card needs from the schedule before it can open: the
 *  permission modes the server offers and the folders existing tasks point at
 *  (NewJobModal `permissionModes`, `recentTargets` — what Scheduled.tsx hands
 *  it off the schedule it already holds; the rail has no schedule, so it asks
 *  on the press). `seq` keys the mount: every press is a fresh card. */
/** One item of the bar's list: a task's seat or the count item
 *  (claude-rail-lib `RailItem`), or — in the inbox (D1632) — a bot's seat. */
type ListItem = InboxItem;
/** Where a bot's seat stands: in the list under the +, or at the foot. */
type BotSeatPlace = "list" | "foot";

interface Card {
  seq: number;
  /** The locked target as it was at the press: a node switched while the
   *  schedule read is out must not move the task (Bugbot on #2015). */
  target: string | null;
  /** The card's WHERE pill at the same press (`NewTaskSeed.where`). */
  where: NewTaskSeed["where"];
  modes: string[];
  recents: string[];
  /** A DRAFT REOPENED IN PLACE (owner, 2026-11-02: "draft open took user to
   *  tasks page instead of just opening the modal"): the stored record the
   *  card mounts on — the Tasks page's own seed (`chatHopSeed` for a chat
   *  draft, the row's `form` for a task draft). Absent on the +. */
  draft?: DraftSeed | null;
  /** The chat record a chat draft's card autosaves back onto (NewJobModal
   *  `chatKey`); "" for a task draft. */
  chatKey?: string;
  /** The time the stored form chose, or null (Scheduled `reopenTime`). */
  time?: Date | null;
  /** THE +'s CARD AS A POPOVER (owner, 2026-11-07, the rail's nav doors):
   *  floating beside the rail, no scrim, like the rail's chat card. Only the
   *  +'s; a draft's card stays the modal. */
  pop?: boolean;
  /** …PINNED, or a hover's preview (owner, 2026-11-07: "hover gives you quick
   *  preview", a click cements it; plus-pop-lib.ts). A pinned card closes by
   *  its × only. */
  pinned?: boolean;
  /** Which popover door opened it (plus-pop-lib): `PLUS_DOOR`, or the draft
   *  ring's key. */
  door?: string;
  /** THE TASK JUST CREATED from this card (NewJobModal `onCreatedChat`): the
   *  remounted card opens on that entry's chat instead of closing. */
  chatEntry?: string;
  /** …and the settings it was created with, for that chat until its row is
   *  listed (CodeRabbit on #2220). */
  chatSeed?: { model?: string; effort?: string; backend?: string };
  /** HELD BY ITS PIN (rail-pin-lib): an outside
   *  press, a press into a frame and a page hop leave it up. `pinned` and
   *  not `held` is TEMP. */
  held?: boolean;
}

/** A draft's fresh record read for its New task card (`readDraftCard`):
 *  the card to open, or the record GONE, or NO ANSWER. */
type DraftRead = { kind: "card"; card: Omit<Card, "seq"> } | { kind: "gone" } | { kind: "unknown" };

/** What the +'s New task card is about, from the page: the page knows what
 *  the panel's own composer would make a task on, and the rail restates it. */
export interface NewTaskSeed {
  /** The locked target (`NewJobModal lockTarget`): the clone or the node's
   *  file on a canvas, the folder on the app page, the folder or the file in
   *  the explorer. Null while the page cannot say yet. */
  target: string | null;
  /** Why the + is held, or null: the open panel has no chat to start one from
   *  until the clone exists ("Loading the canvas…") or while the selected
   *  node's file is still being written ("Saving <file>…"), so the + waits
   *  for the same two waits. */
  waiting: string | null;
  /** The thing the task is ON, for the +'s words ("New task on hex"); null =
   *  the place as a whole ("New task"). */
  on: string | null;
  /** SAID as the canvas and the node, not as the path (Akshil, 2026-10-30):
   *  the card's read-only WHERE pill. Canvas pages only; elsewhere the card
   *  shows the locked path as the Tasks page's own does. */
  where?: { canvas: string; node: string | null };
}

/** How long the + waits on the schedule before opening the card without it
 *  (CodeRabbit on #1998): a read that hangs — not fails — would otherwise
 *  hold the button disabled until the browser gave up on the request. */
const SCHEDULE_WAIT_MS = 8000;

/** How many recent tasks the + menu's Tasks list holds (rail-menu-tasks). */
const MENU_TASKS_MAX = 50;

/** THE COUNT ITEM'S LIST (ClaudeRail `moreOf`, RailMoreList): its one id. */
const MORE_LIST_ID = "claude-rail-more-list";

/** Three ghost seats in a rail section while its answer is on its way (owner,
 *  2026-12-10): a chat ring's round 16px glyph, or a bot face's 28px tile. */
function ghostSeats(kind: "ring" | "face") {
  return [0, 1, 2].map((i) => (
    <span key={i} className="claude-rail-ghost" aria-hidden="true">
      <span className={`skel-bar claude-rail-ghost-${kind}`} />
    </span>
  ));
}

/** A count item's key to window A's hover machine (`intent`): never a task's
 *  (a control character no task key holds). */
const MORE_KEY = "\u0001more:";
const moreKey = (section: RailSection): string => MORE_KEY + section;
const isMoreKey = (key: string): boolean => key.startsWith(MORE_KEY);

/** A TASK'S STATUS RING, as its rail ring draws it (`ringOf`) — and its row
 *  in the count item's list (RailMoreList; owner, 2026-12-10), one copy of
 *  the facts. `unread`: the ring's own rule (its read mark stands until the
 *  pulse agrees). */
function ringFacts({ pulse: t, row }: RailRow, unread: boolean): RingFacts {
  // The live status is the pulse's (fresher than the listing). …and the face
  // too (`pulseFace`: the listing lags it).
  const merged = row ? { ...row, status: t.status, ...pulseFace(t) } : t;
  // The face was given BY HAND (`icon_picked`): worn whatever the star says.
  const picked = !!merged.icon_picked;
  return {
    // The full row's column where it is held: a draft row is `draft` only
    // once `kind` is known (the pulse has no kind).
    status: taskColumn(merged),
    unread,
    background: liveJobRow(t),
    // The red centre dot the List gives a draft row and a settled row holding
    // unsent words (tasks-lib.draftRing).
    draftHeld: !!row && draftRing(merged as Task),
    // Red off `failed` on a SETTLED row only (`railRingFailed`, the List's
    // rule): a chat running again is not drawn Blocked.
    ...(railRingFailed(row, t.status) ? { failed: true } : {}),
    // A face PICKED by hand whatever the star (2026-11-16); one that came with
    // the star only while starred, by the PULSE's word — the row the star
    // itself is read from: the listing row lags it, and its old slot would
    // keep the glyph on an unstarred ring.
    icon: picked || t.starred ? (merged.icon_slot ?? null) : null,
  };
}

/** A hidden seat in its ring's hover row's words (ClaudeRail `ringOf`'s
 *  `data-hint-*`): the place pill, the title, the count, the time — and its
 *  status ring (`ringFacts`). */
function moreItem(seat: RailRow, shows: RailPanelShows, read: (t: TaskPulseTask) => boolean): MoreListItem {
  const { pulse: t, row, off } = seat;
  const merged = row ? { ...row, status: t.status, ...pulseFace(t) } : t;
  const line = cardTitleLine(merged);
  const draft = !!row && isDraftTask(row);
  const unread = t.unread > 0 && !read(t);
  return {
    key: t.key,
    title: line.hint || line.text || t.title || "Chat",
    place: placeLabel(t),
    // The Tasks list's own count (ScheduleTaskViews: never under one — a
    // session of slash commands alone counts no typed message).
    count: row && !draft ? String(Math.max(1, row.message_count ?? 0)) : "",
    when: draft ? "" : row ? taskWhen(merged as Task).text : relativeWhen(t.happened_at || t.last_active || 0),
    // The ring's own rule: its read mark stands until the pulse agrees.
    unread,
    current: panelShowsTask(shows, t),
    off: !!off,
    ring: ringFacts(seat, unread),
    rank: menuRank(taskColumn(t)),
    at: t.happened_at || t.last_active || 0,
  };
}

/** A seat's door: a draft's New task card (`draftHref`, as the List's row
 *  press), every other row's chat (`taskHref`, on the pulse's live status).
 *  Null while a pulse-only draft waits for the listing to name it. */
function seatHref({ pulse: t, row }: RailRow): string | null {
  const merged = row ? { ...row, status: t.status } : t;
  return (row && isDraftTask(row) ? draftHref(row) : null) ?? taskHref(merged) ?? queuedEditHref(row, t.status);
}

/** The schedule's answer for the card, or empty if the read fails or outlasts
 *  `SCHEDULE_WAIT_MS` — either way the card opens (see `openNewTask`). */
function cardSeed(): Promise<{ modes: string[]; recents: string[] }> {
  const empty = { modes: [] as string[], recents: [] as string[] };
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(empty), SCHEDULE_WAIT_MS);
    getSchedule().then(
      (s) => {
        window.clearTimeout(timer);
        resolve({ modes: s.permission_modes, recents: s.entries.map((e) => e.target) });
      },
      () => {
        window.clearTimeout(timer);
        resolve(empty);
      },
    );
  });
}

/** The foot's pinned bots, in the order first drawn this page load
 *  (claude-rail-lib `holdOrder`). */
let heldBotOrder: string[] = [];

/** IS THE +'s CARD MID-CREATE? (Modal's `data-busy`; CodeRabbit on #2220.)
 *  Read off the card, not its ✕ — the card hides its ✕ while it shows a chat,
 *  and an idle card must still give way to another card. True with
 *  no card standing, as the missing ✕ used to read. */
function popBusy(rail: HTMLElement | null): boolean {
  const card = rail?.ownerDocument.querySelector(".modal-popover .modal-dialog");
  return !card || card.hasAttribute("data-busy");
}


/** The + popover's box as window A's (card-snap.ts) — stable, so the Modal's
 *  publish effect runs only when the box moves. */
function publishPlusBox(box: Box | null): void {
  publishWindowABox("plus", box);
}

/** …and its live box, docked or floating, for window B's head drag to snap
 *  its edges to (rail-move-store `windowBox`; owner, 2026-11-17). */
function publishPlusLiveBox(box: Box | null): void {
  publishWindowBox("a", "plus", box);
}
function publishPlusBoxes(box: Box | null): void {
  publishPlusBox(box);
  publishPlusLiveBox(box);
}
/** FREE PINS (rail-slots-lib), the + card's three sayings — each a stable
 *  function, as the ones above. PINNED, it floats: its box is the section's
 *  pin's, and it pushes nothing. */
function publishPlusPinBox(box: Box | null): void {
  publishWindowBox("a", "plus", box, PLUS_PIN);
  publishPusher("a", "plus", null);
}
/** The + card's word among section A's pins, and its pin's id (rail-pin-lib
 *  `aPinWord`). */
const PLUS_PIN = "plus";
/** A non-pin opened by a click: beside the rail, and it pushes the pins it
 *  would cover. */
function publishPlusDockPush(box: Box | null): void {
  publishPlusBoxes(box);
  publishPusher("a", "plus", box);
}
/** A hover's preview: beside the rail, pushing nothing. */
function publishPlusDockQuiet(box: Box | null): void {
  publishPlusBoxes(box);
  publishPusher("a", "plus", null);
}

/** What a pinned slot of the list's card needs off the rail that builds it
 *  (`ListSlotCard`): its seat, the rail, and the doors. */
interface ListPinCtx {
  seatOf: (key: string) => RailRow | null;
  railEl: HTMLElement | null;
  place: RailPlace;
  here: () => RailHere | null;
  pageRoot: string | null;
  onReload: () => void;
  openChat: (href: string) => void | Promise<boolean>;
}

/** ONE SLOT OF THE LIST'S CHAT CARD (rail-slots-store "THE SLOTS OF A CHAT
 *  WINDOW"; owner, 2026-11-18, many pins 2026-11-24): the same component in
 *  either role, so the pin's press — the free slot taking the pin — re-renders
 *  the card the reader pinned and never remounts it. FREE (`free`): the card
 *  as it always was, the rail's machine driving it. PINNED (`slot.pin`): its
 *  own task, frozen where its pin left it, answering only to its × and its
 *  Open door — each pinned slot with its own seat, box and keyboard. Its ×
 *  (or its task gone) fades it out where it stands: its seat lingers as the
 *  slot closes (`slot.closing`), and the card is drawn hidden till the slot
 *  goes. */
function ListSlotCard({
  slot,
  free,
  freeRef,
  pin,
}: {
  slot: Slot;
  /** The free slot's card as the rail builds it; null in a pinned slot. */
  free: RailPeekProps | null;
  freeRef: MutableRefObject<RailPeekHandle | null>;
  pin: ListPinCtx;
}) {
  const key = free ? null : slot.pin;
  const word = key !== null ? aPinWord({ kind: "task", key }) : null;
  const liveSeat = key !== null && !slot.closing ? pin.seatOf(key) : null;
  const fade = useRef<RailRow | null>(null);
  if (liveSeat) fade.current = liveSeat;
  const view = key !== null ? (liveSeat ?? fade.current) : null;
  const kept = useMemo(() => (view ? [view] : []), [view]);
  const placed = usePinHasBox("a", word, !!liveSeat, pin.railEl);
  const pinRef = useRef<RailPeekHandle | null>(null);
  const pinUp = !!liveSeat && placed;
  useEffect(() => {
    if (!pinUp || word === null) return;
    return registerPinFocus(word, () => !!pinRef.current?.focusComposer() || !!pinRef.current?.focusChat());
  }, [pinUp, word]);
  if (free) return <RailPeek ref={freeRef} {...free} />;
  if (word === null || !(liveSeat ? placed : !!view)) return null;
  return (
    <RailPeek
      ref={pinRef}
      id={pinDomId(PIN_A_ID, slot.id)}
      win="a"
      pinId={word}
      shown={liveSeat}
      kept={kept}
      anchorOf={pinNoRing}
      railEl={pin.railEl}
      place={pin.place}
      onReload={pin.onReload}
      onPointerEnter={pinNoop}
      onPointerLeave={pinNoop}
      onCone={pinNoop}
      // A press inside a pinned window is a press in the rail's view: it
      // closes no non-pin (rail-pin-lib `viewPress`).
      onPressInside={() => {
        viewPress.inside = true;
      }}
      onHold={pinNoop}
      // It answers only to its × and its Open door (below).
      onDismiss={pinNoop}
      onNoRoom={pinNoop}
      // The Open door is a hand-off: the pin goes once the hop went.
      onOpenChat={(href) => {
        const went = pin.openChat(href);
        void Promise.resolve(went).then((ok) => {
          if (ok !== false) dropAPin(word);
        });
        return went;
      }}
      here={pin.here}
      pageRoot={pin.pageRoot}
      held
      onHeld={pinNoop}
      oneSize
      pinned
      onPin={pinNoop}
      pinCtl={{
        pinned: true,
        // ITS × (rail-slots-lib "A PINNED WINDOW CLOSES BY ITS ×"): this pin
        // goes and its window with it — no other.
        onToggle: () => dropAPin(word),
      }}
    />
  );
}

export function ClaudeRail({
  place,
  newTask,
  activeSessionId,
  onOpenChat,
  onSelectNode,
  onTagSelect,
  onCardPinned,
  panel,
  otherPlaces,
  botsTabs = NO_BOTS_TABS,
  seat,
  navTop,
}: {
  /** Where the rail stands (claude-rail-lib `RailPlace`): whose chats ride
   *  it. On a canvas the selected node's file narrows it (header). The
   *  caller memoises it: the seats derive from it. */
  place: RailPlace;
  /** What the + makes a task on (`NewTaskSeed`). */
  newTask: NewTaskSeed;
  /** The session the panel shows, drawn as the current row. */
  activeSessionId: string | null;
  /** Open one of the canvas's chats: its Tasks-page door (`taskHref`). */
  /** …answering, when it can, whether the hop went: a page door behind the
   *  composer's leave guard resolves false when the reader stayed
   *  (CanvasPage / AppPage `openChatHere`, `navigateUrl`). The favourite
   *  card's Open waits for that answer before closing (FavouritePeek). */
  onOpenChat: (href: string) => void | Promise<boolean>;
  /** The card's node chip: select that node in the workbench (RailPeek);
   *  canvas pages only — without it the chip is a label and the foot's
   *  canvas seat is not drawn. Null — the rail's last seat while a node is
   *  selected (header) — asks
   *  it to deselect, back to the whole canvas. */
  onSelectNode?: (udfName: string | null) => void;
  /** The cards' place tags' press (claude-rail-lib `RailHere.tag`): the
   *  node selected and zoomed to, or the canvas fit — the panel's chat
   *  untouched (CanvasWorkspace `selectFromTag`). */
  onTagSelect?: (udfName: string | null, sessionId?: string | null) => void;
  /** A card opened by a press is up (`true`) or gone (`false`): the page
   *  holds its frame's focus-on-enter meanwhile (header). */
  onCardPinned?: (pinned: boolean) => void;
  /** THE WORKSPACE'S RIGHT PANEL (rail-panel.ts; SPEC §56 WS-21): a click on
   *  a list ring, a door or the + opens it there instead of window A, and
   *  window A shows no card, its rings and doors only their title. While
   *  the panel is closed (`panel.open` false, WS-41) the clicks keep their
   *  cards and their pins: only the open look of what the panel shows
   *  remains. */
  panel: RailPanel;
  /** A WORKSPACE'S OTHER TABS (SPEC §56 WS-27): every other open tab's place.
   *  Their chats join the list's faded group, under the active place's own
   *  (claude-rail-lib `railRows`). The caller hands a stable array while
   *  nothing changed: the seats derive from it. */
  otherPlaces: readonly RailPlace[];
  /** THE WORKSPACE'S BOTS TABS (rail-inbox `botsTabsOf`; D1673, D1719): the
   *  bot each one shows is listed in the inbox. The caller hands a stable
   *  object while nothing changed. */
  botsTabs?: BotsTabs;
  /** THE LEFT BAR'S SEAT ("Tasks on the left"; platform/lib/rail-seat): given,
   *  the rail's column is drawn inside it — a portal, so every prop, store
   *  and handler here is the same rail's — instead of on the row's right
   *  edge. Its cards stand to its RIGHT (platform/lib rail-side). */
  seat?: HTMLElement | null;
  /** A door over the New task door: the left bar's copy of the strip's +
   *  (NewTabMenu `rail`; D1616), handed by the host with the seat. */
  navTop?: ReactNode;
}) {
  const rows = useTasksPulseRows();
  // THE PANEL THIS RAIL'S CLICKS DRIVE (rail-panel.ts `railDrives`): none
  // while the panel is closed (WS-41), and none at all beside a rail on the
  // left (popup first; D1615) — there `panel` is read for what it SHOWS only
  // (the open look), and every click, hover and pin below keeps its card, as
  // a favourite's.
  const drive = railDrives(panel);
  // The driven panel's view, read at a click (handlers built before a re-render).
  const driveRef = useRef(drive);
  driveRef.current = drive;
  const driven = !!drive;
  // What the panel SHOWS (the look) …
  const panelDoor = (kind: "home") => panel.shows.kind === kind;
  // … and what a DRIVEN rail leaves alone: no hover card on that item, and
  // a click on it does nothing.
  const driveDoor = (kind: "home") => driven && panelDoor(kind);
  // THE CANVAS PLACE'S OWN FACTS (header): the selected node, as the
  // workbench names it, and the canvas's name — what the foot's canvas seat
  // and the +'s words read. Null / the place's own name elsewhere.
  const node = useMemo(
    () => (place.kind === "canvas" && place.file ? { udfName: nodeName(place.file), file: place.file } : null),
    [place],
  );
  const name = place.kind === "canvas" ? place.name : placeName(place);
  // Drafts and scheduled rows ride the rail (owner, 2026-10-30): the rail is
  // the List's order in rings, drafts included (claude-rail-lib
  // `sessionless`) — so it is set here, not by the page.
  const seatPlace = useMemo((): RailPlace => ({ ...place, sessionless: true }), [place]);
  const seatOthers = useMemo(
    (): RailPlace[] => otherPlaces.map((p) => ({ ...p, sessionless: true })),
    [otherPlaces],
  );
  const scope = placeName(place);
  // THE CAPTION'S WORDS ARE THE LISTING'S, not the pulse's: the pulse carries
  // status and a title, but the list row's caption is built from the full row
  // (recap, last reply, last message, the draft) — and so is the List's ORDER
  // (sortForList reads the full row).
  //
  // FOLLOWED LIVE, not read once (owner, 2026-10-30: "if I make the draft in
  // the card it doesn't update instantly … the sidebar should get updates
  // instantly as well"): the rail subscribes to the listing feed the Tasks
  // page and the panel's own Recent list follow (`subscribeListing`, the
  // `/api/tasks/changes` long-poll, refcounted to one transport per
  // document), so a draft typed into the card's composer, a rename, a chip
  // — anything the listing carries — reaches the rings the moment the
  // server announces it. The read used to be a one-shot `getTasks` repeated
  // when a row's STATUS moved, which a draft never moves: the dot waited for
  // the next panel open. The pulse poll stands down while the feed is live,
  // as it does for every other follower. A failed read keeps the rows on
  // screen (the feed says `failed`; the last good rows are still the best
  // answer).
  const [listing, setListing] = useState<Task[] | null>(() => readListing());
  // The first read came back failed: nothing is on its way, so the ghost
  // rings below stand down rather than shimmer for ever. Read from the feed at
  // mount too: the replay that says so lands after the first paint, and a rail
  // mounting onto a failed read would flash the ghosts (Bugbot, #2844).
  const [listFailed, setListFailed] = useState(() => listingReadFailed());
  const listLoading = listing === null && !listFailed;
  useEffect(
    () =>
      subscribeListing((ev) => {
        setListFailed(ev.failed);
        if (!ev.failed) setListing(ev.rows);
      }),
    [],
  );
  // A DRAFT RECORD MOVED (the feed's draft channel: a composer's unsent words
  // saved or cleared, a New task card's form) — the rows' `draft` join is a
  // listing fact, so re-read it now rather than on the next row movement.
  // Collapsed to one read per tick by `refreshListing` itself.
  //
  // ONLY WHEN ONE DID MOVE (`draftDeltaMoved`, D1612). The channel rides every
  // change answer and names every key that moved, draft or no draft, so
  // re-reading on each announcement was the whole listing again on every beat
  // of every running chat.
  useEffect(
    () =>
      onDraftChange((changed, gone, certain) => {
        if (draftDeltaMoved(changed, gone, certain)) refreshListing();
      }),
    [],
  );
  const full = useMemo(() => new Map((listing ?? []).map((t) => [t.key, t])), [listing]);

  // THE RAIL'S SEATS, in the List's order (claude-rail-lib). `now` is read
  // once per derivation, as `sortForList` asks; the derivation re-runs when a
  // row moves (the pulse) or the listing re-reads, which is when a rank can
  // change.
  // THE FAVOURITES (header) draw in their own section.
  // HOVER / TEMP / PIN (rail-pin-lib; owner, 2026-11-16): a press makes a
  // card TEMP — one press outside closes it — and only its pin icon or a
  // double-click on its ring PINS it (held).
  // FREE PINS (rail-slots-lib header): the pin is
  // the TASK'S. A chat window is then a list of slots (rail-slots-store) —
  // its non-pin, which this rail's rings drive, and any number of pins
  // (owner, 2026-11-24), each frozen where it stood; a door's card and the +
  // pin where they are — and a ring's click never swaps what a pin shows.
  /** FREE PINS (many pins, 2026-11-24): every section A pin's word, every
   *  pinned favourite's key, every pinned bot's id (last-chat `aPins`,
   *  `favPins`, `botPins`). */
  const aWordsStored = useAPins();
  // A PIN STAYS PINNED WHATEVER THE WORKSPACE'S PANEL DOES (WS-41; Akshil,
  // 2026-11-29: "let's not unpin and pin these back"): beside the open panel
  // a pinned window A card keeps standing, drawn and counted as anywhere.
  const aWords = aWordsStored;
  const favPinKeys = useFavPins();
  const botPinIds = useBotPins();
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  // THE BOT CARD'S STATE (bot-card-store; its story is at `botIntent` below):
  // read up here because the inbox's bots are chosen with it.
  const botCard = useBotCardState();
  const botKey = botCard.key;
  const botPinned = botCard.pinned;
  const botHeld = botCard.held;
  // THE LIST UNDER THE INBOX FLAG (rail-inbox, D1632; D1661): behind its own
  // flag, on the left bar only. The list under the + is the open tabs' tasks
  // (archived aside), as without the flag, AND every unread or blocked task
  // from anywhere, with the bots that call for the reader; a tab's task
  // stays while its tab is open (owner, 2026-12-14: "the task item won't
  // disappear unless we close the tab itself"). A ring's one click opens
  // the task's tab and its chat (the ring's `onClick`).
  const inbox = useTasksInbox() && railOnLeft();
  const favsAll = useMemo(() => favSeats(rows, full), [rows, full]);
  // …and the blocked are the inbox's, so the favourites are the starred alone.
  const favs = useMemo(() => (inbox ? favsAll.filter((s) => s.pulse.starred) : favsAll), [favsAll, inbox]);
  // THE BLOCKED ARE AT THEIR HEAD (claude-rail-lib `favSeats`, rail-peek-lib
  // `favLike`; owner, 2026-11-05): favourites in every way bar the star —
  // window B's hover, the favourite's card, the panel hand-over — drawn with
  // `.is-blocked` and no star. How many, for the rail's standing (`railShown`:
  // the fallback never stands for them alone).
  const blockedCount = useMemo(() => favs.filter((s) => !s.pulse.starred).length, [favs]);
  // THE PINNED BOTS, UNDER THE FAVOURITES (claude-rail-lib `pinnedBots`;
  // owner, 2026-11-05): their faces, each a door to the bot's page.
  // Only where the server offers Bots (`botsAvailable`, the left sidebar's
  // own gate) — no pulse poll on Windows.
  const botsOffered = useBotsAvailable(true);
  const botsMissing = useBotsMissing(true);
  const botRows = useBotsRows(botsOffered);
  // …IN AN ORDER SET ONCE PER PAGE LOAD (claude-rail-lib `holdOrder`; owner,
  // 2026-11-09): a press on a bot no longer reshuffles the foot. Held at the
  // module, not the mount, so a view switch keeps it too;
  // dropped while the foot is off (no Bots offered), so it seeds afresh
  // (`holdBotOrder`).
  // No answer yet and nothing remembered from the last session: the foot's
  // bot seats are still on their way (`botsPulseAnswered`).
  const botsLoading = botsOffered && botRows.length === 0 && !botsPulseAnswered();
  const bots = useMemo(() => {
    const sorted = pinnedBots(botRows, { footOrder: true });
    const held = holdBotOrder(heldBotOrder, sorted, botsOffered);
    heldBotOrder = held.held;
    // STACKED FROM THE BOTTOM (owner, 2026-11-09: "it should be reverse —
    // 1st pin bottom right, 2nd pin 2nd to the bottom"): the Bots page's
    // first is the rail's last seat, nearest the window's corner.
    return [...held.out].reverse();
  }, [botRows, botsOffered]);
  // THE LIST: the place's chats, starred or blocked or not (owner,
  // 2026-11-05: a favourite's ring stands in both sections).
  // THE INBOX'S TASKS (rail-inbox `inboxKeep`): what calls for the reader, a
  // read one whose CARD is still open (task-open-read's card-held keys), and
  // a pinned window's. Not one whose chat sits in the right panel (D1648):
  // the panel stays open for hours, and a read item kept for it never left.
  const heldOpenTasks = useCardHeldTasks();
  const inboxWas = useRef<ReadonlySet<string>>(new Set());
  const inboxTasks = useMemo(
    () =>
      inbox
        ? inboxKeep(
            rows.filter((t) => t.status !== "archived" && !!t.session_id),
            (t) => t.key,
            unreadAnywhere,
            { was: inboxWas.current, open: new Set(heldOpenTasks), pinned: new Set(aPinTasks(aWords)) },
          )
        : null,
    [inbox, rows, heldOpenTasks, aWords],
  );
  useEffect(() => {
    inboxWas.current = new Set((inboxTasks ?? []).map((t) => t.key));
  }, [inboxTasks]);
  // …AND ITS BOTS, among the tasks (owner, 2026-12-13: "same for bots …
  // tasks and bots together"). A bot pinned to the foot is listed here too
  // while it calls for the reader (D1673: "if it goes it doesn't show up on
  // left side"); its foot seat stays where it is.
  // A BOTS TAB ADDS ITS OWN BOT ALONE (D1719; owner, 2026-12-19: "it should
  // only show the selected bot or the ones that have not been read"): the
  // bot a Bots tab shows is listed whatever it says (rail-inbox
  // `inboxBotKeep`); every other bot is listed only while it calls for the
  // reader, Bots tab open or not. EXPERTS TOO (D1690; rail-inbox
  // `inboxListBots`).
  const inboxBotWas = useRef<ReadonlySet<string>>(new Set());
  const inboxBots = useMemo(
    () =>
      inbox && botsOffered
        ? inboxKeep(
            inboxListBots(botRows),
            (b) => b.id,
            inboxWantsBot,
            {
              was: inboxBotWas.current,
              ...inboxBotKeep(botsTabs, botKey !== null && (botPinned || botHeld) ? botKey : null, botPinIds),
            },
          )
        : [],
    [inbox, botsOffered, botRows, botKey, botPinned, botHeld, botPinIds, botsTabs],
  );
  useEffect(() => {
    inboxBotWas.current = new Set(inboxBots.map((b) => b.id));
  }, [inboxBots]);
  const allSeats = useMemo(
    () =>
      inboxTasks
        ? tabsAndUnread(
            railRows(rows, full, seatPlace, Date.now(), seatOthers),
            inboxTasks.map((pulse): RailRow => ({ pulse, row: full.get(pulse.key) ?? null })),
          )
        : railRows(rows, full, seatPlace, Date.now(), seatOthers),
    [inboxTasks, rows, full, seatPlace, seatOthers],
  );
  // THE CARD'S STATE IS THE SHELL'S (plus-card-store): a pinned card
  // outlives this rail's page, as the Tasks card does.
  const [card, setCard] = usePlusCard<Card>();
  const cardRef = useRef(card);
  cardRef.current = card;
  // THE LIST SCROLLS (owner, 2026-11-05: "remove the clip-not-scroll
  // restriction"): every ring is drawn and the list scrolls in its share of
  // the column, its scrollbar hidden like the favourites' (claude-rail.css
  // `.is-scroll`); the favourites keep their floor.
  const listRef = useRef<HTMLDivElement | null>(null);
  // THE RINGS PAINT ONCE, AS FACES (owner, 2026-12-03: "when I turn the flag
  // on/off it flickers"): a face is a symbol of the task icon sprite, and on a
  // reload the rings stood as bare unread dots until that file arrived, then
  // turned into faces. So the list and the favourites are DRAWN only once the
  // boot's sprite is in this document (shell/task-sprite.ts; bounded, so a
  // slow read costs the old two steps, never the rings). Drawing only: every
  // seat, mark and pin rule below reads the rows as ever — a hold that
  // emptied the seats would read to them as every chat gone. Once settled it
  // stays settled for the document. The bots' faces are not held: they are
  // drawn here, not from the sprite.
  const facesReady = useTaskSpriteSettled();
  const anyRing = allSeats.length + inboxBots.length > 0 && facesReady;
  // ONE LIST, SORTED BY STATUS AND RECENCY (claude-rail-lib `flatRail`;
  // owner, 2026-12-07): no active-tab section, nothing faded.
  // The inbox's own order is the left +'s (rail-inbox `inboxSeatOrder`).
  // (Through `flatRail` first, for its fade on an inactive tab's rows.)
  const baseSeats = useMemo(() => (inbox ? inboxSeatOrder(flatRail(allSeats)) : flatRail(allSeats)), [allSeats, inbox]);
  // THE LIST'S EDGES (owner, 2026-11-05: "subtle indicators showing this is
  // not the top and this is not the bottom"): whether there is more above
  // and below the scrolled box — read on every scroll and whenever the
  // rings or the box change; the fades draw off it (claude-rail.css).
  const [listEdges, setListEdges] = useState({ up: false, down: false });
  const measureEdges = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const up = el.scrollTop > 1;
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setListEdges((e) => (e.up === up && e.down === down ? e : { up, down }));
  }, []);
  // On `anyRing` too: the list's box mounts with it (held for the faces).
  useLayoutEffect(() => {
    measureEdges();
    const el = listRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureEdges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureEdges, baseSeats, anyRing]);

  // THE DOTS A PRESS CLEARED (header; claude-rail-lib `ReadMark`): held
  // while the pulse still reports what the press saw, spent the moment it
  // says anything else. Pruned against the rows the rail draws from, so a
  // stale mark never outlives its row.
  const [marks, setMarks] = useState<ReadonlyMap<string, ReadMark>>(() => new Map());
  const marksRef = useRef(marks);
  marksRef.current = marks;
  useEffect(() => {
    setMarks((m) => keepMarks(m, rows));
  }, [rows]);
  // A HAND-MADE UNREAD MARK (task-open-read `keepTaskUnread`, D1640) ends the
  // ring's own read mark, whoever made it (this rail's menu, a window's ⋮):
  // the dot comes back with the pulse that says so.
  useEffect(
    () =>
      onTaskKeptUnread((key) =>
        setMarks((m) => {
          if (!m.has(key)) return m;
          const next = new Map(m);
          next.delete(key);
          return next;
        }),
      ),
    [],
  );
  const dropMark = useCallback((key: string, mark: ReadMark) => {
    setMarks((m) => {
      if (m.get(key) !== mark) return m;
      const next = new Map(m);
      next.delete(key);
      return next;
    });
  }, []);
  const clearUnread = useCallback(
    (t: TaskPulseTask) => {
      // Hollow already (a press while the pulse has yet to agree): nothing
      // to clear, and no second write.
      if (dotCleared(marksRef.current.get(t.key), t)) return;
      const mark = readMark(t);
      if (!mark) return;
      setMarks((m) => new Map(m).set(t.key, mark));
      // Not awaited: the press is opening the chat and must not wait on the
      // write. A refusal — or a write still out past READ_WAIT_MS — puts
      // the dot back; unless a later press replaced the mark, whose own
      // write is the one that counts. A confirmed write leaves the mark to
      // the rows (`keepMarks`): it ends on the row's own word (the zero),
      // never on a clock — the listing feed can run up to its 20s floor
      // behind the write, and a dot that came back meanwhile would be a
      // lie. A mark cannot outlive its truth: a message is unread only
      // once it has HAPPENED, so a real new dot always moves `happened_at`.
      const deadline = new Promise<never>((_, reject) => {
        window.setTimeout(() => reject(new Error("read timed out")), READ_WAIT_MS);
      });
      void Promise.race([markWholeTaskRead(t.key), deadline]).catch(() => dropMark(t.key, mark));
    },
    [dropMark],
  );

  // THE HOVER CARD (header; RailPeek.tsx). `peekKey` is what the card shows,
  // `kept` the chats that stay mounted behind it (newest first), both written
  // by the intent machine and nothing else. The ring elements are kept by key
  // for the card's placement and for handing focus back on Escape.
  const [peekKey, setPeekKey] = useState<string | null>(null);
  const refocusOn = useRef<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const [kept, setKept] = useState<readonly string[]>([]);
  const intentRef = useRef<PeekIntent | null>(null);
  if (!intentRef.current) {
    intentRef.current = new PeekIntent({
      show: (key) => {
        // A swap while the reader is IN the card (typing in a pinned card's
        // composer, then pressing another ring): the
        // chat they were in is about to hide, focus and all — take the
        // keyboard to the new chat's composer (the effect below). Let go of
        // the old one NOW: a hidden chat is not inert, and keys typed before
        // the new composer takes over would land — Enter would send — in the
        // chat that just left view (Bugbot on #2040).
        const card = document.getElementById(PEEK_ID);
        const a = document.activeElement;
        refocusOn.current = key && a && card?.contains(a) ? key : null;
        if (refocusOn.current && a instanceof HTMLElement) a.blur();
        setPeekKey(key);
      },
      // The intent calls `pin(false)` only as the card goes (dismiss, prune).
      pin: (on) => {
        // WITH THE PIN (rail-pin-lib) a press is TEMP: only the pin holds.
        setPinned(on);
      },
      // A count item's list mounts no chat: it takes no warm slot.
      warm: (key) => {
        if (!isMoreKey(key)) setKept((s) => keepAlive(s, key));
      },
    }, undefined, railPace);
  }
  const intent = intentRef.current;
  useEffect(() => () => intent.dispose(), [intent]);
  // THE RAIL'S COLD AND HOT ZONES (rail-zone-lib): every door's hover waits
  // on the zone this rail's pointer crossings feed, while any rail stands.
  useEffect(() => installRailZone(), []);
  // A HELD CHAT KEEPS ITS RING — OUTSIDE THE LIST (owner, 2026-11-02: "don't
  // make it the top item; we have a separator and then a canvas button at
  // the bottom — put it above the canvas button, after the separator, so we
  // know it doesn't belong to the list"). The rail narrows to the node; the
  // held chat, if it is not the node's, draws in the foot under the
  // hairline, above the canvas glyph, so the card keeps its anchor and the
  // reader sees what they pinned without mistaking it for one of the node's
  // chats. Letting go (the ×, Open) drops it with the next derivation;
  // archiving lets go first (RailPeek `onFiled`).
  // …AND A HELD CHAT CLIPPED OUT of the list (above) draws in the foot the
  // same way: still anchored, still seen.
  //
  // BUT NEVER ACROSS PLACES: the explorer keeps this rail mounted from one
  // folder or file to the next, and a card pinned on the last place is not
  // this place's to hold — by key alone it would ride into the foot here
  // (Bugbot on #2069). A place change lets the card go. A NODE SELECTION IS
  // NOT A PLACE CHANGE: the canvas `place` is remade with the node's file,
  // but it is the same canvas — compared by `placeRoot`, which leaves the
  // node out. (From 2026-11-03 to 2026-11-06 a held card whose chat was not
  // the node's stayed, its ring riding into the foot above the canvas glyph
  // — `heldExtra`. Gone: see below.)
  //
  // EXCEPT A FAVOURITE'S OPEN CARD (header): it was not opened on this place,
  // it is the reader's, and it travels (owner, 2026-11-03).
  //
  // AND A TAB THE CARD'S OWN PLACE TAG OPENED (claude-rail-lib
  // `heldThroughTab`): the chat is that place's, so its ring stands on the new
  // rail (a seat that is not there is pruned as ever).
  const root = placeRoot(place);
  const rootRef = useRef(root);
  useEffect(() => {
    if (rootRef.current === root) return;
    rootRef.current = root;
    // A temp + card and the list's card (the non-pin) go with the hop; a
    // pinned window is its slot's (`ListSlotCard`), not this card.
    const c = cardRef.current;
    if (c?.pop && !c.held && !heldThroughTab(c.door ?? null, "hop")) shutPopRef.current();
    if (!heldThroughTab(intent.current, "hop")) intent.dismiss();
  }, [root, intent]);
  const baseSeatsRef = useRef(baseSeats);
  baseSeatsRef.current = baseSeats;
  // Every seat this rail's card may show — the list's, plus the favourites
  // (a hover on their rings, header) — for the card's anchors, the kept
  // mounts and the prune; the LIST itself is `baseSeats`, the favourites
  // draw in their own section (below). A favourite's OPEN card is the
  // shell's (FavouritePeek), never this one.
  const seats = useMemo(() => (favs.length > 0 ? [...baseSeats, ...favs] : baseSeats), [baseSeats, favs]);
  const favKeys = useMemo(() => new Set(favs.map((s) => s.pulse.key)), [favs]);
  // Read at the moment, not at the render that made the callback: the chip's
  // hand-over runs after the hop (`onChipLeave`).
  const favKeysRef = useRef(favKeys);
  favKeysRef.current = favKeys;
  const seatsRef = useRef(seats);
  seatsRef.current = seats;
  // THE LAST RING PRESSED (owner, 2026-11-02): "the active css to the last
  // selected task… keep by task id so it is easier to spot; it doesn't
  // change when we filter tasks based on the selected node, only when we
  // click a task item". A press on a ring, either door; nothing else moves
  // it, and it survives the rail narrowing to a node and widening again.
  // Shared with the panel's Recent chats list (platform/lib/last-chat), so
  // the mark holds across the panel opening and shutting. THE FAVOURITES'
  // SECTION KEEPS ITS OWN (header, `setLastFav`).
  const lastPressed = useLastChat();
  const railRef = useRef<HTMLElement | null>(null);
  // …and the rail as state, for the panel's tab (RailPanelTab): a ref's
  // `.current` read in render is still null on the commit that mounts the
  // rail, and setting it renders nothing again (Bugbot on #2764).
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  const railNode = useCallback((el: HTMLElement | null) => {
    railRef.current = el;
    setRailEl(el);
  }, []);
  const peekRef = useRef<RailPeekHandle | null>(null);
  const ringEls = useRef(new Map<string, HTMLElement>());
  // WINDOW A STANDS AT THE LIST'S TOP (owner, 2026-11-06: "window A should
  // be aligned with the top of the list's first item, no matter whether the
  // selected item is below, above or out of the list"): every list ring's
  // card anchors on the FIRST ring of the list — RailPeek clamps that to the
  // list's scrolled box, so the card's top is the box's top — while the safe
  // cone still starts at the ring the pointer is on (`coneOf`).
  // …AND A TASK BEHIND THE COUNT ITEM HAS NO RING. Beside a rail on the left
  // a row of the count item's list opens that task's CARD (`pickMore`; popup
  // first, D1615, D1617), so the card needs a door of its own: the count item it
  // was reached by — its anchor (a ring of the list, so window A's place
  // below) and where Escape hands the keyboard back (`dismissToRing`).
  const moreSeatsRef = useRef<ReadonlyMap<string, { seats: readonly RailRow[] }>>(new Map());
  const doorOf = useCallback((key: string): HTMLElement | null => {
    const ring = ringEls.current.get(key) ?? null;
    if (ring || !railOnLeft()) return ring;
    for (const [more, x] of moreSeatsRef.current) {
      if (x.seats.some((s) => s.pulse.key === key)) return ringEls.current.get(more) ?? null;
    }
    return null;
  }, []);
  const anchorOf = useCallback((key: string) => {
    const ring = doorOf(key);
    if (!ring) return null;
    // A ring OF THE LIST.
    const list = listRef.current;
    if (!list?.contains(ring)) return ring;
    return list.querySelector<HTMLElement>("a[data-task-key]") ?? ring;
  }, [doorOf]);
  const coneOf = useCallback((key: string) => ringEls.current.get(key) ?? null, []);
  // The chat's chunk, ahead of the first hover (ChatMount `preloadChat`).
  const anySeat = seats.length > 0;
  useEffect(() => {
    if (anySeat) preloadChat();
  }, [anySeat]);
  // The seats changing is the intent's to hear (`prune`): a ring that
  // unmounts under the pointer never fires a leave, and a chat that left the
  // rail (archived, the node changed) takes its card with it; the kept set
  // drops the same keys so a stale chat never holds one of the three warm
  // slots.
  const peekSeat = seats.find((s) => s.pulse.key === peekKey) ?? null;
  // THE OPEN FAVOURITE (header): this window's (platform/lib/last-chat
  // `useFavOpen`) — instant, never another window's. That card is the
  // shell's (FavouritePeek), not this rail's: here the key only decides which
  // ring answers as the open favourite's (`is-open`, the caption,
  // `aria-controls`, no hover card), and that this rail's own card lets go of
  // the chat the favourite's card is taking (`letGo`, below). A key in the
  // section counts — and, for FAV_SETTLE_MS after this window opened it, a
  // key whose ring the pulse has not moved out of the LIST yet (a star
  // pressed in this rail's card: rail-peek-lib `railOpenFav`), so that list
  // ring never opens this rail's card on the chat the favourite's card holds.
  // An unstarred or archived key has no ring (FavouritePeek clears it).
  const favOpenKey = useFavOpen();
  const favOpenAt = favOpenKey && !favKeys.has(favOpenKey) ? favOpenedAtMs(favOpenKey) : null;
  // The settle running out re-asks (the ring goes back to an ordinary one).
  const [, setFavSettled] = useState(0);
  useEffect(() => {
    if (favOpenAt === null) return;
    const ms = favOpenAt + FAV_SETTLE_MS - Date.now();
    if (ms <= 0) return;
    const id = window.setTimeout(() => setFavSettled((n) => n + 1), ms + 20);
    return () => window.clearTimeout(id);
  }, [favOpenAt]);
  const openFavKey = railOpenFav(favOpenKey, favKeys, favOpenAt, Date.now());
  // THE FAVOURITE'S CARD IS THE SHELL'S (FavouritePeek, mounted once above
  // every page): this rail only registers itself (fav-peek-store) so that
  // card can stand at its foot, and keeps its own card clear of that one
  // (`avoid`). A press on a favourite —
  // its ring in the favourites section, its only one — OPENS THAT CARD (this
  // window's open favourite, `useFavOpen`), never this rail's: "two different
  // previews".
  const { favBox } = useFavPeekState();
  // WINDOW B'S HOVER (fav-peek-store): the favourite whose hover card is up.
  const favHoverKey = useFavHoverKey();
  // THE PAGE'S CANVAS, for both cards' where-chips (claude-rail-lib
  // `chipDoor`): on the canvas page a chip naming this canvas selects in
  // place. A getter over a ref: the favourite's card reads it at its press
  // (fav-peek-store `railHere`), and the selected node moves often.
  const hereRef = useRef<RailHere | null>(null);
  hereRef.current =
    place.kind === "canvas" && onSelectNode
      ? {
          env: place.env,
          name: place.name,
          file: place.file ?? null,
          select: onSelectNode,
          ...(onTagSelect ? { tag: onTagSelect } : {}),
        }
      : null;
  const hereOf = useCallback(() => hereRef.current, []);
  // In the layout phase: a hop remounts the rail in one
  // commit, and the favourite's card must never see it missing.
  useLayoutEffect(() => {
    const el = railRef.current;
    // …and its chat door, for the favourite card's Open (fav-peek-store
    // `railDoor`): the chat's panel door, not a bare navigation — and not
    // this rail's `openChat`, whose last-picked mark is the list's (a
    // favourite's door moves the favourites' mark, FavouritePeek). A
    // favourite always has a conversation (only a started chat can be
    // starred; a blocked one is running), so no draft card is in question.
    return el ? registerRail(el, hereOf, (href) => onOpenChatRef.current(href)) : undefined;
  }, [hereOf]);
  const seated = !!seat;
  useLayoutEffect(() => railUp(seated ? 0 : RAIL_W), [seated]);
  // …and WHERE THE PAGE STANDS, for the favourite card's where-chip (fav-
  // peek-store `setRailPage`): said again on every hop this rail makes in
  // place and every node selected. After the register above, in the same
  // commit, so the card hears one change.
  const pageNode = place.kind === "canvas" ? (place.file ?? null) : null;
  // The place in words, for a floating bot chat's screen note (screen-context).
  const placeDir = place.kind === "file" ? null : place.dir;
  const placePath = place.kind === "file" ? place.file : null;
  const placeWord = place.kind === "folder" ? place.word : undefined;
  const canvasName = place.kind === "canvas" ? place.name : null;
  const canvasEnv = place.kind === "canvas" ? place.env : null;
  const screenPlace = useMemo<ScreenPlace>(() => {
    if (canvasName !== null) return { kind: "canvas", name: canvasName, env: String(canvasEnv), dir: placeDir, node: pageNode };
    if (placePath !== null) return { kind: "file", file: placePath };
    return { kind: "folder", dir: placeDir ?? "", ...(placeWord ? { word: placeWord } : {}) };
  }, [canvasName, canvasEnv, placeDir, placePath, placeWord, pageNode]);
  useLayoutEffect(() => {
    const el = railRef.current;
    if (el) setRailPage(el, { root, node: pageNode, place: screenPlace });
  }, [root, pageNode, screenPlace]);
  // ONE CHAT, ONE MOUNT: this rail's card lets go of the chat the
  // favourite's card is taking — on a favourite ring's press
  // (`openFavourite`), when this card's own star is pressed on (`onStarred`,
  // at once), and again when this window's open key moves (the node chat's
  // frame, say): two live mounts of one session would be two composers on
  // one draft. A card that held the keyboard hands it to
  // the chat's ring, never to the body.
  const letGo = useCallback(
    (key: string) => {
      // The unsent words first: the favourite's card mounts its own composer
      // on the pulse, and the rail's mount flushes on unmount — a commit
      // later, over what the new composer already read (RailPeek's own
      // leave-flush, for this hand-over).
      const seat = seatsRef.current.find((s) => s.pulse.key === key);
      const sid = seat?.pulse.session_id;
      if (sid) peekDraftSyncer(chatDraftKey(sid, seat.row?.target || seat.pulse.target || seat.pulse.project))?.flushNow();
      // A hover (or the press's own focus) still waiting to open this card
      // on the chat: dropped, or it opens a beat after the favourite's.
      intent.forget(key);
      if (intent.current === key) {
        const had = !!document.getElementById(PEEK_ID)?.contains(document.activeElement);
        // Muted for the ring's focus when the keyboard goes back to it.
        intent.dismiss(had);
        // The chat is a favourite now (starred, or its card opened): its
        // ring is in the favourites section, not the list (Bugbot on #2100).
        if (had) focusRail(railRef.current, key, "foot");
      }
      setKept((k) => (k.includes(key) ? k.filter((x) => x !== key) : k));
    },
    [intent],
  );
  // The open key moving: in the layout phase, so the draft flush (`letGo`)
  // lands before the favourite's composer paints.
  // A STAR PRESSED IN WINDOW A MOVES NOTHING (owner, 2026-11-05: "the item
  // also stays in the normal tasks section and the modal also stays; only
  // one more item is added in the fav section"): the card stays, the list
  // ring stays, and the favourites gain a ring — nothing hands over.
  const onStarred = useMemo(() => railOnStarred(() => false, letGo, setFavOpen), [letGo]);
  // A FAVOURITE'S RING PRESSED (header): this window's favourite card opens
  // on it at once — a local write, nothing to wait for — and this rail's card
  // lets go of the chat first. A key that is not a live favourite (unstarred
  // a moment ago elsewhere, archived) opens no card: the ring's door instead.
  // A keyboard press asked for the favourite card's × (fav-peek-store
  // `pendingFocus`).
  const openFavourite = useCallback(
    (t: TaskPulseTask, href: string) => {
      // A favourite as the rail counts one — starred or blocked (rail-peek-
      // lib `favLike`); anything else goes through the chat's door.
      if (!favLike(t) || t.status === "archived" || !t.session_id) {
        requestFavFocus(null);
        openChatRef.current(href);
        return;
      }
      // Window A keeps whatever it shows (owner, 2026-11-05: the sections
      // do not influence each other).
      setFavOpen(t.key);
    },
    [],
  );
  // A FAVOURITE'S CHAT LEFT BY THIS CARD'S WHERE-CHIP (owner, 2026-11-05: a
  // press "navigates to that canvas page but does not open the favourite
  // card; a second press opens it"): the hover card on a favourite's ring is
  // this rail's, and goes with the page — so as the chip's hop goes (once
  // the router's leave guard let it: RailPeek, rail-peek-lib `onHop`), the
  // chat is handed to the favourite's card in this window (the open key is
  // sessionStorage: it survives the hop, and the card stands on the next
  // page). The same hand-over as the ring's press (`openFavourite`),
  // a keyboard press asking for the card's focus the same way.
  const onChipLeave = useMemo(() => {
    const seatOf = (key: string) => seatsRef.current.find((s) => s.pulse.key === key);
    return railOnChipLeave(
      // The refs, not this render's sets: the hand-over runs once the hop
      // lands, and a chat starred in between is a favourite by then.
      // Never a favourite as far as window A is concerned (owner,
      // 2026-11-05): the sections do not hand over to each other.
      (_key) => false,
      letGo,
      (key, keyboard) => {
        if (keyboard) requestFavFocus(key);
        const seat = seatOf(key);
        if (seat) setLastFav(lastChatId(seat.pulse));
        setFavOpen(key);
      },
    );
  }, [letGo]);
  // JSON, not a joined string: a key is free to contain any delimiter.
  const seatKeys = JSON.stringify(seats.map((s) => s.pulse.key));
  useEffect(() => {
    const live = new Set(JSON.parse(seatKeys) as string[]);
    // A count item's key is its own to let go (`moreSeats`, below).
    if (intent.current && isMoreKey(intent.current)) live.add(intent.current);
    intent.prune(live);
    setKept((k) => (k.every((key) => live.has(key)) ? k : k.filter((key) => live.has(key))));
  }, [seatKeys, intent]);
  // …the panel's own chat included (owner, 2026-11-08: "why is the same task
  // blank in window A when the sidebar shows it, while window B works? it
  // should work in window A as well"): the chat stands in the panel and in
  // the card at once, the favourite's card's rule of 2026-11-05.
  const keptSeats = useMemo(
    () => kept.map((k) => seats.find((s) => s.pulse.key === k)).filter((s): s is NonNullable<typeof s> => !!s),
    [kept, seats],
  );
  // FREE PINS — THE LIST CARD'S SLOTS (rail-slots-store): the free one — the
  // non-pin, which this rail's rings drive — and one per pinned list task
  // (`aPins`' `task:` words; as many as the reader pinned, owner 2026-11-24),
  // each card deriving its own seat, box and keyboard (`ListSlotCard`). A
  // pinned task's seat comes off this rail's rings, else off the pulse (for
  // the moment a rail takes to settle: a view that does not list the chat
  // lets the pin go, "A PIN GOES WITH ITS RING" below). The free slot never
  // mounts a pinned chat too (one chat, one composer) — a list task's, nor a
  // favourite's pinned in section B.
  const aSlots = useSlots("a");
  const pinKeysA = useMemo(() => aPinTasks(aWords), [aWords]);
  useLayoutEffect(() => {
    syncSlots("a", pinKeysA);
  }, [pinKeysA]);
  const pinSeatOf = (key: string): RailRow | null => {
    const seat = seats.find((x) => x.pulse.key === key);
    if (seat) return seat;
    const pulse = rows.find((t) => t.key === key);
    return pulse && pulse.status !== "archived" ? { pulse, row: null } : null;
  };
  // Its task gone (archived, erased): the pin goes with it — once the pulse
  // has ANSWERED, judged off the feed itself (shell/tasksPulse), so an empty
  // list is "none left" and not "not asked yet" (CodeRabbit on #2349: the
  // LAST task erased left the mark standing with no window, and the rail
  // quiet for good). Each pin on its own.
  useEffect(() => {
    if (pinKeysA.length === 0 || !tasksPulseLoaded()) return;
    const live = readTasksRows();
    for (const key of pinKeysA) {
      const t = live.find((x) => x.key === key);
      if (!t || t.status === "archived") dropAPin(aPinWord({ kind: "task", key }));
    }
  }, [pinKeysA, rows]);
  const pinnedKeysAll = useMemo(() => new Set([...pinKeysA, ...favPinKeys]), [pinKeysA, favPinKeys]);
  const freeSeat = peekSeat && pinnedKeysAll.has(peekSeat.pulse.key) ? null : peekSeat;
  const freeKept = useMemo(
    () => (pinnedKeysAll.size > 0 ? keptSeats.filter((x) => !pinnedKeysAll.has(x.pulse.key)) : keptSeats),
    [pinnedKeysAll, keptSeats],
  );
  // While the card is up: a press anywhere but the rail and the card closes
  // it. A click INTO the workbench frame is not a press this document sees,
  // and it needs no rule of its own: the pointer is on the canvas, off the
  // ring and the card, so the grace close runs — and a card that was holding
  // the keyboard loses it to the frame (`onBlurCapture` → hold(false)), which
  // starts the same grace. There used to be a window-`blur` dismiss here; the
  // canvas wrapper focuses its frame on pointer ENTER (`focusCanvasOnEnter`),
  // and the 8px gap between rail and card is over that wrapper, so crossing
  // to the card blurred the window and killed the card mid-crossing (Bugbot).
  // A pinned card is the one exception (header): it holds the frame's
  // focus-on-enter off, so a blur onto the frame IS a press on the canvas,
  // and closes it (the pinned-card effect below).
  //
  // "INSIDE THE CARD" IS REACT'S ANSWER, NOT THE DOM'S: the chat's menus and
  // pickers are portals — React descendants of the card, DOM children of
  // body — so `contains` would call a press on a menu item an outside press
  // and close the card under it. The card's own capture handler
  // (RailPeek `onPressInside`) runs for those too; this native listener runs
  // first, so it defers its ruling by a tick and reads the flag then.
  const insidePress = useRef(false);
  const onPressInside = useCallback(() => {
    insidePress.current = true;
    viewPress.inside = true;
    intent.pressStart();
  }, [intent]);
  //
  // A PINNED card exempts only the rings' list — a ring's own press pins or
  // swaps the card (`onClick`); the gaps between rings and the list's
  // scrollbar are near misses — and the bridge over the gap to the card
  // (RailPeek), which reads as the card's edge. The rail's other seats (the
  // +, the panel button, the seam) dismiss it like any outside press:
  // nothing else ever closes a pinned card. An unpinned (hover) card exempts
  // the whole rail; the pointer leaving the ring does the closing there.
  useEffect(() => {
    if (!peekKey) return;
    let tick = 0;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      const el = t instanceof Element ? t : null;
      if (el?.closest(BRIDGE_SELECTOR)) return;
      if (pinned) {
        // WITH THE PIN THE RAIL AND ITS WINDOWS ARE THE VIEW, NOT OUTSIDE
        // (rail-pin-lib `inRailView`; owner, 2026-11-17: "rail and window
        // a/b clicks don't count for closing the windows that are in temp
        // pin"): a press on the rail's blank, a ring of either window, or
        // the other window's card closes nothing.
        if (inRailView(el)) return;
      } else if (railRef.current?.contains(t)) return;
      insidePress.current = false;
      viewPress.inside = false;
      window.clearTimeout(tick);
      tick = window.setTimeout(() => {
        // …nor does a press in a menu the other window opened (`viewPress`).
        if (!insidePress.current && !viewPress.inside) intent.dismiss();
      }, 0);
    };
    const onUp = () => intent.pressEnd();
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      window.clearTimeout(tick);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, [peekKey, intent, pinned]);
  // NO ROOM FOR A CARD (RailPeek `onNoRoom`: a window too short or narrow):
  // the rings keep their one-line caption until a resize gives the card room
  // again — a hover that shows nothing at all is the one outcome to avoid.
  // A PRESS that found no room is answered the way the
  // press answers with no room from then on: it follows the chat's door
  // (`openChat`; `pressedHref`, set on the press, read during the commit it causes —
  // RailPeek places in a layout effect — and dropped on the next frame, so
  // a later resize that squeezes the card out only closes it).
  const [noRoom, setNoRoom] = useState(false);
  const pressedHref = useRef<string | null>(null);
  const onNoRoom = useCallback(() => {
    intent.dismiss();
    setNoRoom(true);
    const href = pressedHref.current;
    pressedHref.current = null;
    if (href) openChatRef.current(href);
  }, [intent]);
  useEffect(() => {
    if (!noRoom) return;
    const re = () => setNoRoom(false);
    window.addEventListener("resize", re);
    return () => window.removeEventListener("resize", re);
  }, [noRoom]);
  // …and when the favourite's card moves or goes (its `avoid` box is part
  // of the room): a window that was short with it up is not without it.
  useEffect(() => {
    setNoRoom(false);
  }, [favBox]);
  const dismissToRing = useCallback(() => {
    const key = intent.current;
    intent.dismiss(true);
    if (key) doorOf(key)?.focus({ preventScroll: true });
  }, [intent, doorOf]);
  // Focus into the card once it is drawn: the class lands a frame after the
  // show, and a focus on a `visibility: hidden` box does nothing, so try for
  // a few frames rather than guess the one.
  const focusCardSoon = useCallback(() => cardFocusSoon(PEEK_ID, () => !!peekRef.current?.focusChat()), []);
  // A PRESS ON A RING PUTS THE KEYBOARD IN THE COMPOSER (owner, 2026-10-31:
  // "instead of opening the sidebar we focus the composer on click, for the
  // user ready to type"). The card is drawn a frame after the show and the
  // chat's chunk may still be loading, so retry until the composer exists —
  // never falling back to the card's first button (that is the ×) — and give
  // up after FOCUS_WAIT_MS. One wait at a time (a later press supersedes it);
  // it also ends the moment the card closes, or the reader does anything
  // themselves: ANY later press or key (capture, document-wide) is theirs —
  // the chat's ⋮ menu and pickers are portals, so "focus is inside the card"
  // cannot tell them apart from the wait's own focus (Bugbot on #2037).
  // Registered after the press that started the wait: that press, and the
  // Enter keydown that precedes an Enter-click, are already past.
  const composerWait = useRef<(() => void) | null>(null);
  const focusComposerSoon = useCallback(
    // `keys: false` — a swap carrying the keyboard over (below): the reader
    // may be mid-word, and their keys are the reason to finish the move.
    (key: string, keys = true) => {
      composerWait.current?.();
      // Focus gone to a control outside the card (not the body, not the
      // pressed ring): the reader moved on, never pull it back (CodeRabbit
      // on #2037) — `composerWaitFor`'s own rule.
      const stop: () => void = composerWaitFor({
        still: () => intent.current === key,
        cardId: PEEK_ID,
        focus: () => !!peekRef.current?.focusComposer(),
        ring: () => ringEls.current.get(key) ?? null,
        keys,
        onStop: () => {
          if (composerWait.current === stop) composerWait.current = null;
        },
      });
      composerWait.current = stop;
    },
    [intent],
  );
  useEffect(() => () => composerWait.current?.(), []);
  // …and after a swap that left the keyboard in the chat going out of view
  // (`refocusOn`, set in the intent's sink).
  useEffect(() => {
    const key = refocusOn.current;
    refocusOn.current = null;
    if (!key || key !== peekKey) return;
    if (seats.find((s) => s.pulse.key === key)?.pulse.session_id) focusComposerSoon(key, false);
    else focusCardSoon();
    // The ref is spent on the first run, so a later `seats` change is a no-op.
  }, [peekKey, seats, focusComposerSoon, focusCardSoon]);
  // THE BOT CARD (BotPeek.tsx; owner, 2026-11-05: "a small overlay that
  // just displays the chat exchange of the bot — the same exact behavior as
  // the task floating box"): the pinned bots' rings (the rail's last section,
  // `bots`) open a card of their own, on their own intent machine
  // (`botIntent`, the list card's PeekIntent): a hover previews the bot's
  // chat, a press pins it (held, favourites on — the only way the bots are
  // drawn), the × / Escape / an outside press close it, Open is the door to
  // the bot's page. ON THE BOTS PAGE the ring is that door again
  // (claude-rail-lib `botRingRoute`): the page shows the bot itself, and a
  // card up when the reader lands there closes. The rules below are the
  // list card's, one each (the outside press, Escape with the focus nowhere,
  // the press into the workbench frame), on the bot card's own state.
  // THE CARD IS THE SHELL'S (bot-card-store, BotCardHost; owner, 2026-11-08:
  // a view switch remounts this rail, and a card that lived here flickered
  // out and back): the state and the intent machine are the store's, the
  // rings this rail's own (registered by id for the card to stand level with).
  const setBotHeld = setBotCardHeld;
  const botHeldRef = useRef(false);
  botHeldRef.current = botHeld;
  // FREE PINS: window B is never "pinned" at a click — the pin is the
  // task's, and a click opens the non-pin.
  const botIntent = botCardIntent();
  // This rail's own rings, for the keyboard's way back; the store has them
  // too, by id, for whichever rail drew them last.
  const botEls = useRef(new Map<string, HTMLElement>());
  // A PINNED BOT LISTED TOO (D1673) has two seats, the list's and the foot's.
  // Each seat is kept here under its place, and the one last pointed at,
  // focused or pressed is the bot's ring: its card stands beside it, focus
  // goes back to it, and only it reads as open (Bugbot on #2961).
  const botSeatEls = useRef(new Map<string, HTMLElement>());
  const botSeatUsed = useRef(new Map<string, BotSeatPlace>());
  const pickBotSeat = useCallback((id: string, place?: BotSeatPlace) => {
    if (place) botSeatUsed.current.set(id, place);
    const want = botSeatUsed.current.get(id);
    const el =
      (want && botSeatEls.current.get(want + ":" + id)) ||
      botSeatEls.current.get("foot:" + id) ||
      botSeatEls.current.get("list:" + id);
    if (el) {
      botEls.current.set(id, el);
      setBotRing(id, el);
    } else {
      botEls.current.delete(id);
    }
  }, []);
  // A bot unpinned or hidden under the pointer takes its card with it.
  // EVERY BOT THIS RAIL SEATS: the foot's pinned ones and the inbox's, once
  // each.
  const railBots = useMemo(
    () => [...bots, ...inboxBots.filter((b) => !bots.some((x) => x.id === b.id))],
    [bots, inboxBots],
  );
  const botIds = JSON.stringify(railBots.map((b) => b.id));
  // THE OUTGOING RAIL LETS GO (CodeRabbit on #2201): a page switch unmounts
  // this rail's rings with no leave event, so the shared machine would still
  // think the pointer or the focus rests on one — a preview stuck up, or a
  // pending one opening after the hop. A pinned card is left alone (the
  // leave only ever starts a preview's close).
  useEffect(
    () => () => {
      if (botCardState().pinned) return;
      botIntent.leaveRing("pointer");
      botIntent.leaveRing("focus");
    },
    [botIntent],
  );
  // Only once this rail has the bots to read (a rail mounting before the
  // config answered draws none, and must not prune a card the shell holds).
  const botsKnown = botsOffered;
  useEffect(() => {
    if (!botsKnown) return;
    botIntent.prune(new Set(JSON.parse(botIds) as string[]));
  }, [botsKnown, botIds, botIntent]);
  // ONE WINDOW B (owner, 2026-11-06: "treat fav bots and fav tasks as one
  // window — no resize, no jitter, no overlap"): the bot's card and the
  // favourite's (FavouritePeek) stand in the same place at the same size,
  // and one is up at a time. A pinned bot's card says so to the shell
  // (fav-peek-store `setBotCard`: the favourite's card shows no hover, the
  // favourites' rings hover nothing); a favourite OPENING — a ring's press,
  // a star, a chip hand-over, the panel's collapse — closes the bot's card;
  // and the two HOVERS close each other (a favourite's hover up while a
  // bot's is, or the other way round, would be two cards in one spot).
  const botUp = botKey !== null && botPinned ? botKey : null;
  // The favourite as THIS RAIL counts it open (`openFavKey`, rail-peek-lib
  // `railOpenFav`), not the raw window key: a key with no card standing
  // (unstarred elsewhere, its verdict pending) must not touch the bot's.
  useEffect(() => {
    if (openFavKey && botKey) {
      setBotHeld(false);
      botIntent.dismiss();
    }
  }, [openFavKey, botKey, botIntent]);
  useEffect(() => {
    if (!favHoverKey) return;
    if (botKey && !botPinned) botIntent.dismiss();
  }, [favHoverKey, botKey, botPinned, botIntent]);
  useEffect(() => {
    if (botKey) dismissFavHover();
  }, [botKey]);
  // THE OUTSIDE PRESS (the list card's rule above, on this card): a pinned
  // card exempts the bots' own rings and the bridge; a hover card the whole
  // rail; a held card nothing closes but its × and Open.
  useEffect(() => {
    if (!botKey) return;
    let tick = 0;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      const el = t instanceof Element ? t : null;
      if (el?.closest(BRIDGE_SELECTOR)) return;
      if (botHeldRef.current) return;
      if (botPinned) {
        // With the pin, the rail and its windows are the view (the list
        // card's rule): nothing there closes a temp card.
        if (inRailView(el)) return;
      } else if (railRef.current?.contains(t)) return;
      botPress.inside = false;
      viewPress.inside = false;
      window.clearTimeout(tick);
      tick = window.setTimeout(() => {
        if (!botPress.inside && !viewPress.inside) botIntent.dismiss();
      }, 0);
    };
    const onUp = () => botIntent.pressEnd();
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      window.clearTimeout(tick);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, [botKey, botIntent, botPinned]);
  // NO ROOM (the list card's `onNoRoom`): the ring is a door until a resize,
  // and a press that found no room opens the bot's page.
  const botNoRoom = botCard.noRoom;
  const setBotNoRoom = setBotCardNoRoom;
  // …until the window resizes, OR THE ROW GROWS (CodeRabbit on #2143): the
  // sidebar folding widens the row with no window resize, and the card may
  // fit then. The observer fires once as it starts (the width as it is), so
  // only a width PAST that one clears the flag.
  useEffect(() => {
    if (!botNoRoom) return;
    const re = () => setBotNoRoom(false);
    window.addEventListener("resize", re);
    const row = rowOf(railRef.current);
    let was = row?.getBoundingClientRect().width ?? 0;
    const ro =
      row && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            const w = row.getBoundingClientRect().width;
            if (w > was + 1) re();
            was = Math.max(was, w);
          })
        : null;
    if (row && ro) ro.observe(row);
    return () => {
      window.removeEventListener("resize", re);
      ro?.disconnect();
    };
  }, [botNoRoom]);
  useEffect(() => {
    setBotNoRoom(false);
  }, [favBox]);

  const dismissBotToRing = useCallback(() => {
    const key = botIntent.current;
    botIntent.dismiss(true);
    if (key) (botEls.current.get(key) ?? botRing(key))?.focus({ preventScroll: true });
  }, [botIntent]);
  const botComposerWait = useRef<(() => void) | null>(null);
  const focusBotComposerSoon = useCallback(
    (id: string) => {
      botComposerWait.current?.();
      const stop: () => void = composerWaitFor({
        still: () => botIntent.current === id,
        cardId: BOT_PEEK_ID,
        focus: () => !!botCardHandle()?.focusComposer(),
        ring: () => botEls.current.get(id) ?? botRing(id),
        keys: true,
        onStop: () => {
          if (botComposerWait.current === stop) botComposerWait.current = null;
        },
      });
      botComposerWait.current = stop;
    },
    [botIntent],
  );
  useEffect(() => () => botComposerWait.current?.(), []);
  // A ring's press: the card, shown now and pinned, the keyboard on its way
  // to the composer (the list card's `pressRing`, the card route alone).
  // ONE WINDOW B (header): a bot's card taking it — the open favourite
  // closes, its hover goes, and a restore a door left is forgotten. The
  // press and the keyboard's ArrowLeft alike (reviewer: the open-favourite
  // effect above would dismiss a card that took nothing first).
  const takeWindowB = () => {
    setFavOpen(null);
    dismissFavHover();
  };
  const pressBotRing = (id: string, href: string) => {
    // FREE PINS (rail-slots-lib `slotClick` "raise"): a pinned bot's ring
    // brings ITS pinned window to the front, the keyboard into it.
    if (hasBotPin(id)) {
      hideHint();
      noteFrontWindow("b", botPinId(id));
      focusPin(botPinId(id));
      return;
    }
    // WITH THE PIN (rail-pin-lib `ringClick`): the ring of the bot whose
    // card is open does nothing — a ring opens, it is not a toggle (owner,
    // 2026-11-17); anything else opens the card temp.
    const own = botKey === id;
    const act = ringClick({ mode: cardMode({ up: own, pinned: botPinned, held: botHeld }), own });
    if (act === "keep" || act === "close") {
      hideHint();
      if (act === "close") {
        setBotHeld(false);
        botIntent.dismiss();
      }
      return;
    }
    botPressed.href = href;
    requestAnimationFrame(() => {
      botPressed.href = null;
    });
    takeWindowB();
    botIntent.press(id);
    hideHint();
    focusBotComposerSoon(id);
  };
  // ESCAPE WITH THE FOCUS NOWHERE closes a pinned bot card (the list card's
  // rule).
  useEffect(() => {
    if (!botPinned || !botKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target !== document.body && e.target !== document.documentElement) return;
      // ESCAPE, ONE RULE (owner, 2026-11-16: "a consistent behaviour"): a
      // hover and a temp card close on it, a pinned (held) one ignores it.
      if (botHeldRef.current) return;
      e.preventDefault();
      dismissBotToRing();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [botPinned, botKey, dismissBotToRing]);
  const onBotRingKey = (id: string) => (e: ReactKeyboardEvent<HTMLAnchorElement>) => {
    if (e.key === railIntoKey()) {
      e.preventDefault();
      // FREE PINS: the pinned bot's ring raises its pinned window (the
      // press's rule, `pressBotRing`) — never a second card on the same chat.
      if (hasBotPin(id)) {
        noteFrontWindow("b", botPinId(id));
        focusPin(botPinId(id));
        return;
      }
      takeWindowB();
      botIntent.showNow(id, true);
      cardFocusSoon(BOT_PEEK_ID, () => !!botCardHandle()?.focusChat());
    } else if (e.key === "Escape" && botIntent.current && !botHeldRef.current) {
      e.preventDefault();
      botIntent.dismiss();
    }
  };
  // ESCAPE WITH THE FOCUS NOWHERE closes a pinned card. The ring (below),
  // the card's head and its chat each take their own Escape; a press that
  // opened the card in an engine that does not focus a link on click (WebKit)
  // leaves the focus on the body, where none of those hears it — and no
  // pointer move will ever close a pinned card for them.
  useEffect(() => {
    if (!pinned || !peekKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target !== document.body && e.target !== document.documentElement) return;
      e.preventDefault();
      dismissToRing();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pinned, peekKey, dismissToRing]);
  // A PRESS INTO THE WORKBENCH FRAME closes a pinned card (header): the page
  // hears it only as this window's blur with the frame left holding the
  // focus. A blur with the focus anywhere else — another app, another
  // window — keeps the card. Read a tick later: the engines disagree on
  // whether `activeElement` has moved yet when the blur fires.
  // …AND THE BOT CARD'S (below): one word to the page for either pinned card
  // (`anyPinned`), and the blur onto the frame closes whichever is pinned
  // and not held.
  // …AND THE + POPOVER'S AND THE TASKS CARD'S (owner, 2026-11-08: the gaps
  // between window A's cards closed — a press into the frame closes any
  // pinned card, and the page stops handing the frame the focus on a mere
  // pointer enter while any is up). The popover goes the chassis' way
  // (`shutPop`, declared with its close signal below; a card mid-Create
  // keeps its place).
  const tasksCard = useTasksCard();
  // …AND THE BOTS CARD'S (BotsPeek, bots-peek-store; D1620: back with the
  // Bots door on the left bar), the Tasks card's twin in every rule below.
  const botsCard = useBotsCard();
  const pinnedUp = pinned && peekKey !== null;
  const botPinnedUp = botPinned && botKey !== null;
  const popPinnedUp = !!card?.pop && !!card.pinned;
  const tasksHeldUp = tasksCard.up && tasksCard.pinned;
  const botsHeldUp = botsCard.up && botsCard.pinned;
  // …AND A TEMP FAVOURITE'S CARD: a press into the frame (the canvas or app
  // iframe, heard as the window's blur) is outside it; a pinned one ignores it.
  // (Free pins: the open favourite is never one of the pinned ones.)
  const favTempKey = openFavKey !== null && !favPinKeys.includes(openFavKey) ? openFavKey : null;
  const anyPinned = pinnedUp || botPinnedUp || popPinnedUp || tasksHeldUp || botsHeldUp || favTempKey !== null;
  const pinnedNow = useRef({ task: pinnedUp, bot: botPinnedUp, pop: popPinnedUp, tasks: tasksHeldUp, bots: botsHeldUp, fav: favTempKey });
  pinnedNow.current = { task: pinnedUp, bot: botPinnedUp, pop: popPinnedUp, tasks: tasksHeldUp, bots: botsHeldUp, fav: favTempKey };
  const shutPopRef = useRef<() => boolean>(() => false);
  const pinnedRef = useRef(onCardPinned);
  pinnedRef.current = onCardPinned;
  useEffect(() => {
    if (!anyPinned) return;
    pinnedRef.current?.(true);
    let tick = 0;
    const onBlur = () => {
      window.clearTimeout(tick);
      tick = window.setTimeout(() => {
        const a = document.activeElement;
        if (!(a instanceof HTMLIFrameElement)) return;
        // A frame inside a full modal (a chat's file preview — a zip, a PDF —
        // portals to the body over everything) is that modal's content, not
        // the page's workbench frame: closing the card here unmounted the chat
        // and the preview with it on the first click inside the preview.
        if (inFullModal(a)) return;
        // …nor does the tab the card's place tag just opened taking the
        // keyboard (claude-rail-lib `heldThroughTab`) — and that frame gives
        // the keyboard back, so a real press into it later blurs the window
        // again and closes the card (CodeRabbit on #2714).
        if (pinnedNow.current.task && !document.getElementById(PEEK_ID)?.contains(a)) {
          if (heldThroughTab(intent.current, "blur")) a.blur();
          else intent.dismiss();
        }
        if (pinnedNow.current.bot && !botHeldRef.current && !document.getElementById(BOT_PEEK_ID)?.contains(a)) botIntent.dismiss();
        // Only a TEMP card goes; a pinned one ignores the frame.
        if (pinnedNow.current.tasks && !tasksCardStore.state().held && !document.getElementById(TASKS_PEEK_ID)?.contains(a)) closeTasksCard();
        if (pinnedNow.current.bots && !botsCardStore.state().held && !document.getElementById(BOTS_PEEK_ID)?.contains(a)) closeBotsCard();
        if (pinnedNow.current.pop && !cardRef.current?.held && !document.querySelector(".modal-popover")?.contains(a)) {
          // …a draft's card its ring's ⌘-click held through that tab, too.
          if (heldThroughTab(cardRef.current?.door ?? null, "blur")) a.blur();
          else shutPopRef.current();
        }
        const fav = pinnedNow.current.fav;
        if (fav && favOpen() === fav && !hasFavPin(fav) && !document.getElementById(FAV_PEEK_ID)?.contains(a)) {
          if (heldThroughTab(fav, "blur")) a.blur();
          else clearFavOpen(fav);
        }
      }, 0);
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.clearTimeout(tick);
      window.removeEventListener("blur", onBlur);
      pinnedRef.current?.(false);
    };
  }, [anyPinned, intent, botIntent]);
  const onRingKey = (key: string) => (e: ReactKeyboardEvent<HTMLAnchorElement>) => {
    if (e.key === railIntoKey()) {
      e.preventDefault();
      // FREE PINS: a pinned task's ring raises its pinned window.
      if (raisePinOf(key)) return;
      // A deliberate way in, like a press: pinned (with the pin: temp — or
      // pinned still, in a pinned window: the pin is the window's).
      intent.showNow(key, true);
      focusCardSoon();
    } else if (e.key === "Escape" && intent.current) {
      e.preventDefault();
      intent.dismiss();
    }
  };

  // ArrowLeft on a favourite's ring: the keyboard's way into ITS card (window
  // B), the same open the press makes; Escape lets the hover go.
  const onFavRingKey = (t: TaskPulseTask, href: string) => (e: ReactKeyboardEvent<HTMLAnchorElement>) => {
    if (e.key === railIntoKey()) {
      e.preventDefault();
      // FREE PINS: a pinned task's ring raises its pinned window.
      if (raisePinOf(t.key)) return;
      dismissFavHover();
      requestFavFocus(t.key);
      openFavourite(t, href);
    } else if (e.key === "Escape") {
      dismissFavHover();
      // With the pin, a TEMP favourite's card goes on Escape too (one rule:
      // hover and temp close, pinned stays).
      if (favOpen() === t.key && !hasFavPin(t.key)) clearFavOpen(t.key);
    }
  };

  // THE NEW TASK CARD. Opened on the press, once the schedule has answered
  // what the card needs (`Card`, `cardSeed`); the press is inert while that
  // read is out, so a double-click cannot stack two cards. A schedule read
  // that fails or hangs still opens the card — the modal falls back to "auto" on an empty modes
  // list, and an empty recents list only means fewer suggestions — because a
  // + that does nothing is worse than a card with one fewer dropdown option.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const plusRef = useRef<HTMLButtonElement | null>(null);
  // THE POINTER'S RESTING PLACE AT THE SEAT'S PRESS. The press reshapes the
  // rail (the seat goes, the list grows), and the engine then reports a
  // pointer ENTER on whichever ring slid under the unmoved pointer — which
  // would open that chat's hover card over a press that asked for no chat.
  // A ring entered at this very spot is ignored until the pointer has
  // moved; the first real move clears it (`enterRing` below).
  const stillAt = useRef<{ x: number; y: number } | null>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  // …AND ANY RESHAPE OF THE RINGS under a pointer resting on the rail: a
  // favourite unstarred (its foot ring goes, the one above slides down into
  // its place), a chat starred, a pulse's new row. The ring that slid under
  // the unmoved pointer is not a hover (owner, 2026-11-04: "when I
  // unfavourite, a random task from above opens"). In the layout phase: the
  // engine's enter comes after the paint.
  const ringOrder = JSON.stringify([seats.map((x) => x.pulse.key), favs.map((x) => x.pulse.key), railBots.map((b) => b.id)]);
  const ringsWere = useRef(ringOrder);
  useLayoutEffect(() => {
    if (ringsWere.current === ringOrder) return;
    ringsWere.current = ringOrder;
    if (lastPointer.current) stillAt.current = lastPointer.current;
  }, [ringOrder]);
  // `to`: the section's window — the list's card (A) or the favourites' (B).
  const enterRing = (key: string, e: ReactPointerEvent<HTMLElement>, to: PeekIntent) => {
    if (dragging(e)) return;
    const at = stillAt.current;
    if (at && Math.abs(e.clientX - at.x) < 2 && Math.abs(e.clientY - at.y) < 2) return;
    stillAt.current = null;
    // Window A's ring, with another of window A's cards pinned (the +
    // popover, the Tasks card): no hover (`aHovers` below).
    if (to === intent && !aHovers()) return;
    // The ring whose chat the panel it drives shows opens no hover card.
    if (to === intent && driveRef.current) {
      const t = seats.find((s) => s.pulse.key === key)?.pulse;
      if (t && panelShowsTask(driveRef.current.shows, t)) return;
    }
    to.enterRing(key, "pointer");
  };
  const waiting = newTask.waiting;
  // THE POPOVER'S HOVER PREVIEW AND PIN (owner, 2026-11-07; plus-pop-lib.ts),
  // with the nav doors: the pointer resting on the + — or on a DRAFT's ring,
  // "exactly like the +", on that draft's record — shows the card unpinned,
  // a press on the door (or inside the card) pins it, and a pinned card
  // closes by its × only. The preview's own close is the chassis' way (Modal
  // `popover.closeSignal`), so it fades like any other.
  const [cardCloseSignal, setCardCloseSignal] = useState(0);
  const newTaskRef = useRef(newTask);
  newTaskRef.current = newTask;
  const plusSeedSeq = useRef(0);
  const plusSeed = useRef<{ door: string; card: Omit<Card, "seq"> } | null>(null);
  // The draft rings' doors, by key: the row and its href as the ring last
  // handed them over (hover or press), for the read and its fallbacks.
  const draftDoors = useRef(new Map<string, { row: Task; href: string }>());
  // What the popover stands beside: the + or the draft's ring (Modal
  // `popover.anchor`), set as its card opens.
  const popAnchor = useRef<HTMLElement | null>(null);
  const readDraftRef = useRef<(row: Task) => Promise<DraftRead>>(null!);
  // WITH THE PIN (rail-pin-lib): the door whose card a double-click asked to
  // PIN as it opens (its read may still be out) — `held` lands with the open.
  const pendingHeld = useRef<string | null>(null);
  const plusIntentRef = useRef<PlusPopIntent | null>(null);
  if (!plusIntentRef.current) {
    plusIntentRef.current = new PlusPopIntent({
      seed: (door) => {
        const seq = ++plusSeedSeq.current;
        plusSeed.current = null;
        const live = () => alive.current && seq === plusSeedSeq.current;
        if (door === PLUS_DOOR) {
          // As they were at the hover's start (header of `Card`).
          const target = newTaskRef.current.target;
          const where = newTaskRef.current.where;
          void cardSeed().then((got) => {
            if (!live()) return;
            plusSeed.current = { door, card: { target, where, ...got } };
            plusIntentRef.current?.seeded(door);
          });
          return;
        }
        const at = draftDoors.current.get(door);
        void (at ? readDraftRef.current(at.row) : Promise.resolve<DraftRead>({ kind: "gone" })).then((read) => {
          if (!live()) return;
          if (read.kind === "card") {
            plusSeed.current = { door, card: read.card };
            plusIntentRef.current?.seeded(door);
            return;
          }
          // Nothing to show: a hover shows nothing; a press takes the
          // draft door's own fallbacks (`openDraftCard`'s header).
          const pressed = plusIntentRef.current?.failed(door) ?? false;
          if (read.kind === "gone") refreshListing();
          else if (pressed && at) onOpenChatRef.current(at.href);
        });
      },
      cancelSeed: () => {
        plusSeedSeq.current++;
        plusSeed.current = null;
      },
      open: (door, pinned) => {
        const seed = plusSeed.current;
        if (!seed || seed.door !== door) return;
        // A draft's card stands where window A does — level with the list's
        // first ring (`draftCardBox`) — whichever draft's ring opened it; its
        // anchor is the whole list, so a press on another draft's ring is
        // that door's press, not a press outside the card.
        popAnchor.current =
          door === PLUS_DOOR ? plusRef.current : (listRef.current ?? ringEls.current.get(door) ?? plusRef.current);
        // A popover it replaces flushes its own draft as it unmounts
        // (NewJobModal's autosave): re-read so that ring shows.
        if (cardRef.current?.pop) refreshListing();
        const held = pinned && pendingHeld.current === door;
        if (held) pendingHeld.current = null;
        setCard({ seq: Date.now(), ...seed.card, pop: true, pinned, door, ...(held ? { held: true } : {}) });
      },
      pin: () => {
        const want = pendingHeld.current;
        pendingHeld.current = null;
        setCard((c) =>
          c?.pop ? { ...c, pinned: true, ...(want !== null && want === (c.door || PLUS_DOOR) ? { held: true } : {}) } : c,
        );
      },
      close: () => setCardCloseSignal((n) => n + 1),
    }, undefined, railPace);
  }
  const plusIntent = plusIntentRef.current;
  useEffect(() => () => plusIntent.dispose(), [plusIntent]);
  // A CARD THAT CAME ACROSS A PAGE HOP (plus-card-store): a pinned one is
  // this rail's now — beside this rail's + (or list), and this rail's intent
  // knows it is up, so a press on the + closes it the way it would have on
  // the page it was opened on. A hover's preview does not travel. A LAYOUT
  // effect, declared before the publish below: the anchor must be set before
  // the host re-renders the card with this rail's `placeKey`, or Modal
  // measures off a null anchor and keeps the last page's box (Bugbot #2220).
  useLayoutEffect(() => {
    const c = cardRef.current;
    if (!c?.pop) return;
    // …and, with the pin (rail-pin-lib `hopKeeps`), nor does a temp one.
    if (!c.pinned || !c.held) {
      setCard(null);
      return;
    }
    popAnchor.current = !c.door || c.door === PLUS_DOOR ? plusRef.current : (listRef.current ?? plusRef.current);
    plusIntent.adopt(c.door || PLUS_DOOR, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // THE + NEW TASK CARD, OPENED PINNED — the pinned window A coming back on
  // a rail whose mark says `plus` (the restore below).
  const openPlusPinned = () => {
    // No New task door (the left bar; D1624): no card of its to bring back.
    if (!plusRef.current) return;
    const c = cardRef.current;
    if (c && !c.pop) return;
    if (c?.pop) {
      setCard((x) => (x?.pop ? { ...x, pinned: true, held: true } : x));
      return;
    }
    pendingHeld.current = PLUS_DOOR;
    plusIntent.press(PLUS_DOOR);
  };
  const openPlusPinnedRef = useRef(openPlusPinned);
  openPlusPinnedRef.current = openPlusPinned;
  const popUp = !!card?.pop;
  // THE + CARD'S RESIZE GUIDES GO WITH THE CARD (reviewer, 2026-11-18): the
  // chassis clears them on the grip's release (`onDragEnd`), and a card that
  // closes or leaves the page under the drag gets no release.
  const popGuides = useRef(false);
  const clearPopGuides = useCallback(() => {
    if (!popGuides.current) return;
    popGuides.current = false;
    // The + card's grip came up (useCardMove `setRailResizing`): pins it
    // pushed glide again.
    setRailResizing(false);
    setSnapGuides([], []);
  }, []);
  useEffect(() => {
    if (!popUp) clearPopGuides();
  }, [popUp, clearPopGuides]);
  useEffect(() => clearPopGuides, [clearPopGuides]);
  const popHeld = popUp && !!card?.held;
  // THE + CARD MOVES WHEN PINNED (rail-move-lib; owner, 2026-11-17): it is
  // window A's, and floats at window A's position — the one the list's card
  // and the door cards read too, so a swap between them keeps it. The drag
  // is the chassis' (Modal `popover.move`); where it then stands, `popPlace`.
  const plusPinRef = useRef<() => void>(() => {});
  const popMove = useCardMove({
    win: "a",
    // FREE PINS: the + card is a pin of its own, under its word.
    pinId: PLUS_PIN,
    movable: popHeld,
    headSelector: POPOVER_HEAD_SELECTOR,
    shown: card?.pop ? String(card.seq) : null,
    // A non-pin's head drag pins it (useCardMove `dragPins`): the pin icon's
    // own press (`plusPinRef`, where the + card's pin is built) — beside the
    // open panel too, as the door cards' (WS-41: pins are never the panel's).
    dragPins: card?.pop && !popHeld ? () => plusPinRef.current() : null,
  });
  // A PRESS ON A RING OR DOOR BRINGS ITS WINDOW TO THE FRONT (rail-move-lib
  // `railPressWindow`; owner, 2026-11-17): the pinned window's own ring does
  // nothing else (rail-pin-lib `ringClick` "keep"), and with two windows
  // floating one can lie under the other — its ring is how it is found again.
  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const onDown = (e: PointerEvent) => {
      // A RIGHT-CLICK ON A RING OR THE COUNT ITEM is its menu (`railMenu`),
      // never a press on its window (owner, 2026-12-10: it "must not …
      // change window A/B state"). Anywhere else — inside a rail window —
      // a right-click still raises that window, as ever.
      if ((e.button === 2 || (isMac && e.button === 0 && e.ctrlKey)) && e.target instanceof Element && e.target.closest(".claude-rail-chat, .claude-rail-bot")) return;
      const win = railPressWindow(e.target instanceof Element ? e.target : null);
      if (win) noteFrontWindow(win);
    };
    rail.addEventListener("pointerdown", onDown, true);
    return () => rail.removeEventListener("pointerdown", onDown, true);
  }, []);
  const popHeldSeen = useRef(false);
  useEffect(() => {
    const was = popHeldSeen.current;
    popHeldSeen.current = popHeld;
    // FREE PINS: the + card's word joins section A's pins, and leaves them,
    // on its own (many pins, 2026-11-24).
    if (popHeld) addAPin(PLUS_PIN);
    else if (was && popUp) dropAPin(PLUS_PIN);
  }, [popHeld, popUp]);
  // …AND THE PINNED WINDOW COMES BACK (owner, 2026-11-16): on a rail that
  // mounts with the mark set and nothing of window A up — the next page's
  // rail, the first rail after a page with none, the rail after a reload.
  // Its task's card on its ring when this view lists the chat — else the
  // window is gone, the pin with it ("we just close the window if it is not
  // in the next view"); the + card on its door. Once per
  // mount, after the pulse's first answer (an empty list before it says
  // nothing about which chats this view has).
  const aRestored = useRef(false);
  const aRestoredWords = useRef(new Set<string>());
  // A door's card was not ready on the first pass and is being waited for:
  // by the time it is, the reader may have opened a card of their own.
  const aRestoreWaited = useRef(false);
  // THE PANEL OPENS, THE CLICK PREVIEWS GO (WS-41): beside the open panel
  // window A shows no new card, so a hover's preview or a click preview (a
  // temp card) that stands as the panel opens closes. A PINNED card stays
  // (`held`: the list's, a door's, a mode's, the +'s; a free-pins slot is
  // never this rail's to close) — pins are never undone by the panel.
  const wasDriven = useRef(driven);
  useEffect(() => {
    const was = wasDriven.current;
    wasDriven.current = driven;
    if (!driven || was) return;
    intent.dismiss();
    if (!cardRef.current?.held) shutPopRef.current();
    if (!tasksCardStore.state().held) tasksCardStore.close();
    if (!botsCardStore.state().held) botsCardStore.close();
  }, [driven, intent]);
  useEffect(() => {
    if (aRestored.current) return;
    // FREE PINS (many pins, 2026-11-24): EVERY pinned door card and the + card
    // comes back on its own door, each once — a pinned list task's window is
    // its slot's (`ListSlotCard`), and needs nothing from here. A card whose
    // door is not ready yet is waited for; the rest stand meanwhile.
    let waiting = false;
    for (const word of aPins()) {
      const pin = readAPin(word);
      if (!pin || pin.kind === "task" || aRestoredWords.current.has(word)) continue;
      if (restorePinnedDoor(pin)) aRestoredWords.current.add(word);
      else waiting = true;
    }
    if (!waiting) aRestored.current = true;
    else aRestoreWaited.current = true;
  }, [rows, baseSeats, intent, tasksCard, botsCard, botsMissing, facesReady]);
  /** FREE PINS: one pinned door's card (or the + card) back on its door —
   *  held, at its own pin's box. True once done (or nothing to do), false
   *  while its card is not ready. */
  /** A LATE restore (the door's card came ready after the first pass) with a
   *  TEMP card of the reader's own standing in window A — the other door's,
   *  the +'s, a ring's: opening the pinned card now would close theirs (one
   *  temp card at a time), seconds after they opened it. Theirs stays; the
   *  pinned door is one press away, and its mark is kept. A card they
   *  PRESSED for, that is (`pinned`, rail-pin-lib's "temp"): a hover's
   *  preview is nobody's to keep, and the pinned card comes over it. */
  function lateOverTheirs(): boolean {
    if (!aRestoreWaited.current) return false;
    const c = cardRef.current;
    return (
      (tasksCard.up && tasksCard.pinned && !tasksCard.held) ||
      (botsCard.up && botsCard.pinned && !botsCard.held) ||
      (!!c?.pop && !c.held) ||
      (pinNow.current.peekKey !== null && pinNow.current.pinned)
    );
  }
  function restorePinnedDoor(pin: Exclude<APin, { kind: "task" }>): boolean {
    if (pin.kind === "plus") {
      const c = cardRef.current;
      if (c?.pop && c.held) return true;
      // No New task door on this rail (the left bar; D1624): no card comes
      // back, so its mark goes — left standing it counted as a window open
      // and muted every hover preview (CodeRabbit on #2883).
      if (!plusRef.current) {
        dropAPin(PLUS_PIN);
        return true;
      }
      openPlusPinnedRef.current();
      return true;
    }
    // A Bots, Git or mode card pinned earlier has no door to come back on:
    // the Bots mark is done with here, the others go by the orphan rule
    // below (`pinDoorGone`).
    // No rail draws a Bots door any more (D1630): nothing to bring back.
    if (pin.kind === "bots") return true;
    if (pin.kind !== "tasks") return false;
    // The left bar draws no Tasks door (D1624): a card pinned on it earlier
    // has no door to come back on, and goes by the orphan rule below.
    if (railOnLeft()) return true;
    if (tasksCard.up) {
      tasksCardStore.setHeld(true);
      return true;
    }
    if (!tasksCard.ready) return false;
    if (lateOverTheirs()) return true;
    tasksCardIntent().press(TASKS_CARD_KEY);
    tasksCardStore.setHeld(true);
    return true;
  }
  // FREE PINS — A PIN GOES WITH ITS RING (owner, 2026-11-19: "when we have a
  // task ring item or git that isn't in next view in rail we should close it
  // even if pinned" — the rule above, "we just close the window if it is not
  // in the next view", for the free pin too. A build of 2026-11-18 let a
  // pinned task float on through views that did not list it; it does not.)
  // Window A's pin answers to THIS rail: a pinned task whose chat has no ring
  // here — in the list or among the favourites — and a pinned Tasks / + card
  // whose door this rail does not draw, go. Window B's pins are never asked: a favourite's ring and a bot's face stand on this rail.
  //
  // AT ONCE, with no wait (owner, 2026-11-19, of a build that held the
  // verdict for a moment: "don't add deliberate wait because you think we need
  // it"). The list is judged once the pulse answered.
  // EACH PIN ON ITS OWN (many pins, 2026-11-24): the pins whose ring or door
  // this rail lacks go; every other pin stays.
  // A card pinned earlier on a Bots, Git or mode door goes at once, as any
  // pin whose door left.
  const pinDoorGone = (door: string): boolean => {
    const pin = readAPin(door);
    return pin !== null && (pin.kind === "git" || pin.kind === "mode" || pin.kind === "bots" || (pin.kind === "tasks" && railOnLeft()));
  };
  // …EXCEPT A CHAT DRAGGED OUT OF THE WORKSPACE'S PANEL (owner, 2026-12-07:
  // "drag the sidebar header to get into a pinned floating window";
  // shell/workspace panel-detach, last-chat `addADetached`): the panel shows
  // any task's chat — the Tasks tab opens every one there — so its ring is
  // often on no rail at all, and judged by its ring it went the moment it was
  // dragged out. It answers to its task instead: archived or erased (no live
  // pulse row), it goes; else it stands until its × like any pin.
  const detachedA = useADetached();
  const pinOrphansA =
    tasksPulseLoaded() || rows.length > 0
      ? aWords.filter((w) => {
          const key = aPinTask(w);
          if (key !== null && detachedA.includes(w)) return !rows.some((r) => r.key === key && r.status !== "archived");
          return key !== null ? !seats.some((x) => x.pulse.key === key) : pinDoorGone(w);
        })
      : [];
  // JSON, not a joined string: a key is free to contain any delimiter.
  const pinOrphanSig = JSON.stringify(pinOrphansA);
  useEffect(() => {
    for (const door of JSON.parse(pinOrphanSig) as string[]) {
      if (!hasAPin(door)) continue;
      if (aPinTask(door) === null) {
        if (door === "tasks") closeTasksCard();
        else if (door === "bots") closeBotsCard();
        else if (door === PLUS_PIN) setCardCloseSignal((n) => n + 1);
      }
      // A card that is not mounted on this page has no hold to drop: the mark
      // goes by hand.
      dropAPin(door);
    }
  }, [pinOrphanSig]);
  // ONE CARD BESIDE THE RAIL (owner, 2026-11-07: "either new task thing
  // should be open or window A — new task thing is like window A but diff
  // UI"): the New task popover and the rail's other cards — window A (the
  // list's chat card), window B (a favourite's hover or open card, a bot's
  // card) — never stand together, hover or pinned. Whichever opened last
  // wins: the popover opening (a + hover, a + press, a draft's ring) puts
  // the others down; one of them opening closes the popover the chassis'
  // way (its draft autosave keeps the words) — unless the card is mid-Create
  // (its × held, `busy`), when the other one goes instead.
  // …WINDOW A ONLY (owner, 2026-11-08: "why is my hovering in window A's
  // section affecting something in window B, and why does hovering close
  // my clicked window"): the popover IS window A, so it trades places with
  // the list's card and the Tasks card alone. Window B — a favourite's hover
  // or open card, a bot's card — is the other section's: the popover neither
  // closes it nor is closed by it (the Tasks card's rule, below); it keeps
  // CLEAR of it instead (`popPlace`, rail-slots-lib `placeColumn`). Until
  // 2026-11-08 a + hover put window B's clicked card down, and a favourite's
  // hover put the pinned popover down.
  // FREE PINS — THE ONE-CARD RULE IS THE NON-PINS' (rail-slots-lib): a card
  // HELD by its pin is the section's pinned window, and no other card coming
  // puts it down — a ring's click, a door's, the + open the non-pin beside
  // it. These are the rule's closes, a held card left out.
  const popIsPin = (): boolean => !!cardRef.current?.pop && !!cardRef.current.held;
  const yieldTasks = (): void => {
    if (!tasksCardStore.state().held) closeTasksCard();
  };
  const yieldBots = (): void => {
    if (!botsCardStore.state().held) closeBotsCard();
  };
  const popSeq = card?.pop ? card.seq : null;
  useEffect(() => {
    if (popSeq === null) return;
    intent.dismiss();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popSeq]);
  useEffect(() => {
    if (peekKey === null || popSeq === null) return;
    if (popIsPin()) return;
    // No × at all while Create is pending (Modal draws none when busy): as
    // blocked as a disabled one (CodeRabbit on #2189).
    const busyPop = popBusy(railRef.current);
    if (busyPop) {
      intent.dismiss();
      return;
    }
    setCardCloseSignal((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peekKey]);
  // CLOSE THE POPOVER THE CHASSIS' WAY (its fade, its draft autosave) — unless
  // it is mid-Create (its × held). True when it went.
  const shutPop = useCallback((): boolean => {
    if (!cardRef.current?.pop) return false;
    const busyPop = popBusy(railRef.current);
    if (busyPop) return false;
    setCardCloseSignal((n) => n + 1);
    return true;
  }, []);
  shutPopRef.current = shutPop;
  // …AND THE TASKS CARD (TasksPeek; owner, 2026-11-07) IS WINDOW A'S: it
  // stands where the list's card and the + popover stand, and takes their
  // turns with them — its opening (a hover's preview or a press) puts down
  // the list's card and the + popover (unless that one is mid-Create, when
  // the Tasks card goes instead), and either of those opening closes it.
  // NEVER WINDOW B (owner, 2026-11-08: "why does window B close when the
  // Tasks window is open — that is a regression; the Tasks window is like
  // window A, it shouldn't affect anything else"): the favourite's card, its
  // hover and the bot's card are the other section's, untouched both ways;
  // the Tasks card keeps clear of them instead (TasksPeek `avoid`).
  // (`tasksCard` is read above, with the pinned cards' frame rule.)
  const tasksSeq = tasksCard.up ? tasksCard.seq : null;
  // …AND THE BOTS CARD (2026-11-09; D1620), window A's too: the two door
  // cards put each other down, and the list's card and the + popover put
  // both down.
  const botsSeq = botsCard.up ? botsCard.seq : null;
  useEffect(() => {
    if (tasksSeq === null) return;
    yieldBots();
    if (cardRef.current?.pop && !popIsPin()) {
      const busyPop = popBusy(railRef.current);
      if (busyPop) {
        closeTasksCard();
        return;
      }
      setCardCloseSignal((n) => n + 1);
    }
    intent.dismiss();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasksSeq]);
  useEffect(() => {
    if (botsSeq === null) return;
    yieldTasks();
    if (cardRef.current?.pop && !popIsPin()) {
      const busyPop = popBusy(railRef.current);
      if (busyPop) {
        closeBotsCard();
        return;
      }
      setCardCloseSignal((n) => n + 1);
    }
    intent.dismiss();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botsSeq]);
  // …up OR still a hover's pending read (CodeRabbit on #2189: the pointer
  // resting on the Tasks door while the + pins by keyboard): `dismiss` is a
  // no-op on a card that is not up, and cancels the open that was coming.
  // …ON ITS ARRIVAL ONLY (owner, 2026-11-17: "sometimes when i switch between
  // bots, task, + etc window jumps"): the list's card or the + COMING puts the
  // door cards down, never one of them GOING: the ring's card going would
  // otherwise re-run this while the + was still fading out, and window A was
  // left with nothing up and its pin gone.
  const aCameSeen = useRef<{ peekKey: string | null; popSeq: number | null }>({ peekKey: null, popSeq: null });
  useEffect(() => {
    const was = aCameSeen.current;
    aCameSeen.current = { peekKey, popSeq };
    const listCame = peekKey !== null && peekKey !== was.peekKey;
    const popCame = popSeq !== null && popSeq !== was.popSeq;
    if (listCame || popCame) {
      yieldTasks();
      yieldBots();
    }
  }, [peekKey, popSeq]);
  // FREE PINS — A HELD CARD IS ONE OF THE PINS (rail-slots-lib; many pins,
  // 2026-11-24): a card still held whose word section A's pins no longer
  // hold (let go elsewhere: another document of the window, the orphan rule
  // above) goes. No pin ever replaces another any more — until 2026-11-24 a
  // section had one mark, and a card the mark no longer named had been
  // replaced. Read off the marks themselves, not this render's copy: a card
  // pinned in this very commit has written its word by now (its store, or
  // the effect above).
  const tasksHeldNow = tasksCard.up && tasksCard.held;
  const botsHeldNow = botsCard.up && botsCard.held;
  useEffect(() => {
    if (tasksHeldNow && !hasAPin("tasks")) closeTasksCard();
    if (botsHeldNow && !hasAPin("bots")) closeBotsCard();
    if (popHeld && !hasAPin(PLUS_PIN)) setCardCloseSignal((n) => n + 1);
  }, [aWords, tasksHeldNow, botsHeldNow, popHeld]);
  // ANOTHER WINDOW A CARD PINNED (the Tasks card by its door, the list card
  // by a ring) while a + or draft hover's read is still out: that preview
  // must not open over it when its delay runs out (plus-pop-lib
  // `cancelPreview`; CodeRabbit on #2189). `plusIntent` is declared below;
  // the effect runs after the render that declared it.
  const tasksPinnedUp = (tasksCard.up && tasksCard.pinned) || (botsCard.up && botsCard.pinned);
  const listPinnedUp = pinned && peekKey !== null;
  useEffect(() => {
    if (tasksPinnedUp || listPinnedUp) plusIntentRef.current?.cancelPreview();
  }, [tasksPinnedUp, listPinnedUp]);
  // ESCAPE WITH THE FOCUS NOWHERE: with the pin, Escape has one rule and
  // each card rules it itself — a temp door card closes by DoorCard's own
  // handlers, a temp popover by the chassis (`popover.tempEscape`), and a
  // pinned one of either stays.
  // A TEMP CARD'S OUTSIDE PRESS (rail-pin-lib `pressVerdict`, RailPin
  // `useTempOutside`; owner, 2026-11-16): one press outside closes it. The
  // card, its bridge, what it opened and its own door are not outside — and
  // nor are the rail and the other window's card (2026-11-17: "rail and
  // window a/b clicks don't count"). A pinned card (held) ignores it. The list's card
  // and the bot's keep their own watchers above, which already rule so.
  const doorTemp = (c: { up: boolean; pinned: boolean; held: boolean }) => c.up && c.pinned && !c.held;
  useTempOutside({
    active: doorTemp(tasksCard),
    flag: tasksCardStore.press,
    cardSelectors: ["#" + TASKS_PEEK_ID],
    ownSelectors: [doorSelector("tasks")],
    close: () => closeTasksCard(),
  });
  useTempOutside({
    active: doorTemp(botsCard),
    flag: botsCardStore.press,
    cardSelectors: ["#" + BOTS_PEEK_ID],
    ownSelectors: [doorSelector("bots")],
    close: () => closeBotsCard(),
  });
  // The + popover (the + or a draft's ring): the chassis' own outside press
  // stands down for any card a click made (Modal `popover.pinned`); this one
  // closes a temp card the chassis' way (its fade, its draft autosave).
  const plusPress = useRef<PressFlag>({ inside: false }).current;
  const popDoor = card?.pop ? card.door || PLUS_DOOR : null;
  useTempOutside({
    active: !!card?.pop && !!card.pinned && !card.held,
    flag: plusPress,
    cardSelectors: [".modal-popover"],
    ownSelectors: popDoor === null ? [] : popDoor === PLUS_DOOR ? [doorSelector("plus")] : [ringSelector(".claude-rail-chats", popDoor)],
    close: () => {
      shutPop();
    },
  });
  // A favourite's card (window B): its own ring in the favourites' section.
  useTempOutside({
    active: favTempKey !== null,
    flag: favPress,
    cardSelectors: ["#" + FAV_PEEK_ID],
    ownSelectors: favTempKey ? [ringSelector(".claude-rail-favs", favTempKey)] : [],
    close: () => {
      const k = pinnedNow.current.fav;
      if (k && !hasFavPin(k)) clearFavOpen(k);
    },
  });
  // …and ESCAPE WITH THE FOCUS NOWHERE closes a temp favourite's card, as it
  // closes every temp card (one rule; inside the card RailPeek's own Escape
  // does it, on its ring `onFavRingKey`).
  useEffect(() => {
    if (favTempKey === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target !== document.body && e.target !== document.documentElement) return;
      const k = pinnedNow.current.fav;
      if (!k || hasFavPin(k)) return;
      e.preventDefault();
      clearFavOpen(k);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [favTempKey]);
  // AFTER A CLICK, ONLY A CLICK CHANGES WINDOW A (owner, 2026-11-08;
  // claude-rail-lib `windowAHovers`): while any window A card is pinned —
  // the list's chat card, the + popover, the Tasks card — or a draft's modal
  // card is up, none of window A's doors previews on a hover: not the list's
  // rings, not the +, not a draft's ring. Each door's own
  // machine already sits still for its own pinned card; this is the rule
  // across them. Read at the hover, off this render's state.
  // FREE PINS — WITH ANY WINDOW OPEN, A HOVER SAYS THE TITLE ONLY (owner,
  // 2026-11-19: "when we have a window already open pinned/non-pinned let's
  // not show the full overlay hover effect. rather … darker scrim and showing
  // title tooltip thing"): a pinned window, or a non-pin a click opened, in
  // either section — and no ring, face or door previews its card on a hover
  // any more. A ring shows its row (title, count, time) instead, and the row
  // dims the one window its click would replace: its section's non-pin, if
  // one is open — never a pin (tasks.css). A hover's own preview is not a
  // window "open": with nothing pinned or clicked, hovers preview as before.
  const ownWindowOpen =
    aWords.length > 0 ||
      favPinKeys.length > 0 ||
      botPinIds.length > 0 ||
      (pinned && peekKey !== null) ||
      (!!card?.pop && !!card.pinned) ||
      (tasksCard.up && tasksCard.pinned) ||
      (botsCard.up && botsCard.pinned) ||
      openFavKey !== null ||
      (botPinned && botKey !== null);
  // …and the bar's + menu, HELD, is a window open too (plus-menu-store;
  // D1622): its door is one of this bar's doors. The + in turn stops
  // previewing while a window of the rail's is open.
  const plusMenuHeld = usePlusMenuHeld();
  const onLeftBar = railOnLeft();
  const railQuiet = ownWindowOpen || (onLeftBar && plusMenuHeld);
  useEffect(() => {
    if (!onLeftBar) return;
    setRailWindowOpen(ownWindowOpen);
    return () => setRailWindowOpen(false);
  }, [onLeftBar, ownWindowOpen]);
  // BESIDE THE OPEN PANEL (WS-41) window A has no hover cards: a ring or a
  // door says its title only (Akshil, 2026-11-29), its click drives the panel.
  const aHovers = () =>
    !driven &&
    !railQuiet &&
    windowAHovers({
      listPinned: pinned && peekKey !== null,
      // FREE PINS: a HELD card is the section's pin, not the non-pin a
      // hover's preview would stand over — it silences nothing.
      popPinned: !!card?.pop && !!card.pinned && !card.held,
      tasksPinned: (tasksCard.up && tasksCard.pinned && !tasksCard.held) || (botsCard.up && botsCard.pinned && !botsCard.held),
      modalCard: !!card && !card.pop,
    });
  // WINDOW A'S SIZE, DRAGGED ON THE + POPOVER (owner, 2026-11-08: "that modal
  // is supposed to be window A, but resize is not working for that modal"):
  // the chassis' grips (Modal `popover.resize`) report the size let go at,
  // remembered as the list card's own (`canvasRailPeek`, RailPeek and
  // TasksPeek's key) — and read back on the next render (the layout tick),
  // which re-places the card level with its door.
  const [, setLayoutTick] = useState(0);
  const savePopSize = useCallback((size: { width: number; height: number }, changed: { width: boolean; height: boolean }) => {
    // Only a dimension the drag moved, past the grips' minimums (TasksPeek
    // `endDrag`): the other keeps what was remembered — a width the window
    // clamped is not saved over it by a height-only drag, nor a height a
    // short window pressed under the floor. Read off the updater's own doc,
    // so a replay onto the server's copy (ui-layout, before hydrate) keeps
    // that copy's value, not this document's default (CodeRabbit on #2189).
    patchUiLayout((d) => {
      const prev = railCardSize(d.canvasRailPeek ?? null);
      const width = changed.width && size.width >= PEEK_MIN_WIDTH ? size.width : prev.width;
      const height = changed.height && size.height >= PEEK_MIN_HEIGHT ? size.height : prev.height;
      return d.canvasRailPeek?.width === width && d.canvasRailPeek?.height === height ? d : { ...d, canvasRailPeek: { width, height } };
    });
    // A patch tells no subscriber (ui-layout `subscribeUiLayout`: hydrates
    // only) — this render re-reads it itself (Bugbot on #2189).
    setLayoutTick((n) => n + 1);
  }, []);
  // …and a hydrate landing after the first render (another window's drag).
  useEffect(() => subscribeUiLayout(() => setLayoutTick((n) => n + 1)), []);
  // WHERE A DRAFT'S POPOVER STANDS (owner, 2026-11-07: it "jumps" from ring
  // to ring; "it must stand like window A does"): its top level with the
  // list's FIRST ring, clamped to the list's scrolled box (rail-peek-lib
  // `clampAnchor`, RailPeek's own) — so moving between draft rings changes
  // the card's words, never its place. Null off the list (the + then).
  const draftCardBox = useCallback(() => {
    const first = listRef.current?.querySelector<HTMLElement>("a[data-task-key]");
    if (!first) return null;
    const scroller = first.closest(".claude-rail-chats");
    return clampAnchor(first.getBoundingClientRect(), scroller ? scroller.getBoundingClientRect() : null);
  }, []);
  // WHERE THE POPOVER STANDS (Modal `popover.place`): as the Tasks card does
  // — level with its door (the +, or the list's first ring for a draft's),
  // beside the rail, inside the workspace row, and clear of window B's card
  // (`favBox`): above it when there is room, beside it otherwise.
  const popPlace = useCallback(
    (want: { width: number; height: number }) => {
      // FLOATING (rail-move-lib): at its pin's position, inside the viewport.
      // FREE PINS: only its OWN pin floats it — the section's other pins
      // stand beside it — and at the size its pin froze.
      const floatAt = popMove.floating ? popMove.at() : null;
      if (floatAt) return floatPlacement(floatAt, popMove.size() ?? want, viewportOf(window));
      const rail = railRef.current;
      const row = rail && rowOf(rail);
      const door = cardRef.current?.door;
      const anchor = door && door !== PLUS_DOOR ? draftCardBox() : plusRef.current?.getBoundingClientRect();
      if (!rail || !row || !anchor) return null;
      return placeColumn(anchor, rail.getBoundingClientRect(), row.getBoundingClientRect(), favBox, {
        width: want.width,
        maxHeight: want.height,
      });
    },
    [favBox, draftCardBox, popMove.floating],
  );
  // A DRAFT'S RING IS A POPOVER DOOR (owner, 2026-11-07: a draft "behaves
  // exactly like the +"): its hover previews the New task popover on its
  // record — window A's draft summary is gone — and its press pins it
  // (`pressRing` → `openDraftCard`). The ring's own reshape guard
  // (`stillAt`, `enterRing`) applies.
  const enterDraftDoor = (row: Task, href: string, e: ReactPointerEvent<HTMLAnchorElement>) => {
    if (dragging(e)) return;
    const at = stillAt.current;
    if (at && Math.abs(e.clientX - at.x) < 2 && Math.abs(e.clientY - at.y) < 2) return;
    stillAt.current = null;
    if (e.pointerType === "touch" || !aHovers()) return;
    if (!isChatDraftTask(row) && !row.draft_id) return;
    draftDoors.current.set(row.key, { row, href });
    plusIntent.enterPlus(row.key);
  };
  // THE + IS A POPOVER DOOR BESIDE A RAIL ON THE LEFT (`plusPops`, below): its
  // hover previews the New task card, as a draft ring's does on its record.
  const enterPlusDoor = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (dragging(e)) return;
    if (e.pointerType === "touch" || !aHovers()) return;
    plusIntent.enterPlus(PLUS_DOOR);
  };
  // FREE PINS: window A is never "pinned" at a click (`ringClick`'s
  // `windowPinned`) — the pin is the task's, and a click opens the non-pin.
  // A POPOVER DOOR'S CLICK WITH THE PIN (rail-pin-lib `ringClick`; the + and a
  // draft's ring): the door of an open card does nothing — a door opens, it
  // is not a toggle, and no double-click pins (owner, 2026-11-17) —, anything
  // else opens (or keeps) it temp, or pinned in a pinned window.
  const pressPopDoor = (door: string) => {
    const c = cardRef.current;
    const own = !!c?.pop && (c.door || PLUS_DOOR) === door;
    const act = ringClick({
      mode: cardMode({ up: own, pinned: !!c?.pinned, held: !!c?.held }),
      own,
      // FREE PINS: the + card is ONE card — it has no second slot for a
      // non-pin (rail-slots-store) — so while it is pinned, another draft's
      // door swaps what the pinned card shows and it STAYS pinned, where it
      // is (CodeRabbit on #2349: the swap came up temp, and the pin was
      // silently let go). The one place the window's old rule still holds.
      windowPinned: !!c?.pop && !!c.held,
    });
    if (act === "keep") {
      // FREE PINS: the door of the pinned + card raises it over the pins.
      if (own && !!c?.held) noteFrontWindow("a", PLUS_PIN);
      return;
    }
    if (act === "close") {
      setCardCloseSignal((n) => n + 1);
      return;
    }
    pendingHeld.current = act === "pin" ? door : null;
    plusIntent.press(door);
  };

  // THE NEW TASK CARD FROM OFF THE RAIL (plus-card-store `openPlusDoor`: the
  // Tasks card's "+ New task"; owner, 2026-12-01): the + door's own press —
  // the popover, never the panel's home, whatever this rail drives, since the
  // button that asked says "New task".
  // Answers whether it took the press: while the page waits on the new
  // task's place (`waiting`, the + itself disabled) it did not, and the
  // asker opens its own form; over a draft's modal card it did — that card
  // is the New task card already.
  const plusDoorRef = useRef<() => boolean>(() => false);
  plusDoorRef.current = () => {
    // No New task door on this rail (the left bar; D1624): the asker opens
    // its own form.
    if (!plusRef.current) return false;
    if (waiting) return false;
    if (card && !card.pop) return true;
    // The New task card already up: the button that says "New task" keeps
    // it (and raises a pinned one) — only the door's own press toggles.
    if (card?.pop && (card.door || PLUS_DOOR) === PLUS_DOOR) {
      if (card.held) noteFrontWindow("a", PLUS_PIN);
      return true;
    }
    pressPopDoor(PLUS_DOOR);
    return true;
  };
  useEffect(() => registerPlusDoor(plusDoorRef, () => plusDoorRef.current()), []);
  // A DRAFT'S DOOR, IN PLACE (header of `Card.draft`): the same New task card
  // the + opens, on the draft's own record — what the Tasks page's row press
  // does (Scheduled `openDraft`), without leaving the canvas. Read FRESH, both
  // kinds: the listing row's `form` can trail an edit made a moment ago, and a
  // card seeded on it would autosave the older words back over the newer.
  // Nothing is minted, and the card's autosave goes on writing the same
  // record. Needs no clone: the row names its own target and node.
  //
  // THREE ANSWERS from the read (capped at SCHEDULE_WAIT_MS, the +'s cap, so
  // a hung read never holds the rail's doors shut):
  //   * the record — the card opens on it (a chat draft with no record yet
  //     opens on its key, as the Tasks page's hop does);
  //   * the record is GONE (a task draft deleted elsewhere, the row not yet
  //     re-read) — no card, which would mint it again; the listing is re-read
  //     so the ring goes;
  //   * NO ANSWER (failed or timed out) — no card on a guess, which could
  //     autosave a blank form over the stored one: the press takes the
  //     Tasks page's door instead (`href`), which reads the record itself.
  const readDraftCard = (row: Task): Promise<DraftRead> => {
    const chat = isChatDraftTask(row);
    // Where the row lives (claude-rail-lib `railScope`): on a canvas the
    // card's WHERE pill says the canvas and the node; elsewhere the locked
    // path says it (`NewTaskSeed.where`).
    const scopeOf = railScope(row, place);
    const base = {
      target: row.target || newTask.target,
      where:
        place.kind === "canvas"
          ? { canvas: name, node: scopeOf.kind === "node" ? scopeOf.name : null }
          : undefined,
    };
    type Read = { kind: "seed"; seed: DraftSeed | null } | { kind: "gone" } | { kind: "unknown" };
    const stored = new Promise<Read>((resolve) => {
      if (!chat && !row.draft_id) return resolve({ kind: "gone" });
      const timer = window.setTimeout(() => resolve({ kind: "unknown" }), SCHEDULE_WAIT_MS);
      fetchDrafts().then(
        (all) => {
          window.clearTimeout(timer);
          if (!all) return resolve({ kind: "unknown" });
          if (chat) {
            const seed = chatHopSeed(row.key, all.chat[row.key] ?? null, row.project || row.file || "");
            return resolve({ kind: "seed", seed });
          }
          const form = all.task[row.draft_id!];
          resolve(form ? { kind: "seed", seed: { id: row.draft_id!, form: { ...form } } } : { kind: "gone" });
        },
        () => {
          window.clearTimeout(timer);
          resolve({ kind: "unknown" });
        },
      );
    });
    return Promise.all([cardSeed(), stored]).then(([got, read]): DraftRead =>
      read.kind !== "seed"
        ? read
        : {
            kind: "card",
            card: {
              ...base,
              ...got,
              draft: read.seed,
              chatKey: chat ? row.key : "",
              time: reopenTime(read.seed),
            },
          },
    );
  };
  readDraftRef.current = readDraftCard;
  const openDraftCard = (row: Task, href: string) => {
    if (!isChatDraftTask(row) && !row.draft_id) return;
    // With the nav doors (owner, 2026-11-07: "drafts open should open in the
    // new thing we added"): the popover's door for this draft — pinned, a
    // press — over whatever popover is up; a draft's modal card, or a
    // popover mid-Create, keeps its place.
    if (card && !card.pop) return;
    if (card && popBusy(railRef.current)) return;
    draftDoors.current.set(row.key, { row, href });
    plusIntent.press(row.key);
  };
  // THE RAIL'S ONE DOOR: a draft's href opens its card here; every other
  // href is the page's (`onOpenChat`). By href, because that is what the
  // ring, the hover card's Open and the no-room press all hand over — and
  // every one of them moves the last-picked mark to that chat (header).
  const seatByHref = useMemo(() => {
    const map = new Map<string, RailRow>();
    for (const seat of seats) {
      const href = seatHref(seat);
      if (href) map.set(href, seat);
    }
    return map;
  }, [seats]);
  const openChat = (href: string): void | Promise<boolean> => {
    const seat = seatByHref.get(href);
    // A favourite's door (its hover card's Open) moves the favourites' mark.
    // Window A's doors are the LIST's (2026-11-05: a favourite's ring opens
    // window B, never this card): the list's mark, whatever the chat's star.
    if (seat) setLastChat(lastChatId(seat.pulse));
    if (seat?.row && isDraftTask(seat.row)) openDraftCard(seat.row, href);
    else return onOpenChat(href);
  };
  const openChatRef = useRef(openChat);
  openChatRef.current = openChat;
  const onOpenChatRef = useRef(onOpenChat);
  onOpenChatRef.current = onOpenChat;
  // A RING'S ORDINARY PRESS (header): the card, shown now and pinned, with
  // the keyboard on its way to the composer — or, with no room for a card,
  // the chat in the panel. Also a favourite's press that the server refused
  // (`openFavourite`), which lands a round trip later: hence the ref.
  /** FREE PINS: `key` is pinned — ITS window comes to the front and takes
   *  the keyboard, in whichever section it was pinned. False when it is not
   *  pinned. */
  const raisePinOf = (key: string): boolean => {
    const win = pinOf(key, { aWords: aPins(), favKeys: favPins() });
    if (!win) return false;
    const pinId = win === "a" ? aPinWord({ kind: "task", key }) : favPinId(key);
    hideHint();
    noteFrontWindow(win, pinId);
    focusPin(pinId);
    return true;
  };
  const pressRing = (t: TaskPulseTask, href: string, detail: number) => {
    const keyboard = detail === 0;
    // FREE PINS (rail-slots-lib `pinOf`): the ring of a PINNED task raises
    // its pinned window — in whichever section it was pinned — and opens no
    // second window on the same chat. Before the card-or-door question
    // (CodeRabbit on #2349): a pinned window floats and needs no room beside
    // the rail, so "no room for a card" must not send its ring to the door.
    if (raisePinOf(t.key)) return;
    const how = ringPress({ noRoom });
    // BESIDE THE OPEN PANEL the press is the same press (owner, 2026-11-08:
    // "if the sidebar is expanded we don't show window A — we will instead
    // show window A, and not change the expanded sidebar unless the user
    // clicks Open from window A"): the card pins; the panel keeps its chat —
    // the panel's own chat included, mounted again in the card.
    if (how === "card") {
      // A DRAFT'S RING, with the nav doors (owner, 2026-11-07: "drafts open
      // should open in the new thing we added"): the New task popover on
      // the draft, pinned — not window A. A hover's card coming on this ring
      // is called off first.
      const seat = seatByHref.get(href);
      if (seat?.row && isDraftTask(seat.row)) {
        hideHint();
        intent.dismiss();
        // WITH THE PIN: the popover door's own click (`pressPopDoor`).
        const row = seat.row;
        if (!isChatDraftTask(row) && !row.draft_id) return;
        const c = cardRef.current;
        if (c && !c.pop) return;
        if (c && c.door !== row.key && popBusy(railRef.current)) return;
        draftDoors.current.set(row.key, { row, href });
        pressPopDoor(row.key);
        return;
      }
      // WITH THE PIN (rail-pin-lib `ringClick`): the ring of a TEMP card
      // closes it (owner, 2026-11-19); the ring of a pinned card does
      // nothing; anything else opens the card temp. No double-click pins.
      const own = pinNow.current.peekKey === t.key;
      const act = ringClick({
        mode: cardMode({ up: own, pinned: pinNow.current.pinned, held: false }),
        own,
      });
      if (act === "keep" || act === "close") {
        hideHint();
        if (act === "close") {
          intent.dismiss();
        }
        return;
      }
      pressedHref.current = href;
      requestAnimationFrame(() => {
        pressedHref.current = null;
      });
      // Shown now and pinned (header) — over a hover card of this ring it
      // only pins; over another's, it swaps.
      intent.press(t.key);
      hideHint();
      // Ready to type, whether it was a click or an Enter on a focused ring.
      if (t.session_id) focusComposerSoon(t.key);
      // A draft or scheduled row has no composer: an Enter still takes the
      // keyboard into the card.
      else if (keyboard) focusCardSoon();
      return;
    }
    openChat(href);
  };
  const pressRingRef = useRef(pressRing);
  pressRingRef.current = pressRing;
  // The list card as it stands now, read at a press (`pressRing`).
  const pinNow = useRef({ pinned, peekKey });
  pinNow.current = { pinned, peekKey };
  // THE RAIL'S TOP DOOR (square-and-pen glyph, the panel's Claude home)
  // keeps the "New task" words (owner, 2026-12-07: "this tooltip should stay
  // new task instead of new chat").
  // …named for the ACTIVE TAB's folder (owner, 2026-12-07: "detect active
  // tab, and detect folder name and say new task on pin-remake"): a canvas
  // by its name, a folder by its own, a file by its folder's; none on Home,
  // Tasks or any page with no real folder ("if it is home or tasks page etc,
  // then only say new task"): the host's no-place is a "\u0000" folder.
  // Never `newTask.on`: on a canvas that is the selected node's name, and
  // the door names the tab, not the node (Bugbot on #2763).
  const baseName = (p: string | null | undefined) =>
    p && /^(\/|[A-Za-z]:[\\/])/.test(p) ? p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "" : "";
  const onWord =
    place.kind === "canvas"
      ? place.name
      : place.kind === "folder"
        ? baseName(place.dir)
        : place.kind === "file"
          ? baseName(place.dir || place.file.replace(/\/[^/]*$/, ""))
          : "";
  const plusLabel = waiting ?? (onWord ? `New task on ${onWord}` : "New task");
  // THE DOORS WEAR THEIR WINDOW'S OPEN STATE (owner, 2026-11-09: "show
  // highlight only when the window is open, so we know this one made it
  // open"): `.is-open` while the door's window stands (a hover's preview),
  // `.is-pinned` beside it once a press holds it — the list rings' own two
  // steps (claude-rail.css).
  const doorOpen = (up: boolean, pinnedUp: boolean) => (up ? " is-open" + (pinnedUp ? " is-pinned" : "") : "");
  // POPUP FIRST BESIDE A RAIL ON THE LEFT (rail-panel.ts header): the + opens
  // its New task card, never the panel straight away (the door's own comment).
  const plusPops = railOnLeft();
  // THE BOTS AND TASKS DOORS, BACK ON THE RAIL WHERE IT RIDES THE LEFT BAR
  // (D1620; Akshil, 2026-12-11: "we had tasks page and bots page hover, we
  // bring that back, the whole window A behaviour, copy as is … for new
  // chat, for bots and for tasks, except for + button"): the rail's own
  // doors of 2026-11-08 (D1555 took them off for the bar's page icons) —
  // a hover previews the page's card (TasksPeek, BotsPeek), a press holds it,
  // a press on the door of a temp card closes it, the card's Open is the
  // page. The bar gives up its own two icons there (sidebar-rail-lib
  // `railPages`), so their dots, their words, their right-click and their
  // double-click — the page in its tab, as the bar's icon opened it — are
  // these doors' too. On a rail at the window's right no door is drawn.
  const navDoors = plusPops;
  // The doors' "this is the page on screen" (`navDoor` `isHere`) is read
  // from the address at render: re-render when it moves, as the bar's icons
  // these doors replace did (a tab switch left the last door lit).
  useUrlVersion();
  const tasksDoorRef = useRef<HTMLAnchorElement | null>(null);
  const botsDoorRef = useRef<HTMLAnchorElement | null>(null);
  useLayoutEffect(() => {
    if (!navDoors || !railEl) return;
    const offs = [
      tasksDoorRef.current ? registerTasksDoor(railEl, tasksDoorRef.current) : null,
      botsDoorRef.current ? registerBotsDoor(railEl, botsDoorRef.current) : null,
    ];
    return () => {
      for (const off of offs) off?.();
    };
  }, [navDoors, railEl]);
  const [navDoorMenu, setNavDoorMenu] = useState<{ x: number; y: number; door: "tasks" | "bots"; kbd: boolean } | null>(null);
  const openNavPage = (href: string) => {
    const host = workspaceHost();
    if (host) host.openPage(href, { newTab: true });
    else void navigateUrl(href);
  };
  // The +'s own card is up (a draft ring's card is that ring's).
  const plusUp = popUp && (card?.door || PLUS_DOOR) === PLUS_DOOR;
  // A WORKSPACE RAIL'S LIST IS CAPPED PER SECTION (claude-rail-lib
  // `capSections`; owner, 2026-11-30: "we show 3 items at max in active tab
  // tasks and inactive tabs section … first two items are tasks, then third
  // item will be a task, or a x+ count which when clicked opens a list of
  // task").
  // …AND THE CAP FOLLOWS THE RAIL'S HEIGHT (owner, 2026-11-30: "make it
  // dynamic with height, let it occupy as much height as possible for tasks
  // and then show max 5 tasks then a more button … if there is no space then
  // first the inactive tabs will shrink till 2+2 and then active tabs"). The
  // room is the list's own box plus the leftover under it
  // (`.claude-rail-room`): what the list could stand in, whatever it draws
  // now — so a change of slots never moves the measure it came from.
  const roomRef = useRef<HTMLDivElement | null>(null);
  const [listRoomPx, setListRoomPx] = useState(0);
  useLayoutEffect(() => {
    const measure = () => {
      const list = listRef.current;
      if (!list) return;
      const px = Math.round(list.getBoundingClientRect().height + (roomRef.current?.getBoundingClientRect().height ?? 0));
      setListRoomPx((was) => (was === px ? was : px));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    if (listRef.current) ro.observe(listRef.current);
    if (roomRef.current) ro.observe(roomRef.current);
    return () => ro.disconnect();
  }, [anyRing]);
  // ONE BOT'S SEAT: its face, its dots, its card's hover and press. Drawn at
  // the foot for a pinned bot, and in the list for the inbox's (D1632).
  const botSeatOf = (b: BotPulseRow, place: BotSeatPlace): ReactNode => {
    const name = b.name || b.id;
    const href = botHref(b.id);
    const subject = { id: b.id, name, face: (b.face ?? null) as FaceSubject["face"], status: b.status as FaceSubject["status"] };
    const waiting = b.status === "waiting";
    const unread = botHasUnread(b);
    // THE RING'S CARD (BotPeek; claude-rail-lib `botRingRoute`):
    // a hover previews, a press pins — or, with no room for one,
    // the ring is the page's door as it was. While the card can stand it is the ring's
    // caption (an empty hint is the opt-out, as the chats').
    // ONE CLICK OPENS ITS PAGE (D1673; owner, 2026-12-14: "bots should also
    // one click open"): under the inbox flag a listed bot's ring is its
    // Bots tab's door, as a listed task's ring opens its tab — no card, its
    // hover its name. Not a bot with a pinned window (it is raised), and not
    // the foot's seat (its card, as a favourite's).
    const oneClick = inbox && place === "list" && !botPinIds.includes(b.id);
    const card = !oneClick && botRingRoute({ noRoom: botNoRoom }) === "card";
    // ONE WINDOW B (header): with a favourite's card open the
    // ring's hover is its caption, as a favourite's ring beside
    // an open favourite; a press still takes the window. While a
    // bot's card is PINNED the other bots' rings say their name
    // too — their hover shows no card (`botIntent` sits still for
    // a held card; Bugbot on #2201).
    // FREE PINS: nor does the pinned bot's own ring — its chat
    // stands in its pinned window.
    const hovers =
      card &&
      openFavKey === null &&
      !(botPinned && botKey !== null && botKey !== b.id) &&
      !botPinIds.includes(b.id) &&
      // …nor any face with a window open (`railQuiet`), bar the
      // one whose own card that is.
      !(railQuiet && !(botPinned && botKey === b.id));
    // Two seats (D1673): only the one in use reads as open.
    const twoSeats = place === "list" ? bots.some((x) => x.id === b.id) : inboxBots.some((x) => x.id === b.id);
    const peeked = card && botKey === b.id && (!twoSeats || (botSeatUsed.current.get(b.id) ?? "foot") === place);
    const seatKey = place + ":" + b.id;
    const pick = () => pickBotSeat(b.id, place);
    return (
      <div key={b.id} role="listitem" className="claude-rail-seat">
        <a
          ref={(el) => {
            if (el) {
              botSeatEls.current.set(seatKey, el);
              pickBotSeat(b.id);
            } else {
              const was = botSeatEls.current.get(seatKey);
              botSeatEls.current.delete(seatKey);
              if (was) clearBotRing(b.id, was);
              pickBotSeat(b.id);
            }
          }}
          onPointerDownCapture={pick}
          onFocusCapture={pick}
          onPointerOverCapture={pick}
          onContextMenuCapture={pick}
          href={href}
          data-bot-id={b.id}
          className={
            "sidebar-rail-btn claude-rail-item claude-rail-bot" +
            (waiting ? " is-waiting" : "") +
            (peeked ? " peeked" : "") +
            (peeked && botPinned ? " is-pinned" : "") +
            pinRing(botPinIds.includes(b.id))
          }
          aria-label={[name, botStatusWords(b.status)].filter(Boolean).join(" — ")}
          data-hint={hovers ? "" : name}
          data-hint-title={name}
          data-hint-side={railOpensTo()}
          // The rings' row whenever the face says its name
          // (2026-11-30: one tooltip style on the rail).
          {...(!hovers
            ? { "data-hint-row": "", "data-hint-window": botPinIds.includes(b.id) ? "none" : "b" }
            : {})}
          {...(card
            ? {
                "aria-haspopup": "dialog" as const,
                "aria-expanded": peeked,
                "aria-keyshortcuts": railIntoKey(),
                ...(peeked ? { "aria-controls": BOT_PEEK_ID } : {}),
                onKeyDown: onBotRingKey(b.id),
                // A leave is always heard (the chats' rule): the
                // intent must not think the pointer still rests
                // on a ring it left.
                onPointerLeave: () => botIntent.leaveRing("pointer"),
                onBlur: () => botIntent.leaveRing("focus"),
              }
            : botPinIds.includes(b.id)
              ? {
                  // …and keeps its ArrowLeft with no room for a
                  // card (`onBotRingKey` raises it).
                  "aria-keyshortcuts": railIntoKey(),
                  onKeyDown: onBotRingKey(b.id),
                }
              : {})}
          {...(hovers
            ? {
                onPointerEnter: (e: ReactPointerEvent<HTMLAnchorElement>) => enterRing(b.id, e, botIntent),
                onFocus: (e: ReactFocusEvent<HTMLAnchorElement>) =>
                  takeQuietFocus(e.currentTarget) ? botIntent.quietFocus(b.id) : botIntent.enterRing(b.id, "focus"),
              }
            : {})}
          // ITS RIGHT-CLICK (owner, 2026-12-11): the bot's own
          // rows at the pointer (`railMenu`, rail-menu-lib
          // `botRingRows`); no card opens for it.
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            hideHint();
            botIntent.forget(b.id);
            const seq = ++menuSeq.current;
            const at = { kind: "bot" as const, id: b.id, x: e.clientX, y: e.clientY, at: e.currentTarget, seq, kbd: fromKeyboard(e) };
            // Only off events as new as this row: older ones name an earlier task.
            const open = () =>
              setRailMenu({ ...at, news: b.seq, retry: stuckKnown(b.id, b.seq) ? (stuckNow(b.id, b.status)?.retry ?? null) : null });
            // A RED BOT'S RETRY (D1699) is the banner's: only when its failed
            // task's text is known, read off the bots store's events — which
            // nothing may have fed yet off the Bots page. One poll first (a
            // second at most), so the menu opens whole rather than growing a
            // row under the pointer; a later right-click wins, and any press,
            // key or scroll meanwhile means the menu is no longer wanted.
            if (botFailed(b.status) && !b.expert && !stuckKnown(b.id, b.seq)) {
              const gone = new AbortController();
              for (const type of ["pointerdown", "keydown", "wheel", "blur"]) {
                window.addEventListener(type, () => gone.abort(), { capture: true, signal: gone.signal });
              }
              void loadStuck(b.id, b.seq).then(() => {
                if (menuSeq.current === seq && !gone.signal.aborted) open();
                gone.abort();
              });
              return;
            }
            open();
          }}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            // FREE PINS: the pinned bot's ring raises its pinned
            // window whatever room the row leaves (`pressBotRing`
            // — CodeRabbit on #2349): it floats, and "no room for
            // a card" is the non-pin's question.
            if (!card && !botPinIds.includes(b.id)) {
              hideHint();
              // The listed bot's own card, if one stands, gives way to its page.
              if (oneClick && botKey === b.id) {
                setBotHeld(false);
                botIntent.dismiss();
              }
              void navigateUrl(href);
              return;
            }
            pressBotRing(b.id, href);
          }}
        >
          <>
            <span className="claude-rail-bot-face" aria-hidden="true">
              <Face b={subject} />
            </span>
            {/* The one bot dot (D1639): blinking yellow in progress, red
                blocked, green unread, none when done. */}
            <BotDot status={b.status} unread={unread} blocked={b.needs_you === true} />
          </>
        </a>
      </div>
    );
  };
  const railItems = useMemo<ListItem[]>(() => {
    // One list (`flatRail`): one cap for the room, one count item.
    const slots = Math.min(slotsThatFit(listRoomPx, false), SECTION_SLOTS_MAX * 2);
    // THE INBOX (D1632): its bots among its tasks, in one order and one cap
    // (rail-inbox `inboxItems`).
    return inbox ? inboxItems(baseSeats, inboxBots, slots) : capList(baseSeats, slots);
  }, [baseSeats, listRoomPx, inboxBots, inbox]);
  // THE COUNT ITEM'S LIST (RailMoreList; owner, 2026-12-07: "+3 it shows a
  // small list … instead of projects filtered … on click it opens chat in
  // expanded sidebar"). Until then the count item was a door to the Tasks
  // card, on the Tasks page's Project view filtered to the section's folders
  // (#2557) — "we are not going to do that".
  // IT IS WINDOW A (owner, 2026-12-07: "when I hover over task items and go
  // to other task item window changes, here it pops up something else …
  // this is like a window itself, just change is you don't have the header
  // pin etc"): the count item is one more of window A's rings to the card's
  // hover machine (`intent`, under `moreKey`) — the same wait, the same swap
  // in place between it and a task's ring, the same temp press, outside press
  // and Escape — and its list stands in window A's own box (`moreBox`), with
  // no head. A row's press opens that chat in the right panel, the panel
  // opened when it is closed (`panel.openChat`); a draft, which has no chat,
  // keeps its ring's own press (its New task card).
  const moreSeats = useMemo(() => {
    const out = new Map<string, { section: RailSection; hidden: number; seats: readonly RailRow[]; bots?: readonly BotPulseRow[] }>();
    for (const x of railItems) if (x.kind === "more") out.set(moreKey(x.section), x);
    return out;
  }, [railItems]);
  moreSeatsRef.current = moreSeats;
  const shownMore = peekKey !== null ? (moreSeats.get(peekKey) ?? null) : null;
  // ESCAPE LETS IT GO wherever the keyboard is — a hover's list too, whose
  // focus stayed on the page (CodeRabbit on #2737); an Escape a field or a
  // card already took is theirs.
  const moreUp = shownMore !== null;
  useEffect(() => {
    if (!moreUp) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) intent.dismiss();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [moreUp, intent]);
  // ITS COUNT ITEM GONE (the rail grew tall enough, the tasks settled, a new
  // place): so is its window.
  const moreLive = JSON.stringify([...moreSeats.keys()]);
  useEffect(() => {
    const live = new Set([...(JSON.parse(moreLive) as string[]), ...(JSON.parse(seatKeys) as string[])]);
    if (intent.current && isMoreKey(intent.current) && !live.has(intent.current)) intent.dismiss();
    intent.prune(live);
  }, [moreLive, seatKeys, intent]);
  /** Window A's box, as RailPeek places a list card (`place`): at the list's
   *  top, window A's remembered size (`railCardSize`, the size the Tasks card
   *  and the + popover wear), clear of the favourite's card. */
  const moreBox = useCallback((natural?: number): Box | null => {
    const key = intent.current;
    const anchor = key ? anchorOf(key) : null;
    const rail = railRef.current;
    const row = rowOf(rail);
    if (!anchor || !rail || !row) return null;
    const scroller = anchor.closest(".claude-rail-chats");
    const at = clampAnchor(anchor.getBoundingClientRect(), scroller ? scroller.getBoundingClientRect() : null);
    const size = railCardSize(storedPeekSize());
    const r = rail.getBoundingClientRect();
    const b = row.getBoundingClientRect();
    // No taller than its rows (RailMoreList `natural`): window A's box,
    // shortened to them, its top level with the count item where the column
    // has room — no empty window under a short list.
    // Level with the COUNT ITEM itself (`ringEls`), not window A's usual
    // line, the list's first ring (`anchorOf`): "open it next to +9".
    const own = (key ? ringEls.current.get(key) : null)?.getBoundingClientRect() ?? at;
    // …and kept as clear of the favourite's card as `placeColumn` left it:
    // a box placed above that card ends above it still (Bugbot, CodeRabbit
    // on #2767); one the column put over it (its last resort) has no such
    // bound.
    const fit = (box: Box): Box => {
      if (!natural || natural >= box.height) return box;
      const height = natural;
      const aboveFav = !!favBox && box.top + box.height <= favBox.top - PEEK_GAP;
      const bottom = Math.min(b.top + b.height, aboveFav && favBox ? favBox.top - PEEK_GAP : Infinity) - PEEK_INSET;
      // …its tab's top (RailPanelTab: 2px over the item) on the list's; on
      // the left bar, which draws no tab (D1645), the item's own top.
      const top = Math.max(b.top + PEEK_INSET, Math.min(bottom - height, own.top - (railOnLeft() ? 0 : 2)));
      return { ...box, top: Math.round(top), height: Math.round(height) };
    };
    // FLUSH AGAINST THE RAIL (owner, 2026-12-11: "make it look like part of
    // the rail" — it floated a gap left of it, with no connector): the box
    // keeps its left edge and runs on to the rail's, and the count item wears
    // the tab that joins it (RailPanelTab, the panel's own; claude-rail.css
    // `.claude-rail-more-list`).
    // On the rail's near side either way (rail-side: a rail on the left
    // has its list to its right).
    const edge = railNearEdge(r);
    // …BUT NOT THE LEFT BAR (D1645; owner, 2026-12-13: "remove C section
    // thing bad idea … add border better for contrast"): there the list is a
    // window like the others, `railGap` off the bar in its own four edges.
    const attach = (box: Box): Box => {
      if (!railOnLeft()) return { ...box, width: Math.round(edge - box.left) };
      const left = Math.round(edge + railGap());
      return { ...box, left, width: Math.round(box.left + box.width - left) };
    };
    const placed = placeColumn(at, r, b, favBox, { width: size.width, maxHeight: size.height });
    if (placed) return attach(fit(placed));
    // …NARROWER THAN A CHAT'S FLOOR (`PEEK_MIN_WIDTH`, which keeps a chat
    // from clipping): a list has no chat to clip, so it takes the room there
    // is (CodeRabbit on #2737), down to a row's worth.
    // Beside the rail's near edge, in the room the row leaves on that side
    // (platform/lib rail-side: the row's right part, for a rail on the left).
    const near = railNearEdge(r);
    const room = railOnLeft() ? b.left + b.width - near : near - b.left;
    const width = Math.min(size.width, room - PEEK_GAP - PEEK_INSET);
    const height = Math.min(size.height, b.height - 2 * PEEK_INSET);
    if (width < 160 || height < 72) return null;
    const top = Math.max(b.top + PEEK_INSET, Math.min(b.top + b.height - PEEK_INSET - height, at.top));
    const left = railOnLeft() ? near + PEEK_GAP : near - PEEK_GAP - width;
    return attach(fit({ left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) }));
  }, [intent, anchorOf, favBox]);
  const pressMore = (e: ReactMouseEvent<HTMLButtonElement>, key: string) => {
    hideHint();
    // The ring's own press (rail-pin-lib `ringClick`): its temp window closes
    // on it, anything else opens it temp.
    const own = intent.current === key;
    const click = ringClick({ mode: cardMode({ up: own, pinned: pinNow.current.pinned, held: false }), own });
    if (click === "close") {
      intent.dismiss();
      return;
    }
    if (click === "keep") return;
    intent.press(key);
    if (e.detail === 0) focusMoreSoon();
  };
  /** The keyboard into the list's first row, once it stands. */
  const focusMoreSoon = useCallback(
    () =>
      cardFocusSoon(MORE_LIST_ID, () => {
        const first = document.getElementById(MORE_LIST_ID)?.querySelector<HTMLElement>("[role='menuitem']");
        if (!first) return false;
        first.focus();
        // Done once it holds the keyboard: a retry would pull it back from
        // the row an ArrowDown reached in between.
        return document.activeElement === first;
      }),
    [],
  );
  /** A task's chat in the right panel, the panel opened when it is closed
   *  (`panel.openChat`). False when the panel cannot take it. The chat's
   *  place in the left tab comes with it (owner, 2026-12-07: "click from
   *  dropdown +9 one doesn't open the active tab"; `showPlaceTab`). */
  const openInPanel = (t: TaskPulseTask, row: Task | null): boolean => {
    // ONE COMPOSER PER DRAFT (D1692): a draft whose New task card stands is
    // the card's, from every door — a ring, a count-list row or the + menu's
    // rows, seated or not (Bugbot on #2992).
    if (row && isDraftTask(row) && !!card?.pop && card.door === t.key) return false;
    if (panel.open && panelShowsTask(panel.shows, t)) {
      showPlaceTab(t);
      return true;
    }
    return panel.openChat(t, row, () => showPlaceTab(t));
  };
  /** A row pressed: its chat in the right panel — beside a rail on the left
   *  its card first, as a ring's press opens it there (popup first; D1615,
   *  D1617: the row opened the panel, the one click on that rail that did).
   *  UNDER THE INBOX FLAG a row is a list ring's one click (D1684; owner,
   *  2026-12-14: "like the rail inbox items they should directly open single
   *  click"): its tab and its chat, no card — bar a pinned task (its window
   *  is raised), as the ring; a draft opens in the panel too, its words in
   *  the composer (D1692). */
  const pickMore = (key: string) => {
    const seat = baseSeats.find((s) => s.pulse.key === key);
    intent.dismiss();
    if (!seat) return;
    const pinned = pinOf(seat.pulse.key, { aWords, favKeys: favPinKeys }) !== null;
    pickSeat(seat, railOnLeft() && !(inbox && !pinned));
  };
  /** `cardFirst`: the count item's rows beside a rail on the left — tasks
   *  this rail SEATS, so there is a card to open. The + menu's rows
   *  (`menuTasks`) are every recent task, seated or not: theirs stays the
   *  panel on either side (CodeRabbit on #2873: a card-first pick of a task
   *  with no seat opened nothing). */
  const pickSeat = (seat: RailRow, cardFirst = false) => {
    const t = seat.pulse;
    const row = seat.row;
    hideHint();
    clearUnread(t);
    setLastChat(lastChatId(t));
    // A draft opens its New task card — bar one the panel holds (D1692,
    // rail-panel `panelTakesDraft`), when no card stands on it already.
    const cardDraft = !!row && isDraftTask(row) && (!panelTakesDraft(row) || (!!card?.pop && card.door === t.key));
    if (!cardFirst && !cardDraft && openInPanel(t, row)) return;
    const href = seatHref(seat);
    if (href) pressRing(t, href, 1);
  };
  // THE + MENU'S TASKS LIST (rail-menu-tasks; D1621): the recent tasks —
  // EVERY task the pulse knows, by status and then newest first (D1630: the
  // Tasks list's rank, the order the menu mixes its bots into), not only the open tabs' that
  // this rail seats — rowed as the count item's list rows them, a pick as a
  // pick there. On the left bar only: the menu there is the one that lists
  // them. ARCHIVED TASKS ARE NOT LISTED, as the rail seats none (they would
  // also take live tasks' places in the fifty).
  const menuSeats = (): RailRow[] =>
    rows
      .filter((t) => taskColumn(t) !== "archived")
      .sort(
        (a, b) =>
          menuRank(taskColumn(a)) - menuRank(taskColumn(b)) ||
          (b.happened_at || b.last_active || 0) - (a.happened_at || a.last_active || 0),
      )
      .slice(0, MENU_TASKS_MAX)
      .map((t) => ({ pulse: t, row: full.get(t.key) ?? null }));
  const menuTasks = useRef({ items: (): MoreListItem[] => [], pick: (_key: string) => {} });
  menuTasks.current = {
    items: () => menuSeats().map((st) => moreItem(st, panel.shows, (t) => dotCleared(marks.get(t.key), t))),
    // The row is looked up among EVERY task, not the fifty of this moment:
    // the list the press was made in is the menu's snapshot, and a row that
    // has since left the fifty is still the one pressed.
    pick: (key) => {
      const t = rows.find((r) => r.key === key);
      intent.dismiss();
      if (!t) return;
      const seat: RailRow = { pulse: t, row: full.get(t.key) ?? null };
      if (baseSeats.some((st) => st.pulse.key === key)) {
        pickSeat(seat);
        return;
      }
      // NO RING ON THIS RAIL (another page's task): its chat in the panel,
      // or — a task with no chat yet, which the panel cannot show — its own
      // page. Never `pressRing`: a card pinned on a ring this rail does not
      // draw shows nothing and quiets the rings' hover.
      hideHint();
      clearUnread(t);
      setLastChat(lastChatId(t));
      if (openInPanel(t, seat.row)) return;
      const href = seatHref(seat);
      if (href) void openChat(href);
    },
  };
  useEffect(() => {
    if (!plusPops) return;
    return offerRailMenuTasks({
      items: () => menuTasks.current.items(),
      pick: (key) => menuTasks.current.pick(key),
    });
  }, [plusPops]);
  /** ONE COUNT ITEM, in its section's last slot. */
  const moreOf = (section: RailSection, hidden: number) => {
    const key = moreKey(section);
    const open = peekKey === key;
    // Lit for the card of a task behind it too (beside a rail on the left
    // that card is this item's, `doorOf`): its press brings the list back.
    // Read from the hidden seats THIS render drew, not from the rings in the
    // page — a task that just slid behind the count still has its old ring
    // there until the commit (CodeRabbit on #2873). A hidden DRAFT's card is
    // the New task popover, not window A (`pressRing`): lit for that too,
    // with that card's own pin (Bugbot on #2873).
    const behind = (k: string | null | undefined) =>
      !!k && railOnLeft() && !!moreSeats.get(key)?.seats.some((s) => s.pulse.key === k);
    const holdsPeek = !open && behind(peekKey);
    const holdsPop = !open && !holdsPeek && !!card?.pop && behind(card.door);
    const holds = holdsPeek || holdsPop;
    const heldLook = holdsPop ? !!card?.pinned : (open || holds) && pinned;
    const words = moreWords(hidden, (moreSeats.get(key)?.bots ?? []).length > 0);
    return (
      <div key={`more:${section}`} role="listitem" className={`claude-rail-seat${section === "others" ? " is-off" : ""}`}>
        <button
          ref={(el) => {
            // A ring of window A: the card's anchor and cone (`anchorOf`,
            // `coneOf`) and the focus handed back on Escape.
            if (el) ringEls.current.set(key, el);
            else ringEls.current.delete(key);
          }}
          type="button"
          data-rail-more={section}
          className={"sidebar-rail-btn claude-rail-item claude-rail-chat claude-rail-more" + doorOpen(open || holds, heldLook)}
          // A ring's caption rule: its window is its caption; where window A
          // shows no hover (beside the open panel, another window pinned) it
          // says its name in the rings' row.
          {...doorHint(words, open || aHovers())}
          aria-label={words}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-keyshortcuts={railIntoKey()}
          {...(open ? { "aria-controls": MORE_LIST_ID } : {})}
          onClick={(e) => pressMore(e, key)}
          onContextMenu={(e) => openMoreMenu(key, e)}
          onPointerEnter={(e) => enterRing(key, e, intent)}
          onPointerLeave={() => intent.leaveRing("pointer")}
          onBlur={() => intent.leaveRing("focus")}
          onKeyDown={(e) => {
            if (e.key === railIntoKey()) {
              // A deliberate way in, as a ring's: shown and pressed.
              e.preventDefault();
              intent.showNow(key, true);
              focusMoreSoon();
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              intent.dismiss();
            }
          }}
        >
          <span className="claude-rail-more-count" aria-hidden="true">
            {moreLabel(hidden).replace(/\+$/, "")}
            {moreLabel(hidden).endsWith("+") ? <span className="claude-rail-more-plus">+</span> : null}
          </span>
        </button>
      </div>
    );
  };
  // THE RIGHT RAIL'S RIGHT-CLICK (owner, 2026-12-10: the left rail has its
  // menus — rail-menu-lib, PR #2815 — "the right rail has none"). One menu up
  // at a time, the app's right-click menu (`@platform/ui/ContextMenu`, the
  // left rail's: its look, its keyboard, shut on an outside press or Escape):
  //   * a task's ring — the list's and the favourites' — and its row in the
  //     count item's list: THE TASK'S ⋮ ROWS (`TaskContextMenu`, the hook the
  //     window head's ⋮ draws; rail-task-menu `railTaskMenu` hands both the
  //     same props) — "same menu on kebab and right-click";
  //   * the count item: its hidden tasks, read or archived together — the
  //     left rail canvas menu's own two rows (rail-menu-lib `railTasksRows`).
  // The doors, the bots' faces and the rail's blank keep the page's own: the
  // rail has no menu of theirs to show. A right-click opens, pins, swaps and
  // raises no window: it only lets go of a hover still waiting to open the
  // ring's card (`forget`) and, over the count item's list, holds that list
  // up while its menu stands (`intent.hold`).
  //
  // WHERE IT STANDS (owner, 2026-12-11: "follow the top bar menu: it opens
  // wherever the pointer is"): its TOP-RIGHT corner at the pointer — the rail
  // is the window's right edge, so it grows left and down — flipped up near
  // the bottom, kept on screen (ContextMenu `anchor="right"`, `flipUp`). A
  // ctrl-click is the same `contextmenu` event.
  // `kbd`: raised from the keyboard (`fromKeyboard`) — its first row takes
  // the focus.
  type RailMenu = { x: number; y: number; at: Element | null; seq: number; kbd: boolean } & (
    | { kind: "task"; seat: RailRow; inList: boolean }
    | { kind: "more"; key: string }
    // `retry`: what its Retry row sends, as known when it opened (D1699),
    // good only while the bot is still at `news`.
    | { kind: "bot"; id: string; news: number; retry: string | null }
  );
  /** How wide a task's menu may grow: window A's width (`railCardSize`),
   *  never past the room left of the pointer. Its head ellipsises. */
  const menuRoom = (x: number): number =>
    Math.max(220, Math.min(railCardSize(storedPeekSize()).width, railOnLeft() ? window.innerWidth - x - PEEK_GAP : x - PEEK_GAP));
  /** The corner at the pointer: top-right for the right rail (it grows
   *  left), top-left for a rail on the left (rail-side) — away from the
   *  window's edge. */
  const menuSide = (): "left" | "right" => (railOnLeft() ? "left" : "right");
  const menuSeq = useRef(0);
  const [railMenu, setRailMenuState] = useState<RailMenu | null>(null);
  const railMenuRef = useRef<RailMenu | null>(null);
  /** The one menu up, or none — a menu over the count item's list holds
   *  that list (window A) up while it stands, and lets it go with it. */
  const setRailMenu = useCallback(
    (next: RailMenu | null) => {
      const was = railMenuRef.current;
      const held = (m: RailMenu | null) => m?.kind === "task" && m.inList;
      if (held(next) && !held(was)) intent.hold(true);
      else if (held(was) && !held(next)) intent.hold(false);
      railMenuRef.current = next;
      setRailMenuState(next);
    },
    [intent],
  );
  const openTaskMenuAt = (seat: RailRow, x: number, y: number, at: Element, inList: boolean, kbd: boolean) => {
    hideHint();
    const t = seat.pulse;
    // What the rail already holds, so Archive and Delete are in the first
    // paint (Kebab `primeTaskMenu`).
    // Running by the same word the menu's props use (rail-task-menu
    // `railTaskMenu`: the task's column, in progress or queued).
    const column = taskColumn(t);
    primeTaskMenu(t.session_id, {
      archived: t.status === "archived",
      running: column === "in_progress" || column === "queued",
      taskId: t.task_id,
    });
    setRailMenu({ kind: "task", seat, x, y, at, seq: ++menuSeq.current, inList, kbd });
  };
  const openTaskMenu = (
    seat: RailRow,
    e: ReactMouseEvent<HTMLElement>,
    win: { forget: (key: string) => void },
  ) => {
    e.preventDefault();
    e.stopPropagation();
    win.forget(seat.pulse.key);
    openTaskMenuAt(seat, e.clientX, e.clientY, e.currentTarget, false, fromKeyboard(e));
  };
  const openMoreMenu = (key: string, e: ReactMouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    hideHint();
    intent.forget(key);
    setRailMenu({ kind: "more", key, x: e.clientX, y: e.clientY, at: e.currentTarget, seq: ++menuSeq.current, kbd: fromKeyboard(e) });
  };
  /** Menu `seq` is done: it goes, unless another took its place. */
  const closeRailMenu = useCallback(
    (seq: number) => {
      if (railMenuRef.current?.seq === seq) setRailMenu(null);
    },
    [setRailMenu],
  );
  // ONE STABLE CLOSE for the menu up (the rail re-renders on every pulse; a
  // fresh callback would re-bind the menu's document listeners each time).
  const shownSeq = railMenu?.seq ?? null;
  const closeShownMenu = useCallback(() => {
    if (shownSeq !== null) closeRailMenu(shownSeq);
  }, [shownSeq, closeRailMenu]);
  const railMenuNode = (() => {
    if (!railMenu) return null;
    if (railMenu.kind === "more") {
      const more = moreSeats.get(railMenu.key);
      const hidden = more?.seats ?? [];
      const seq = railMenu.seq;
      const items = railTasksRows({
        // The list's own "Mark all as read" (`readMore`): its tasks and its
        // bots, no others.
        onRead: () => {
          if (more) readMore(more);
        },
        // The left rail canvas menu's own Archive all (rail-menu-lib
        // `archiveAllTasks`), over the hidden tasks by key — never-run
        // scheduled ones included, as the folder archive includes them.
        onArchive: () => archiveAllTasks({ keys: hidden.map((st) => st.pulse.key).filter((k) => !!k) }),
      });
      return (
        <ContextMenu
          key={seq}
          x={railMenu.x}
          y={railMenu.y}
          anchor={menuSide()}
          flipUp
          anchorEl={railMenu.at}
          hintStop
          autoFocus={railMenu.kbd}
          items={items}
          onClose={closeShownMenu}
        />
      );
    }
    if (railMenu.kind === "bot") {
      const b = railBots.find((x) => x.id === railMenu.id);
      if (!b) return null;
      const name = b.name || b.id;
      const href = botHref(b.id);
      const subject = { id: b.id, name, face: (b.face ?? null) as FaceSubject["face"], status: b.status as FaceSubject["status"] };
      const items = botRingRows(b, {
        // The ring's own press: its card (window B), or the page where the
        // row has no room for one.
        onOpen: () => {
          if (botRingRoute({ noRoom: botNoRoom }) !== "card" && !botPinIds.includes(b.id)) void navigateUrl(href);
          // Its card already up: Open keeps it — the ring's own press would
          // shut a temp card (rail-pin-lib `ringClick`).
          else if (botKey === b.id && !hasBotPin(b.id)) hideHint();
          else pressBotRing(b.id, href);
        },
        onOpenPage: () => void navigateUrl(href),
      }, b.seq === railMenu.news ? railMenu.retry : null);
      // THE HEAD: the face's own hover row — its name — and its state.
      const header = (
        <div className="hint-row">
          <span className="claude-rail-bot-face" aria-hidden="true">
            <Face b={subject} />
          </span>
          <span className="hint-row-title">{name}</span>
          {botStatusWords(b.status) && <span className="hint-row-time">{botStatusWords(b.status)}</span>}
        </div>
      );
      return (
        <ContextMenu
          key={railMenu.seq}
          x={railMenu.x}
          y={railMenu.y}
          anchor={menuSide()}
          flipUp
          maxWidth={menuRoom(railMenu.x)}
          header={header}
          anchorEl={railMenu.at}
          hintStop
          autoFocus={railMenu.kbd}
          items={items}
          onClose={closeShownMenu}
        />
      );
    }
    // The task as the rail holds it now (its status moves while the menu
    // stands), else as it was at the right-click.
    const key = railMenu.seat.pulse.key;
    const seat = baseSeats.find((st) => st.pulse.key === key) ?? favs.find((st) => st.pulse.key === key) ?? railMenu.seat;
    const seq = railMenu.seq;
    const t = seat.pulse;
    // The ring's own read rule (`dotCleared`): its read mark stands until
    // the pulse agrees.
    const read = (x: TaskPulseTask) => dotCleared(marks.get(x.key), x);
    const unread = t.unread > 0 && !read(t);
    const facts = moreItem(seat, panel.shows, read);
    const menu = railTaskMenu(t, seat.row, {
      onFiled: () => refreshListing(),
      onOpenInTasks: (href) => void navigateUrl(href),
      // OPEN CHAT — the ring's own double-click's door, the chat into the
      // right panel — unless the panel shows it already.
      onOpenChat:
        panel.open && panelShowsTask(panel.shows, t)
          ? undefined
          : () => {
              clearUnread(t);
              setLastChat(lastChatId(t));
              openInPanel(t, seat.row);
            },
      star: { on: !!t.starred, onToggle: () => void starFromMenu(t.key, !t.starred, refreshListing) },
      // BOTH WAYS, ON SCREEN OR NOT (D1640): a chat on screen (the right
      // panel, a window holding it) reads its own news again, so until D1640
      // only "Mark as read" stood there; the hand-made unread mark is now
      // kept while its chat stays open (task-open-read `keepTaskUnread`).
      read: {
        unread,
        onToggle: () => {
          if (unread) {
            clearUnread(t);
            return;
          }
          // Its read mark goes with the ask: the dot comes back with the
          // pulse that says so.
          setMarks((m) => {
            if (!m.has(t.key)) return m;
            const next = new Map(m);
            next.delete(t.key);
            return next;
          });
          readFromMenu(t.key, true);
        },
      },
    });
    // THE HEAD: the task's own row, as its ring's hover row says it
    // (hints.ts `renderRowHint`, the same classes) — and its ring.
    const header = (
      <div className="hint-row">
        <StatusIcon {...facts.ring} quiet />
        {facts.place ? <span className="place-tag hint-row-place">{facts.place}</span> : null}
        <span className="hint-row-title">{facts.title}</span>
        {facts.count ? (
          <span className="hint-row-count">
            {facts.count}
            <CountIcon />
          </span>
        ) : null}
        {facts.when ? <span className="hint-row-time">{facts.when}</span> : null}
      </div>
    );
    return (
      <AgentProvider key={seq} backend={menu.backend}>
        <TaskContextMenu
          x={railMenu.x}
          y={railMenu.y}
          place={{ maxWidth: menuRoom(railMenu.x), anchor: menuSide() }}
          header={header}
          anchorEl={railMenu.at}
          hintStop
          autoFocus={railMenu.kbd}
          onDone={closeShownMenu}
          {...menu.props}
        />
      </AgentProvider>
    );
  })();

  // "MARK ALL AS READ" IS THE LIST'S OWN (D1640): what the count item stands
  // for, tasks and bots, and nothing the bar draws or the Tasks page holds.
  // A task by its ring's own read (`clearUnread`): hollow at once, the write
  // behind it.
  const readMore = (more: { seats: readonly RailRow[]; bots?: readonly BotPulseRow[] }) => {
    for (const st of more.seats) if (st.pulse.unread > 0) clearUnread(st.pulse);
    const ids = (more.bots ?? []).filter(botHasUnread).map((b) => b.id);
    if (ids.length > 0) markBotsRead(ids);
  };
  const moreUnread =
    !!shownMore &&
    (shownMore.seats.some((st) => st.pulse.unread > 0 && !dotCleared(marks.get(st.pulse.key), st.pulse)) ||
      (shownMore.bots ?? []).some(botHasUnread));
  const moreList = shownMore ? (
    <RailMoreList
      id={MORE_LIST_ID}
      label={moreWords(shownMore.hidden, (shownMore.bots ?? []).length > 0)}
      items={shownMore.seats.map((s) => moreItem(s, panel.shows, (t) => dotCleared(marks.get(t.key), t)))}
      bots={shownMore.bots ?? []}
      // A hidden bot's row is the left +'s: its page (no ring here for a card
      // to stand beside).
      onPickBot={(id) => {
        intent.dismiss();
        void navigateUrl(botHref(id));
      }}
      onReadAll={inbox && moreUnread ? () => readMore(shownMore) : undefined}
      placeOf={moreBox}
      onPick={pickMore}
      onPointerEnter={() => intent.enterCard()}
      onPointerLeave={() => intent.leaveCard()}
      onPressInside={(button) => {
        // A RIGHT-CLICK ON A ROW is its menu (`openTaskMenuAt`): no outside
        // press, and no press on the window either — a hover's list is not
        // made temp by it (owner, 2026-12-10).
        if (button === 2) {
          insidePress.current = true;
          viewPress.inside = true;
        } else onPressInside();
      }}
      onClose={dismissToRing}
      onRowMenu={(key, x, y, at, kbd) => {
        const seat = shownMore.seats.find((st) => st.pulse.key === key);
        if (seat?.pulse.session_id) openTaskMenuAt(seat, x, y, at, true, kbd);
      }}
    />
  ) : null;

  // ONE ACTIVE RING PER SECTION (header; rail-peek-lib `activeRing`). The
  // list's section is its rings (no outsider in the foot since 2026-11-06).
  // The list's active ring is the one scrolled into view (below).
  const listSection = baseSeats;
  const activeList = activeRing(
    listSection.map((s) => s.pulse.key),
    [
      pinned ? peekKey : null,
      lastPressed !== null ? listSection.find((s) => lastChatId(s.pulse) === lastPressed)?.pulse.key : null,
      activeSessionId ? listSection.find((s) => s.pulse.session_id === activeSessionId)?.pulse.key : null,
    ],
  );
  // SCROLL, NEVER POSITIONS (owner, 2026-11-05: "it is just moving scroll,
  // not moving positions"): a new place starts the list at its top; the
  // list's active ring — the last selected, the chat the panel gave back on
  // collapsing — is scrolled into the box when it stands outside it, to the
  // bottom edge when it is below (the 14th ring as the 10th row), the top
  // when above. Rings in view are left where they are.
  const placeWas = useRef(place);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (placeWas.current !== place) {
      placeWas.current = place;
      el.scrollTop = 0;
    }
    const ring = activeList ? ringEls.current.get(activeList) : null;
    if (ring && el.contains(ring)) {
      const r = ring.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      if (r.bottom > b.bottom) el.scrollTop += r.bottom - b.bottom + 2;
      else if (r.top < b.top) el.scrollTop -= b.top - r.top + 2;
    }
    measureEdges();
    // `anyRing`: a list that mounts after `activeList` was known (held for
    // the faces) still scrolls its active ring in.
  }, [place, activeList, measureEdges, anyRing]);

  // THE RING OF A PINNED WINDOW WEARS A BORDER (D1635; Akshil, 2026-12-13:
  // "remove the pin icon, from the window and from task ring as well … we
  // can have a border around the task to let user know this window is
  // pinned/dragged"): `PIN_RING` on the ring, face or door whose window the
  // reader PINNED — never a hover's or a temp card's (claude-rail.css
  // `.has-pin`). Until then a small pin glyph sat at the seat's corner.
  const pinRing = (on: boolean) => (on ? " has-pin" : "");
  // A DOOR'S CAPTION (owner, 2026-11-18: the rail's tooltips "consistent and
  // shown instantly like we have in tasks"): the app's instant hint beside
  // the door (platform/lib/hints, `data-hint-side`), as the rings have it —
  // not the browser's `title`, which came a second later in another style.
  // The rings' own rule for WHEN: a door whose hover brings its card up (or
  // whose card stands) says nothing — the card is the caption (an empty
  // hint is the opt-out).
  // …AND WITH A WINDOW OPEN, THE RINGS' OWN ROW (Akshil, 2026-11-23: "make
  // tooltip type in rail consistent to the task ring, when a window is
  // open"): where a ring says its row (`railQuiet`, hints.ts
  // `renderRowHint`), a door says its name in that same panel — and dims the
  // window its press would replace (`win`), or none for a door that replaces
  // no window (the expand button).
  // …AND ALWAYS THAT ROW, WINDOW OPEN OR NOT (Akshil, 2026-11-30: "fix
  // tooltip style for all non task things, make it similar to task tooltip
  // css, it should be consistent"): beside the open panel, and wherever a
  // door has no card to show, it said its name in the app's small tooltip
  // while the ring beside it said its row. One panel for every item now —
  // with the count items (`sectionCap`), the change it came with.
  const doorHint = (words: string, cardIsCaption: boolean, win: "a" | "b" | "none" = "a") => ({
    "data-hint": cardIsCaption ? "" : words,
    "data-hint-side": railOpensTo(),
    ...(!cardIsCaption
      ? { "data-hint-row": "", "data-hint-title": words, "data-hint-window": driven && win === "a" ? "none" : win }
      : {}),
  });

  // ONE RING, as the list draws it (and as the favourites' section does).
  const ringOf = ({ pulse: t, row, off }: RailRow, foot = false) => {
              // The live status is the pulse's (fresher than the listing).
              // …and the face too (`pulseFace`: the listing lags it).
              const merged = row ? { ...row, status: t.status, ...pulseFace(t) } : t;
              // Hollow since the press, until the pulse agrees (header).
              const unread = t.unread > 0 && !dotCleared(marks.get(t.key), t);
              const line = cardTitleLine(merged);
              const reply = row ? row.last_reply || "" : "";
              const label = line.text || t.title || "Chat";
              // A DRAFT'S DOOR is the New task card (`draftHref`, as the List's
              // row press); every other row's is the chat's (`taskHref`). A
              // pulse-only draft (the listing not held yet) has neither for a
              // moment: it still gets its ring, the press waits for the
              // listing.
              const draft = !!row && isDraftTask(row);
              // A DRAFT'S RING IN THE INBOX (D1692; owner: "draft rings should
              // open the item directly — tab on the left, chat panel on the
              // right"): a listed ring like any other — its click shows its
              // folder's tab and its new chat in the panel, the draft in the
              // composer (rail-panel `panelTakesDraft`); its hover says its
              // title. An old unsent-chat draft keeps its card.
              const panelDraft = inbox && !foot && panelTakesDraft(row);
              // A list draft's ring, with the nav doors: the popover's door
              // (`enterDraftDoor`), not window A's.
              const popDoor = !foot && draft && !!row && !panelDraft;
              const href = seatHref({ pulse: t, row });
              // No door, no ring (as before): a form-scheduled row with no
              // session, or a pulse-only draft the listing has not named yet.
              if (!href) return null;
              const words = draft ? "draft" : statusWords(unread ? t : { ...t, unread: 0 }, railRingFailed(row, t.status));
              const peeked = foot ? favHoverKey === t.key : peekKey === t.key;
              // ONE ACTIVE RING PER SECTION, no persistent wash on a
              // favourite, no hover card on the open favourite's ring in
              // either section (claude-rail-lib `ringMarks`).
              const wears = ringMarks({
                key: t.key,
                foot,
                peekKey,
                pinned,
                openFavKey,
                favHoverKey,
                botHeld: botUp !== null,
                // Window A held by the + popover or the Tasks card: the list's
                // rings say their title (`aHovers` shows them no card).
                windowAHeld:
                  (!!card?.pop && !!card.pinned && !card.held) ||
                  (tasksCard.up && tasksCard.pinned && !tasksCard.held) ||
                  (botsCard.up && botsCard.pinned && !botsCard.held),
              });
              // The rings' own captions step aside for the card: a hover
              // shows the card, and the card IS the caption. The exception
              // is a hover that shows nothing — another ring while a card is
              // pinned (owner, 2026-10-31: "show me the tooltip title so I
              // know what other chat it is at least"): that ring gets its
              // title back, the title alone.
              // …and the ring of the FAVOURITE whose own card is open in this
              // window (header) — in the foot, or still in the list a moment
              // after its star was pressed (`railOpenFav`): the hover is its
              // caption; so is every other favourite's ring while any favourite card is open.
              const favRing = wears.favRing;
              // FREE PINS: the ring of a PINNED task opens nothing on a hover
              // — its chat stands in its pinned window already (one chat, one
              // composer) — and says its title, the plain caption: its click
              // replaces no window, so no row and nothing dimmed.
              const pinnedRing = pinOf(t.key, { aWords, favKeys: favPinKeys }) !== null;
              // …AND WITH ANY WINDOW OPEN (`railQuiet`) no other ring previews:
              // it says its row, the title alone. Not the ring of the non-pin
              // that is open — its window is its caption, as ever.
              const ownOpen = foot ? favRing : pinned && peekKey === t.key;
              // …and beside the open panel every list ring says its title
              // only (`aHovers`): the panel is the window it drives.
              // …and under the inbox flag (D1661): a list ring's click
              // opens its tab and its chat, so its hover is its title too.
              const quietRing = (railQuiet && !ownOpen && !pinnedRing) || ((driven || inbox) && !foot);
              const titleOnly = wears.titleOnly || quietRing;
              const ringHovers = wears.hovers && !pinnedRing && !quietRing;
              // …BUT NOT THE RING OF THE WINDOW'S OWN OPEN TASK (Akshil,
              // 2026-11-17: "for window A, if we hover on the task that is
              // open we don't show this new header; for window B we show —
              // wrong, follow window A"): under the unified head the open
              // favourite's ring says nothing, like the list ring whose card
              // stands — its window is the caption. The other favourites'
              // rings keep their row.
              const captionless = !pinnedRing && (!titleOnly || (favRing));
              // THE RING'S WINDOW (owner, 2026-11-05: two sections, two
              // windows): a favourite's ring talks to window B's hover
              // (fav-peek-store `favHoverIntent`), a list ring to this
              // rail's card — neither ever moves the other.
              const win = foot ? favHoverIntent() : intent;
              // The list's item is a wrapper, the link is a link: `aria-haspopup`
              // and `aria-expanded` are not allowed on `listitem`, and a link
              // that opens a dialog is the shape they describe.
              return (
                <div key={t.key} role="listitem" className={`claude-rail-seat${off ? " is-off" : ""}`}>
                <a
                  ref={(el) => {
                    // THE LIST'S RINGS ANCHOR WINDOW A (header): a
                    // favourite's ring is window B's (FavouritePeek, on the
                    // rail's bottom edge) and must not claim the chat's
                    // anchor — the same chat stands in both sections
                    // (2026-11-05), and a star pressed in window A moved the
                    // card onto the new foot ring.
                    if (foot) return;
                    if (el) ringEls.current.set(t.key, el);
                    else ringEls.current.delete(t.key);
                  }}
                  href={href}
                  // Found again by key when a card shuts under the keyboard
                  // (fav-peek-store `focusRail`).
                  data-task-key={t.key}
                  // A blocked, unstarred favourite wears `.is-blocked`
                  // (rail-peek-lib `favLike`): the section's ring, no star.
                  className={[
                    "sidebar-rail-btn",
                    "claude-rail-chat",
                    ...wears.classes,
                    // A draft's ring whose New task popover stands: its window
                    // is open (2026-11-09), the list rings' own marks.
                    ...(popDoor && card?.pop && card.door === t.key
                      ? ["peeked", ...(card.pinned ? ["is-pinned"] : [])].filter((c) => !wears.classes.includes(c))
                      : []),
                    ...(foot && !t.starred ? ["is-blocked"] : []),
                    // The ring whose chat the workspace panel shows (WS-21) —
                    // a favourite's foot ring too: the look only, its card and
                    // pin keep their own rules. Driven or not (WS-41).
                    ...(panelShowsTask(panel.shows, t) && !wears.classes.includes("peeked") ? ["peeked"] : []),
                    // FREE PINS: the pin is the task's — every ring of a
                    // pinned task wears its border, in the list and in the
                    // favourites. (A draft's ring — never in the foot —
                    // wears its + card's.)
                    ...((!popDoor ? pinOf(t.key, { aWords, favKeys: favPinKeys }) !== null : popHeld && card?.door === t.key)
                      ? ["has-pin"]
                      : []),
                  ].join(" ")}
                  aria-label={`${label} — ${words}`}
                  // The list row's own caption (platform/lib/hints): the
                  // title's line, then the reply's — what the row clamps.
                  // While the card stands in for it, an EMPTY hint is the
                  // opt-out (hints.ts `hintOf`): the card is the caption.
                  data-hint={captionless && !noRoom ? "" : line.hint || label}
                  data-hint-title={line.hint || label}
                  // The row's own folder or canvas, said before its title
                  // (owner, 2026-11-30; hints.ts `renderRowHint`).
                  data-hint-place={t.web?.profile ? webPlaceName(t) : placeLabel(t)}
                  // A web chat's site, its own part of the pill (D1742).
                  data-hint-site={t.web?.profile ? (t.web.site ?? "") : ""}
                  data-hint-reply={titleOnly ? "" : reply}
                  // Beside the ring, not at the pointer (platform/lib/hints
                  // `placeBeside`): a 48px column at the window's edge.
                  data-hint-side={railOpensTo()}
                  // THE TASK'S NAME AND FACTS, NOT A TITLE TOOLTIP (Akshil,
                  // 2026-11-16: "when we hover we show a tooltip with the
                  // title of the task — instead show this as is"; hints.ts
                  // `renderRowHint`): a panel as wide as its own words
                  // (2026-11-18: "make it not the same width as the window"),
                  // holding the title whole, then the count and the time
                  // (2026-11-17:
                  // "strip the left part, that is status and task id, keep
                  // the time and count as is. And don't truncate it") —
                  // the title is `data-hint-title` above.
                  {...(!pinnedRing
                    ? {
                        "data-hint-row": "",
                        "data-hint-count": row && !draft && (row.message_count ?? 0) > 0 ? String(row.message_count) : "",
                        "data-hint-when": draft
                          ? ""
                          : row
                            ? taskWhen(merged as Task).text
                            : relativeWhen(t.happened_at || t.last_active || 0),
                        // The window this ring opens: the one the scrim dims
                        // while the row is up (tasks.css), never the other.
                        // Beside the open panel a list ring replaces no
                        // window: its click drives the panel (WS-41).
                        "data-hint-window": foot ? "b" : driven ? "none" : "a",
                      }
                    : {})}
                  {...(popDoor
                    ? {
                        "aria-haspopup": "dialog" as const,
                        "aria-expanded": !!card?.pop && card.door === t.key,
                      }
                    : ringHovers
                    ? {
                        "aria-haspopup": "dialog" as const,
                        "aria-expanded": peeked,
                        "aria-keyshortcuts": railIntoKey(),
                        ...(peeked ? { "aria-controls": foot ? FAV_PEEK_ID : PEEK_ID } : {}),
                        onKeyDown: foot ? onFavRingKey(t, href) : onRingKey(t.key),
                      }
                    : !foot && wears.hovers && !driven
                      ? {
                          // FREE PINS: a list ring that previews nothing — a
                          // window is open (`railQuiet`), or its own task is
                          // pinned — keeps the keyboard's way in (CodeRabbit
                          // on #2349): ArrowLeft opens it as a press would,
                          // or raises its pinned window (`onRingKey`).
                          "aria-keyshortcuts": railIntoKey(),
                          onKeyDown: onRingKey(t.key),
                        }
                    : favRing
                      ? {
                          // The open favourite's ring: its card is the
                          // shell's (FavouritePeek), a dialog of its own.
                          "aria-haspopup": "dialog" as const,
                          "aria-expanded": true,
                          "aria-controls": FAV_PEEK_ID,
                        }
                      : foot
                        ? {
                            // A SILENCED favourite's ring — another favourite's
                            // card, or a bot's, holds window B — hovers nothing,
                            // but the keyboard still takes the window
                            // (CodeRabbit on #2154): ArrowLeft opens this
                            // favourite there, as a press would.
                            "aria-keyshortcuts": railIntoKey(),
                            onKeyDown: onFavRingKey(t, href),
                          }
                        : {})}
                  {...(popDoor && row && href
                    ? {
                        onPointerEnter: (e: ReactPointerEvent<HTMLAnchorElement>) => enterDraftDoor(row, href, e),
                        onPointerLeave: () => {
                          plusIntent.leavePlus();
                          win.leaveRing("pointer");
                        },
                        onBlur: () => win.leaveRing("focus"),
                      }
                    : {
                        // The open favourite's ring opens no hover card, but
                        // a leave is always heard: the intent must not think
                        // the pointer still rests on a ring it left.
                        ...(!ringHovers
                          ? {}
                          : {
                              onPointerEnter: (e: ReactPointerEvent<HTMLAnchorElement>) =>
                                enterRing(t.key, e, win),
                              // A focus HANDED here (a card shutting
                              // under the keyboard, fav-peek-store
                              // `focusRail`) opens no card.
                              onFocus: (e: ReactFocusEvent<HTMLAnchorElement>) => {
                                if (takeQuietFocus(e.currentTarget)) win.quietFocus(t.key);
                                // A Tab onto window A's ring is its hover
                                // (`aHovers`): nothing over another pinned
                                // window A card.
                                else if (win !== intent || aHovers()) win.enterRing(t.key, "focus");
                              },
                            }),
                        onPointerLeave: () => win.leaveRing("pointer"),
                        onBlur: () => win.leaveRing("focus"),
                      })}
                  // ITS RIGHT-CLICK: the task's ⋮ rows at the pointer
                  // (`openTaskMenu`) — a ring whose window head has a ⋮ (a
                  // chat with a session), list and favourites alike.
                  {...(t.session_id ? { onContextMenu: (e: ReactMouseEvent<HTMLElement>) => openTaskMenu({ pulse: t, row }, e, win) } : {})}
                  onClick={(e) => {
                    // ⌘-CLICK IS THE PLAIN CLICK (owner, 2026-12-07: "plain
                    // and cmd + click no different"); any other modifier is
                    // the link's own.
                    // Outside a workspace a ⌘-click stays the link's own.
                    const cmd = isNewTabModClick(e, isMac) && !!topWorkspaceHost();
                    if (!cmd && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)) return;
                    e.preventDefault();
                    // Opened, by either door below: read (header), and the
                    // last ring pressed (header) — the favourites' own mark
                    // for a ring in their section, the list's otherwise.
                    clearUnread(t);
                    if (foot || favRing) setLastFav(lastChatId(t));
                    else setLastChat(lastChatId(t));
                    // A DOUBLE-CLICK OPENS THE EXPANDED SIDEBAR (owner,
                    // 2026-12-10, as a row's double-click on the Tasks page):
                    // its first click opened the ring's card; the second —
                    // the OS's own double-click threshold, the click's
                    // `detail` — takes the chat into the right panel and the
                    // card goes, where it would otherwise close it. Not a
                    // draft (no chat) and not a pinned task (its chat stands
                    // in its pinned window: one chat, one composer).
                    if (e.detail >= 2 && !draft && !pinnedRing) {
                      hideHint();
                      if (!openInPanel(t, row ?? null)) return;
                      // Only this ring's own card: another window A (the
                      // count item's list, another ring's card) stays.
                      if (intent.current === t.key) intent.dismiss();
                      if (favOpen() === t.key) clearFavOpen(t.key);
                      dismissFavHover();
                      return;
                    }
                    // ONE CLICK OPENS THE TAB AND THE CHAT (D1661; owner,
                    // 2026-12-14: "one click on them should directly open
                    // left side tab and right side chat as well. both should
                    // open on single click"): under the inbox flag a list
                    // ring's click is the double-click's door above — the
                    // task's place in the left tab, its chat in the right
                    // panel, the panel opened when it is closed. Not a draft
                    // (its New task card) nor a pinned task (its window is
                    // raised): `pressRing` below keeps those, and a chat the
                    // panel cannot take.
                    // A draft too (D1692): the panel's new chat on its
                    // target holds it — unless its New task card is up on
                    // it, which the press below shuts (one composer).
                    const cardOnIt = !!card?.pop && card.door === t.key;
                    if (inbox && !foot && (!draft || (panelDraft && !cardOnIt)) && !pinnedRing) {
                      hideHint();
                      if (openInPanel(t, row ?? null)) {
                        intent.dismiss();
                        dismissFavHover();
                        return;
                      }
                    }
                    // A FAVOURITE'S PRESS — its ring in the section, the
                    // only ring it has — opens the shell's favourite card in
                    // this window (header), not this rail's, and lets this
                    // rail's hover card go. NEVER `pressRing` for it: a
                    // favourite's press never pins this rail's card (claude-
                    // rail-lib `ringMarks`). The open favourite's ring — the
                    // foot's, or the list's a moment after its star — has its
                    // card up already: nothing more to open.
                    // WHATEVER THE PANEL SHOWS (owner, 2026-11-05: "if the
                    // expanded sidebar is open with a fav task, we don't
                    // open and focus the expanded sidebar"): the press
                    // opens window B, the chat in both if need be.
                    if (foot) {
                      hideHint();
                      // The hover (window B) becomes the open card, or goes.
                      dismissFavHover();
                      // ANY press — pointer or keyboard — lands in the
                      // favourite card's composer once it stands (fav-peek-
                      // store; Akshil, 2026-11-07: "when I click to open the
                      // window in normal tasks it focuses the input, but for
                      // fav tasks it doesn't"), the list card's own rule.
                      // A TOGGLE (owner, 2026-11-06): the open favourite's
                      // own ring closes its card; any other opens it (asking
                      // for the card's keyboard then — never for a close, or
                      // the wish would outlive it).
                      // WITH THE PIN (rail-pin-lib `ringClick`): the ring of
                      // a TEMP favourite card closes it (owner, 2026-11-19),
                      // a pinned one does nothing, anything else opens it
                      // temp.
                      // FREE PINS: a pinned task's ring raises its pinned
                      // window, first.
                      if (raisePinOf(t.key)) return;
                      const act = ringClick({
                        mode: favRing ? (hasFavPin(t.key) ? "pinned" : "temp") : "closed",
                        own: favRing,
                      });
                      if (act === "close") {
                        clearFavOpen(t.key);
                        return;
                      }
                      if (act === "keep") return;
                      requestFavFocus(t.key);
                      openFavourite(t, href);
                      return;
                    }
                    // DRIVING THE WORKSPACE'S PANEL (WS-21) a list ring's
                    // click is its chat there; a hover card of it goes. A
                    // draft keeps its New task card (pressRing).
                    // …and its place in the left tab with it (owner,
                    // 2026-12-07: "if the sidebar is expanded then the task
                    // item click directly opens the left tab + claude chat";
                    // `showPlaceTab`). A favourite's press keeps window B.
                    if (drive && !draft) {
                      hideHint();
                      intent.dismiss();
                      // Once the panel takes the chat — a row it cannot
                      // show goes to window A below, and the tab stays.
                      // The left tab first, then the chat (owner,
                      // 2026-12-07: "left panel should change first").
                      if (panelShowsTask(drive.shows, t)) {
                        showPlaceTab(t);
                        return;
                      }
                      if (drive.openChat(t, row ?? null, () => showPlaceTab(t))) return;
                    }
                    pressRing(t, href, e.detail);
                  }}
                >
                  <>
                  <StatusIcon
                    // The ring's facts (`ringFacts`), the count item's list's
                    // rows' too.
                    {...ringFacts({ pulse: t, row }, unread)}
                    // With the card on, the ring's own native `title` tooltip
                    // ("Done", "Draft") would float over the card a second
                    // later; "" is no tooltip. The link's aria-label still
                    // names the chat and its state. …and over the link's
                    // instant caption, where the hover shows that instead
                    // (owner, 2026-11-18: one tooltip, instant): `quiet`.
                    {...(captionless ? { label: "" } : { quiet: true })}
                  />
                  </>
                </a>
                </div>
              );
  };

  // THE CARD, DRAWN BY THE SHELL'S HOST when one stands (plus-card-store):
  // this rail publishes how — its anchor, placement and doors — on every
  // render, and draws it itself only with no host (a rail rendered alone).
  const hosted = usePlusHosted();
  // …and where window A floats: a drag or a dock re-places the card.
  const popPlaceKey = useMemo(() => ({ favBox, at: popMove.pos }), [favBox, popMove.pos]);
  // THE + CARD'S PIN PRESS — its pin icon's, and its head drag's (useCardMove
  // `dragPins`).
  plusPinRef.current = () => {
    // FREE PINS: a pinned card's seat is its × — it closes
    // (the chassis' way: its draft autosave, its fade).
    if (cardRef.current?.pop && cardRef.current.held) {
      setCardCloseSignal((n) => n + 1);
      return;
    }
    plusIntent.pinInside();
    // FREE PINS: the pin's press freezes the card where it stands, and its
    // word joins section A's pins at once — every other pin stays (many
    // pins, 2026-11-24).
    if (cardRef.current?.pop && !cardRef.current.held) {
      freezeFromDock("a", PLUS_PIN);
      addAPin(PLUS_PIN);
    }
    setCard((c) => (c?.pop ? { ...c, held: !c.held } : c));
  };
  const renderCard = (card: Card) => (
        <NewJobModal
        // Keyed on the press: the card reads its props in `useState`
        // initialisers, so every opening must be a fresh mount
        // (Scheduled.tsx `openSeq`).
        key={card.seq}
        initialTime={card.time ?? null}
        // The draft's own record, when a draft row opened it (`Card.draft`).
        initialDraft={card.draft ?? null}
        chatKey={card.chatKey ?? ""}
        // SCOPED TO THE PLACE — the clone or the selected node's file in
        // it, the app folder, the explorer's folder or file — the app
        // page's Tasks tab's way (Scheduled.tsx `lockTarget`): a task
        // made from a page is a task about that page, so the path is
        // stated, not asked (the + is held until the page can say it).
        initialTarget={card.target}
        lockTarget={card.target !== null}
        // …and on a canvas SAID as the canvas and the node, not as that
        // path (Akshil, 2026-10-30): the card's read-only WHERE pill. The
        // canvas and node as they were at the press, the same snapshot as
        // the target.
        {...(card.where ? { lockedWhere: card.where } : {})}
        // From the List, not the calendar: a task typed here is one to run
        // now, and the when-row folds into More options.
        planning={!!card.time}
        permissionModes={card.modes}
        recentTargets={card.recents}
        // Closed without creating: the card may have left a DRAFT behind,
        // which the pulse never carries — re-read so its ring shows now.
        onClose={() => {
          setCard(null);
          // The card's own close (not a rail going under it): a pinned +
          // lets the window's mark go.
          if (card.pop && card.held) dropAPin(PLUS_PIN);
          if (card.pop) plusIntent.closed();
          // A preview nobody touched left nothing behind: the reader's
          // first act inside it pins it (plus-pop-lib.ts).
          if (!card.pop || card.pinned) refreshListing();
        }}
        // "Something changed, re-read": the pulse will move the new row
        // onto the rail; the listing is re-read now so its caption and
        // rank are not 600ms behind its ring.
        onCreated={() => refreshListing()}
        // The landing card's chat lists (Recent chats, Pages, Snapshots):
        // a row goes through the rail's one door, as a ring's press does.
        onOpenChat={(href) => openChatRef.current(href)}
        // A draft row in its lists: the draft's own popover door, the
        // ring's press (`openDraftCard`) — the pressed draft fills this
        // window, as it fills the chat landing's box.
        onOpenDraft={(row) => {
          const href = draftHref(row) ?? taskHref(row);
          if (href) openDraftCard(row, href);
        }}
        // CREATE KEEPS THE CARD: a fresh mount (new `seq`, no draft) opening
        // on the new task's chat, so Back is an empty landing.
        initialChatEntry={card.chatEntry ?? null}
        initialChatSeed={card.chatSeed ?? null}
        // THE PIN (rail-pin-lib): the popover's heads, landing and chat
        // alike. A press on it is a press inside
        // first (a preview pins, Modal `onPin`), then the toggle.
        {...(card.pop
          ? {
              pinNode: (
                <RailPinButton pinned={!!card.held} onToggle={() => plusPinRef.current()} />
              ),
            }
          : {})}
        onCreatedChat={(entryId, seed) =>
          setCard((c) => (c ? { ...c, seq: Date.now(), draft: null, chatKey: "", time: null, chatEntry: entryId, chatSeed: seed } : c))}
        // The +'s card: the same card as a popover
        // beside the rail (`Card.pop`), top-level with the +, left of the
        // rail's edge; a hover's preview until a press pins it (`pinned`).
        {...(card.pop
          ? {
              popover: {
                anchor: popAnchor,
                // WINDOW A'S SIZE (owner, 2026-11-07): the remembered
                // `canvasRailPeek`, else 420×640 — clamped inside the window
                // by the chassis, the form scrolling inside it.
                size: (popMove.floating ? popMove.size() : null) ?? railCardSize(getUiLayout().canvasRailPeek ?? null),
                // …AND RESIZED LIKE IT (`savePopSize`): the grips on a
                // pinned card only — a hover's preview is not a thing to
                // drag. WITH THE PIN (design.md row 21): hover, temp and
                // pinned alike, a grip's press a press inside.
                resize: popMove.floating
                  ? {
                      // FLOATING (rail-move-lib `floatResize`): inside
                      // the viewport, the right edge and corners too,
                      // with the held edge's magnet to window B's card
                      // and the app window (`snapResize`; owner,
                      // 2026-11-18); a left or top grip moves window
                      // A's position.
                      minWidth: PEEK_MIN_WIDTH,
                      minHeight: PEEK_MIN_HEIGHT,
                      maxWidth: PEEK_MAX_WIDTH,
                      grips: FLOAT_GRIPS,
                      drag: (edge, start, dx, dy) => {
                        const view = viewportOf(window);
                        const lim = { minWidth: PEEK_MIN_WIDTH, minHeight: PEEK_MIN_HEIGHT, maxWidth: PEEK_MAX_WIDTH };
                        const pulled = snapResize(
                          edge,
                          dx,
                          dy,
                          (x, y) => floatResize(edge, start, x, y, view, lim),
                          magnetBox("b", true, { self: popMove.key, box: start }),
                          view,
                        );
                        if (!popGuides.current) setRailResizing(true);
                        popGuides.current = true;
                        setSnapGuides(pulled.x, pulled.y);
                        return pulled.box;
                      },
                      onDragEnd: clearPopGuides,
                      onResize: (size, changed, box) => {
                        // A FREE PIN'S RESIZE IS THE PIN'S ALONE: the
                        // window's frozen box, never the shared size.
                        popMove.commitBox({ left: box.left, top: box.top, width: size.width, height: size.height });
                      },
                    }
                  : {
                  minWidth: PEEK_MIN_WIDTH,
                  minHeight: PEEK_MIN_HEIGHT,
                  maxWidth: PEEK_MAX_WIDTH,
                  // Never over window B's card under it (RailPeek's
                  // floor, rail-peek-lib `bottomClear`).
                  maxBottom: (box) => bottomClear(box, favBox),
                  // …and inside the workspace row (RailPeek's own
                  // bounds), never over the sidebar or the header.
                  bounds: () => rowOf(railRef.current)?.getBoundingClientRect() ?? null,
                  onResize: savePopSize,
                  // WITH THE PIN (window B's card may float): the
                  // chassis' own drag (`popoverDrag`, the floor and
                  // the row as above) with the held edge's magnet
                  // on either axis (rail-move-lib `snapResize`) —
                  // the width magnet is its left↔left case. Window
                  // B never moves for window A's card, so its box
                  // is read as it stands.
                  // The docked card's grips on the rail's side (rail-move-lib
                  // `dockGrips`): never one on the edge against the rail.
                  grips: dockGrips(),
                  drag: (edge, start, dx, dy) => {
                    if (!isDockEdge(edge)) return start;
                    // The grip as the docked rule names it (`dockEdge`); the
                    // magnet keeps its on-screen name.
                    const dock = dockEdge(edge);
                    const view = viewportOf(window);
                    const lim = { minWidth: PEEK_MIN_WIDTH, minHeight: PEEK_MIN_HEIGHT, maxWidth: PEEK_MAX_WIDTH };
                    const row = rowOf(railRef.current)?.getBoundingClientRect();
                    const floor = bottomClear(start, favBox);
                    const pulled = snapResize(
                      edge,
                      dx,
                      dy,
                      (x, y) => popoverDrag(dock, start, x, y, view, lim, floor, row ?? undefined),
                      magnetBox("b", false),
                      view,
                    );
                    if (!popGuides.current) setRailResizing(true);
                  popGuides.current = true;
                    setSnapGuides(pulled.x, pulled.y);
                    return pulled.box;
                  },
                  onDragEnd: clearPopGuides,
                },
                // The head moves the card while pinned (`popMove`).
                move: {
                  className: popMove.className,
                  onPointerDown: popMove.onPointerDown,
                  // A free pin stands in the pins' own stacking.
                  zIndex: popMove.z,
                },
                ...(card.door && card.door !== PLUS_DOOR ? { anchorBox: draftCardBox } : {}),
                place: popPlace,
                // Window A's box, for window B's grips to snap to — not
                // while it floats (window B then places itself alone) —
                // and its live box for window B's head drag, docked or
                // floating (rail-move-store).
                onBox: popMove.floating
                  ? publishPlusPinBox
                  : card.pinned
                    ? publishPlusDockPush
                    : publishPlusDockQuiet,
                // Per rail (a hop re-places the card beside the new rail).
                placeKey: popPlaceKey,
                // The row reshaping (the sidebar collapsing) re-places it.
                watch: () => rowOf(railRef.current),
                beside: railRef,
                closeSignal: cardCloseSignal,
                pinned: !!card.pinned,
                // Escape's one rule: a temp card closes on it, a pinned
                // (held) one stays.
                ...(!card.held ? { tempEscape: true } : {}),
                onPin: () => plusIntent.pinInside(),
                onPressInside: () => {
                  plusPress.inside = true;
                  viewPress.inside = true;
                  popMove.notePress();
                },
                onPointerEnter: () => plusIntent.enterCard(),
                onPointerLeave: () => plusIntent.leaveCard(),
              },
            }
          : {})}
      />
  );
  const railToken = useRef({});
  useLayoutEffect(() => {
    if (hosted) publishPlusRender(railToken.current, renderCard as (c: unknown) => ReactNode);
  });
  const hostedRef = useRef(hosted);
  hostedRef.current = hosted;
  useEffect(() => {
    const id = railToken.current;
    return () => {
      withdrawPlusRender(id);
      // NO HOST (an embedded view): the card was this rail's to draw, and
      // goes with it — the next rail would remount it from its first seed and
      // a second draft would follow (CodeRabbit on #2220). Its own unmount
      // flushes the words to its draft, as any close does.
      if (!hostedRef.current) setCard(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* THE LIST'S CHAT CARD — AND, WITH FREE PINS, ITS SLOTS
          (rail-slots-store "THE SLOTS OF A CHAT WINDOW"): the free slot is
          the card as it always was, on the machine's seat; every other one
          shows one of the section's pinned tasks (`aPins`), frozen where its
          pin left it. The pin's press hands the free slot the pin — same
          card, same chat, no remount — and a fresh free slot is made.
     WITH FREE PINS THE SHELL DRAWS THEM (rail-list-host-store, ListCardHost):
     this rail builds the elements and hands them over, so a page hop — this
     rail going, the next one coming — never remounts a pinned list task. */
  const listPin: ListPinCtx = {
    seatOf: pinSeatOf,
    railEl: railRef.current,
    place,
    here: hereOf,
    pageRoot: root,
    onReload: refreshListing,
    openChat,
  };
  const freeCard = (slot: Slot): RailPeekProps => ({
          id: PEEK_ID,
          shown: freeSeat,
          kept: freeKept,
          anchorOf,
          coneOf,
          railEl: railRef.current,
          place,
          onReload: refreshListing,
          onPointerEnter: () => intent.enterCard(),
          onPointerLeave: () => intent.leaveCard(),
          onCone: (inside) => (inside ? intent.enterCone() : intent.leaveCone()),
          onPressInside,
          onHold: (on) => intent.hold(on),
          onDismiss: () => {
            // Let go by its own Open (a hand-off): the window's mark goes
            // now — the hop may unmount this rail before it renders again.
            // FREE PINS: this card is the non-pin — a task the mark names is
            // a pinned window's, and this card's door lets nothing of it go.
            dismissToRing();
          },
          onNoRoom,
          onOpenChat: openChat,
          here: hereOf,
          pageRoot: root,
          onChipLeave,
          held: false,
          onHeld: pinNoop,
          onStarred,
          avoid: favBox,
          oneSize: true,
          pinned,
          onPin: () => {
            const key = intent.current;
            if (!key) return;
            intent.press(key);
            if (seats.find((s) => s.pulse.key === key)?.pulse.session_id) focusComposerSoon(key);
          },
          pinCtl: {
            pinned: false,
            onToggle: () => {
              const key = intent.current;
              if (!key) return;
              // FREE PINS (rail-slots-lib): the pin's press freezes the card
              // where it stands, and this slot TAKES THE PIN
              // (rail-slots-store) — this card, as it is, becomes one more of
              // the section's pinned windows (every other pin stays: many
              // pins, 2026-11-24); the machine's card, the non-pin, is a
              // fresh slot's from here on and is put down.
              const word = aPinWord({ kind: "task", key });
              freezeFromDock("a", word);
              pinSlot("a", slot.id, key);
              addAPin(word);
              intent.dismiss();
            },
          },
  });
  const listCards = aSlots.map((slot) => {
    const isFree = slot.pin === null;
    return {
      id: slot.id,
      pin: isFree ? null : slot.pin,
      node:
        !isFree || freeKept.length > 0 ? (
          <ListSlotCard key={slot.id} slot={slot} free={isFree ? freeCard(slot) : null} freeRef={peekRef} pin={listPin} />
        ) : null,
    };
  });
  const listHosted = useListHosted();
  useLayoutEffect(() => {
    if (!listHosted) return;
    publishListCards(railToken.current, listCards);
  });
  useLayoutEffect(() => {
    if (!listHosted) return;
    const token = railToken.current;
    return () => withdrawListCards(token);
  }, [listHosted]);

  // THE PANEL'S CHAT RING AS ITS TAB (RailPanelTab; owner, 2026-12-07): the
  // chat the OPEN side panel shows — the list's ring, else the favourite's.
  const panelTabKey = drive
    ? ([...baseSeats.map((s) => s.pulse), ...favs.map((s) => s.pulse)].find((t) => panelShowsTask(drive.shows, t))?.key ?? null)
    : null;
  const column = (
    <aside
      ref={railNode}
      // The row hint stands against the rail's edge, where its windows do
      // (platform/lib/hints `rowEdge`).
      data-hint-edge=""
      className={
        "claude-rail" +
        (favs.length + bots.length > 0 ? " has-favs" : "") +
        " is-scroll has-nav"
      }
      aria-label="Claude"
      onPointerMove={(e) => {
        lastPointer.current = { x: e.clientX, y: e.clientY };
      }}
      // Off the rail, no resting place on it (`ringsMoved`).
      onPointerLeave={() => {
        lastPointer.current = null;
      }}
    >
      {/* THE PANEL'S TAB (RailPanelTab): first among the rail's children, so
          the ring paints over it. */}
      <RailPanelTab rail={railEl} ringKey={panelTabKey} />
      {/* …and the count item's, while its list stands against the rail
          (`moreBox`): in the list's own ground. None on the left bar, where
          the list stands off the bar in its own edges (D1645). */}
      {!railOnLeft() && (
        <RailPanelTab
          rail={railEl}
          ringKey={shownMore ? peekKey : null}
          selector={shownMore ? `[data-rail-more="${shownMore.section}"]` : undefined}
          fill="var(--bg)"
        />
      )}
      {/* THE NAV DOORS' TOP: the + alone (owner, 2026-12-07: "remove the
          expand sidebar icon, instead first icon will be +") — and, on the
          left bar, Bots and Tasks over it, each with its window A card
          (`navDoor`; D1620). */}
      <div className="claude-rail-nav">
        {navTop}
        {navDoorMenu && (
          <ContextMenu
            key={navDoorMenu.door + "@" + navDoorMenu.x + "," + navDoorMenu.y}
            x={navDoorMenu.x}
            y={navDoorMenu.y}
            flipUp
            autoFocus={navDoorMenu.kbd}
            items={railDoorRows(
              navDoorMenu.door === "tasks"
                ? { onOpen: () => openNavPage("/tasks"), onRead: markAllTasksRead }
                : { onOpen: () => openNavPage("/bots"), onRead: markAllBotsRead },
            )}
            onClose={() => setNavDoorMenu(null)}
          />
        )}
        {/* NO NEW TASK DOOR ON THE LEFT BAR (D1624; Akshil, 2026-12-12: "we
            remove the new chat/task pen square icon"): a new task there is
            the + menu's "New task in …" and the tab bar's own button, both
            the panel's new chat. A draft's ring still opens its card. */}
        {!plusPops && (
          <button
            ref={plusRef}
            type="button"
            data-rail-door="plus"
            // NO WINDOW A ON THE + (owner, 2026-12-07: "the plus will not have
            // window a, it will directly expand sidebar in the claude chat
            // empty state"): no hover card, no popover — its press opens the
            // panel on the active tab's Claude home (`openHome`), lit while
            // the panel shows that home.
            // …BUT BESIDE A RAIL ON THE LEFT IT IS WINDOW A'S DOOR (`plusPops`;
            // D1615; Akshil, 2026-12-11: "even the new chat … will be open in window,
            // a popup first"): the panel stands across the window there, so
            // the + opens the New task card beside itself as every ring opens
            // its card — a hover previews it, a press holds it (plus-pop-lib) —
            // and its DOUBLE-CLICK is the panel's Claude home, as a ring's is
            // its chat there. Lit while its card stands, else while the panel
            // shows that home (rail-panel.ts `doorLook`).
            className={
              "sidebar-rail-btn claude-rail-item" +
              (plusPops
                ? doorLook({ driven: false, shown: panelDoor("home"), card: doorOpen(plusUp, plusUp && !!card?.pinned) })
                : driveDoor("home")
                  ? " is-open"
                  : "") +
              pinRing(popHeld && card?.door === PLUS_DOOR)
            }
            // Its card is its caption where a hover shows one (a ring's rule).
            {...doorHint(plusLabel, plusPops && (plusUp || aHovers()))}
            aria-label={plusLabel}
            aria-busy={waiting !== null || undefined}
            disabled={waiting !== null}
            {...(plusPops
              ? {
                  onPointerEnter: enterPlusDoor,
                  onPointerLeave: () => plusIntent.leavePlus(),
                }
              : {})}
            onClick={(e) => {
              hideHint();
              // POPUP FIRST (above): the card, by the door's own click rule
              // (`pressPopDoor`). An Enter or Space is a click with no count.
              if (plusPops && e.detail < 2) {
                pressPopDoor(PLUS_DOOR);
                return;
              }
              // The panel's home: the plain press, or the second click of a
              // double-click beside a rail on the left — whose first click's
              // card may still be on its way (`cancelPress`).
              if (plusPops) {
                plusIntent.cancelPress();
                // The hold that card was to open with goes too (`pendingHeld`):
                // left standing, the door's next press would open it pinned.
                pendingHeld.current = null;
              } else plusIntent.cancelPreview();
              // A held (pinned) New task or draft card stays up, as on any
              // other door's press; a hover or temp one goes, unless it is
              // mid-Create (`shutPop`; Bugbot on #2757).
              if (!popIsPin()) shutPop();
              panel.openHome();
            }}
          >
            <SquarePen size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="sidebar-rail-items">
        {/* THE LIST IS ON ITS WAY (owner, 2026-12-10: "for tasks page we have
            ghost loader, for right rail"): until the first listing lands the
            rail drew nothing and its rings popped in. Ghost rings stand in
            their seats, the shell's own `.skel-bar` shimmer, as the Tasks
            page's ghost does (TasksSkeleton). A failed read shows none. */}
        {!anyRing && listLoading && (
          <div className="claude-rail-chats claude-rail-ghosts" role="status" aria-busy="true" aria-label="Loading chats">
            {ghostSeats("ring")}
          </div>
        )}
        {anyRing && (
          <div
            ref={listRef}
            className="claude-rail-chats"
            role="list"
            aria-label={inbox ? "Tasks of the open tabs, and unread tasks and bots" : `Chats on ${node ? name : scope}`}
            // CAPPED IN HEIGHT, then it scrolls (claude-rail.css `.is-scroll`);
            // the fades at its edges say there is more above / below
            // (`listEdges`).
            style={
              {
                // A capped list is as tall as its two sections at their
                // fullest (`SECTION_SLOTS_MAX` each, the hairline's row).
                "--list-rows": SECTION_SLOTS_MAX * 2 + 1,
                "--fade-top": listEdges.up ? "12px" : "0px",
                "--fade-bottom": listEdges.down ? "12px" : "0px",
              } as CSSProperties
            }
            onScroll={measureEdges}
          >
            {railItems.map((item) => {
              return (
                <Fragment key={item.kind === "seat" ? item.seat.pulse.key : item.kind === "bot" ? `bot:${item.bot.id}` : `more:${item.section}`}>
                  {/* ONE LIST, NO HAIRLINE (owner, 2026-12-07: "remove the faded
                      out thing and line between sessions"; `flatRail`). */}
                  {item.kind === "seat" ? ringOf(item.seat) : item.kind === "bot" ? botSeatOf(item.bot, "list") : moreOf(item.section, item.hidden)}
                </Fragment>
              );
            })}
          </div>
        )}
        {/* THE ROOM (header): the column's leftover, never drawn in. UNDER the Git section, above the favourites (owner,
            2026-11-04: "Git should move up right after the list; favourites
            stay at the bottom"): the foot keeps to the list's end, Git to
            the foot, and the favourites to the rail's foot — where their
            card anchors. */}
        {/* WINDOW A AS THE COUNT ITEM'S LIST (`moreOf`): a portal. */}
        {moreList}
        {/* THE RIGHT-CLICK MENU (`railMenu`) and its dialogs: portals. A press
            in them is a press in the rail's view (rail-pin-lib `viewPress`) —
            no window closes under a menu row or a confirm. */}
        {railMenuNode && (
          <span
            style={{ display: "contents" }}
            onPointerDownCapture={() => {
              viewPress.inside = true;
            }}
          >
            {railMenuNode}
          </span>
        )}
        <div ref={roomRef} className="claude-rail-room" aria-hidden="true" />
        {/* …and the foot's two sections, the favourites and the pinned bots,
            hold their seats the same way until their own answers land. */}
        {favs.length === 0 && listLoading && (
          <>
            <span className="sidebar-rail-sep is-tight" aria-hidden="true" />
            <div className="claude-rail-favs claude-rail-ghosts" role="status" aria-busy="true" aria-label="Loading favourite chats">
              {ghostSeats("ring")}
            </div>
          </>
        )}
        {favs.length > 0 && facesReady && (
          // THE FAVOURITES, LAST (owner, 2026-11-03: "favourite should be
          // below git"): past their own hairline, one ring per starred chat
          // from anywhere — the chat the shell's favourite card stands
          // beside (`.is-open`). A ring here hovers like a list ring, bar the
          // open one (its caption stays); its press opens the favourite's
          // card. THE BLOCKED STAND AT ITS HEAD (owner, 2026-11-05), as list
          // rings: window A's hover, no star.
          <>
            <span className="sidebar-rail-sep is-tight" aria-hidden="true" />
            <div
              className="claude-rail-favs"
              role="list"
              aria-label={blockedCount > 0 ? "Blocked and favourite chats" : "Favourite chats"}
              // Its floor (claude-rail.css): three rings, or every star when fewer.
              style={{ "--fav-floor": Math.min(favs.length, 3) } as CSSProperties}
            >
              {favs.map((seat) => ringOf(seat, true))}
            </div>
          </>
        )}
        {bots.length === 0 && botsLoading && (
          <>
            <span className="sidebar-rail-sep is-tight is-over-faces" aria-hidden="true" />
            <div className="claude-rail-bots claude-rail-ghosts" role="status" aria-busy="true" aria-label="Loading pinned bots">
              {ghostSeats("face")}
            </div>
          </>
        )}
        {bots.length > 0 && (
          // THE PINNED BOTS, UNDER THE FAVOURITES (owner, 2026-11-05: "have
          // the right sidebar go all the way and have bots below it — pinned
          // bots show up there; for now I can click on it to navigate to the
          // page"): each bot's face, its name the caption, the bot's page
          // its door. The red dot is the Bots row's (GlobalSidebar): the bot
          // waits on the reader; the green one, news past their mark.
          <>
            <span className="sidebar-rail-sep is-tight is-over-faces" aria-hidden="true" />
            <div className="claude-rail-bots" role="list" aria-label="Pinned bots">
              {bots.map((b) => botSeatOf(b, "foot"))}
            </div>
          </>
        )}
      </div>
      {/* THE BOTS DOOR AT THE BAR'S FOOT (D1624; Akshil, 2026-12-12: "the bot
          icon we have below +, that goes all the way down above settings"):
          the same door with the same window A card (`navDoor`; D1620), under
          the rings, the favourites and the pinned bots. The Tasks door is
          gone from the bar: the + menu's Tasks list has "Open tasks". */}
      {/* NO BOTS DOOR AT THE FOOT (D1630): "Open bots" is a row of the +
          menu, and the bots themselves are rows of its list. */}
      {/* The list's chat card (built above, `listCards`): drawn here unless
          the shell's host draws it (rail-list-host-store). */}
      {!listHosted && listCards.map((c) => c.node)}
      {!hosted && card && renderCard(card)}
    </aside>
  );
  return seat ? createPortal(column, seat) : column;
}
