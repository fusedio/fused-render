// The scrollport (T:12752-13060).
//
// A PLAIN DIV, not `ScrollArea`: the follow-bottom rules below read
// `scrollTop`/`scrollHeight`/`clientHeight` off the scroller itself and write
// `scrollTop` back, and every one of the gesture distinctions depends on those
// being the element the browser actually scrolls.
//
// Three rules, and each exists because the obvious version of it leaked:
//   * the follow flag moves ONLY on the reader's gesture, and the gesture says
//     which way: a wheel/touch/key UP drops it with no distance threshold (a
//     20px drag stays inside any "near bottom" window, so geometry read the
//     touch as re-arming the follow it was trying to break); DOWN re-arms it
//     inside the near-bottom window;
//   * a scroll event with no gesture behind it is not the reader. The tail
//     shrinks all the time (a chip resolving to a smaller image, the working
//     line leaving at run end), the port grows and shrinks with the composer,
//     and WebKit snaps sub-pixel offsets — reading any of those clamps as "the
//     reader moved up" was the way the follow died mid-turn;
//   * growth is OBSERVED, not announced. Most of what lands in a live turn
//     grows AFTER the append that scrolled — a chip that expands when its
//     output arrives, a code block growing as the highlighter runs, a picture
//     that only takes up room once it loads — so a ResizeObserver answers all
//     of them with the one flag.
import { WakeNewContext } from "./WakeNewContext";
import { splitAnchor } from "@platform/lib/msg-anchor";
import { readerHere, subscribeReaderHere } from "@platform/lib/reader-here";
import { clearMarks, markExchange, SEARCH_CLEARED } from "./search-marks";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";

import { Skeleton } from "@platform/shadcn/ui/skeleton";
import { cn } from "@platform/lib/utils";

import type { AssistantTurn, ChatController, ChatState, UserTurn } from "../protocol/controller-api";
import type { PermissionMode, Segment } from "../protocol/types";
import { runAgent } from "../protocol/agent";
import { CardStack, type CardActions } from "./CardStack";
import { useHoldTail } from "./cardPolicy";
import { TroubleView } from "./TroubleView";
import { LIMIT_RETRY_LABEL } from "@platform/lib/usage-limit";
import type { Viewable } from "./attachApi";
import { Turn } from "./Turn";
import { isLiveLastTurn, lastRowRunningTool, planExchanges, type TurnPlan } from "../protocol/exchanges";
import { pickPlan, type TurnPick } from "./TurnPick";
import { turnWorkedWords } from "./run-when";
import { stampTitle } from "./stamp";
import { isAgentTool } from "../protocol/tasks";
import { useAgent } from "./agent-context";
import { useBackgroundShortcut } from "./background-shortcut";
import { RunControlsContext, type RunControls } from "./run-controls";
import { WorkingLine, backgroundable, workingLineHidden } from "./WorkingLine";
import {
  END_GAP_PX,
  firstNewIndex,
  getChatSeen,
  isNews,
  newRuleIndex,
  shownRuleIndex,
  newsBefore,
  newsIndex,
  seenMarkOf,
  wakeNewId,
  lastExchangeWakeIds,
  seenSettled,
  setChatSeen,
} from "./chatSeen";
import { ChatRail } from "./ChatRail";
import { railShown } from "../protocol/chat-rail";
import { JumpButton } from "./JumpButton";
import { MSG_LAND_PX, atEnd, downShown, downToMsg, extraWakeCount, landingSide, markWakeSeen, sideOf, unseenWake, upShown, wakeBeatsTarget } from "./jumpTarget";
import { animateScroll } from "./scrollAnim";
import { openCardRows, waitingSecretLabel } from "./WaitingBar";
import "../styles/transcript.css";

/** T:12754 — how close to the tail re-arms the follow. */
const NEAR_BOTTOM_PX = 60;
/** How long after a wheel tick or a scroll key the scroll events it produces
 *  are still the reader's. A trackpad keeps sending wheel events through its
 *  momentum, so the window only has to outlast the gap between a tick and the
 *  scroll event it causes — generous, because under streaming load that event
 *  can land a few frames late, and a late event dropped here is a reader at the
 *  tail whose follow never came back. */
const GESTURE_MS = 400;
/** …and after a finger lifts: touch momentum scrolls for a second or more with
 *  no further touch event to extend the window. */
const TOUCH_MS = 1500;
/** How many frames a follow write is retried before the port is taken at its
 *  word — enough for WebKit to settle a composer-driven resize, few enough
 *  that a reader who is being held off the tail by something else is not
 *  fought over. */
const SETTLE_FRAMES = 4;
/** The keys that scroll a focused port, and which way. */
const KEY_DIR: Record<string, number> = {
  ArrowUp: -1,
  PageUp: -1,
  Home: -1,
  ArrowDown: 1,
  PageDown: 1,
  End: 1,
  // Not Space: on a focused button or link in the log it is a click, and
  // reading it as a scroll down would overwrite a flick up's direction.
};
/** T:12848 — long enough to be seen after the scroll settles, short enough that
 *  it is plainly a flare and not a mode. */
export const ANCHOR_FLARE_MS = 1600;
/** T:12912 — a restored turn's pictures load after their turn is on screen, and
 *  every one above the anchor slides it off. Re-centre at a few decaying points
 *  rather than continuously. */
export const ANCHOR_SETTLE_MS = [120, 400, 1000];

/** Where the typer is pointed, and what it has drawn (protocol/segments.ts
 *  `streamingTailOf` + protocol/typer.ts `TyperFrame`). */
export interface TranscriptTail {
  /** The turn the typer is attached to. */
  turnKey: string;
  /** The growing segment's index, or -1 for a turn's flat body. */
  index: number;
  text: string;
  cursor: boolean;
}

export interface TranscriptProps {
  state: ChatState;
  /** Draw a stop button on the working line. The composer is the stop, so only
   *  a chat without one (the cards wall's compact tile) sets this. */
  showLineStop?: boolean;
  actions: CardActions & Pick<ChatController, "stopRun" | "addNote">;
  /** The live permission mode from poll — gates a perm card's escalation. */
  liveMode?: PermissionMode;
  /** The typewriter's current frame, or absent when nothing is streaming. */
  tail?: TranscriptTail | null;
  /** The picker's `permission` param, for a plan card's landing mode. */
  pickerMode?: string;
  /** `?msg=<transcript record uuid>` at boot (T:12844). */
  msgAnchor?: string | null;
  /** Fired after the one attempt, landed or not: the param comes off the URL
   *  (`null`, not `""`) so a copied address carries no dangling `&msg=`. */
  onAnchorSpent?: () => void;
  onShowSent?: (turn: UserTurn) => void;
  /** A not-sent bubble was clicked: pull it back into the box
   *  (`TurnProps.onPullPending`). */
  onPullPending?: (key: string) => void;
  /** "Fork from here" on a user turn (`TurnProps.onFork`). */
  onFork?: (key: string) => void;
  /** Breakout pick mode: absent when not picking (`TurnProps.pick`). */
  pick?: { keys: ReadonlySet<string>; onToggle: (key: string) => void };
  /** Right-click on a message (`TurnProps.onBreakoutContext`): starts pick mode
   *  with its exchange picked, or toggles it while picking. Absent, right-click
   *  is native. */
  onBreakoutContext?: (key: string) => boolean;
  /** PR2: a receipt's thumbnail or glyph opens the full-size viewer. */
  onOpenShot?: (shot: Viewable) => void;
  /** "preview" / "app" — the word a receipt's nouns use (`PaneState.paneNoun`). */
  paneNoun?: string;
  /** What the app was doing, for a trouble card's report. */
  what?: string;
  /** Whether a scheduled message is still pending on this conversation
   *  (`useSchedule.blocked`) — the limit card's "a follow-up is scheduled"
   *  sentence is only true while it is. */
  comebackPending?: boolean;
  /** RETRY NOW on the usage-limit card (`trouble.kind === "limit"`): continue
   *  now instead of at the reset. The chat passes it only while no comeback
   *  banner over the composer is carrying the same press. */
  onLimitRetry?: () => void;
  /** A retry is in flight — the card's button is dead for its duration. */
  limitRetrying?: boolean;
  /** A PER-MODEL limit's second action ("Switch to Opus"): move the composer to
   *  another model and retry on it. Passed only while one is offered. */
  limitSwitch?: { label: string; onPick: () => void };
  /**
   * THE FOLLOW FLAG, LENT OUT (T:12758, T:17211-17213).
   *
   * A caller outside this file that wants the tail re-pinned must go through
   * the same `followBottom` every write site in here goes through, or it
   * re-introduces the bug the flag exists to prevent: writing `scrollTop =
   * scrollHeight` off a raw `.chat-logwrap` lookup yanks a reader who has
   * scrolled up. The schedule banner is the one such caller (it SHRINKS the
   * scrollport as it appears, so it has to correct a pinned log), and it
   * cannot read the pinned-ness itself either — geometry is wrong here in both
   * directions, which is why this is a flag and not a threshold.
   *
   * Filled with the flag-guarded `followBottom` while the scrollport is
   * mounted, `null` when it is not.
   */
  followRef?: MutableRefObject<(() => void) | null>;
  /** Whether the open card is inside the scrollport, reported while a card is
   *  open (the waiting bar shows its jump button only when it is not). */
  onOpenCardVisible?: (visible: boolean) => void;
  /** Filled with the function that brings the open card into view. */
  jumpRef?: MutableRefObject<(() => void) | null>;
  /** The recap line (ui/RecapFold), drawn after the last turn INSIDE the log so
   *  it scrolls with the conversation — Claude Code prints its `※ recap:` as
   *  the last line of the transcript, and so does this. */
  recap?: ReactNode;
  /** THE READER'S OWN LINES THE RUN HAS NOT ANSWERED YET (ClaudeChat's inbox
   *  and waiting rows), drawn after the recap and INSIDE the log, so they are
   *  the last turns of the conversation and scroll with it. They used to sit
   *  outside the scroller, under it: a bubble that never moved, sat on top of
   *  whatever the reader scrolled to, and read as a ghost of a message already
   *  answered above it (Akshil, 2026-10-04). */
  trailing?: ReactNode;
  /** The chat's working folder (ClaudeChat `chatWorkdir`), threaded down to
   *  every `Turn` so a shell fence's or a Bash chip's "run" button `cd`'s
   *  there first instead of running wherever the terminal drawer happens to
   *  be. */
  cwd?: string | null;
}

export const Transcript = memo(function Transcript({
  state,
  showLineStop = false,
  actions,
  liveMode,
  tail,
  pickerMode,
  msgAnchor,
  onAnchorSpent,
  onShowSent,
  onPullPending,
  onFork,
  pick,
  onBreakoutContext,
  onOpenShot,
  paneNoun,
  what,
  comebackPending,
  onLimitRetry,
  limitRetrying,
  limitSwitch,
  followRef,
  onOpenCardVisible,
  jumpRef,
  recap,
  trailing,
  cwd,
}: TranscriptProps) {
  const port = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  /** Filled by the gesture effect: forgets the gesture window in flight. */
  const clearGesture = useRef<(() => void) | null>(null);
  const [flare, setFlare] = useState<string | null>(null);
  // Keyed by the anchor it was spent on, not a boolean: the chat does not
  // remount between two task-list clicks, and a latch that never re-armed made
  // the second message link a no-op (owner E2E R1, F2).
  const anchorSpent = useRef<string | null>(null);
  const stopSettle = useRef<(() => void) | null>(null);

  // ── the follow flag and the gestures that move it ────────────────────────
  //
  // ONE RULE (Akshil 2026-10-19, "the scroll inside claude chat is completely
  // broken"): the flag moves ONLY on the reader's own gesture, and the gesture
  // says which way. Everything else that fires a scroll event — our own
  // `scrollTop = scrollHeight`, the browser clamping the offset because the
  // log got shorter or the port taller, WebKit snapping a sub-pixel offset back
  // to the pixel below it — is not the reader and leaves the flag exactly where
  // it was.
  //
  // The version before this read the DIRECTION off the scroll event itself
  // (`top < lastTop - 1` = "they moved up") and then needed a special case for
  // every clamp that looked like a move: the fold shrinking the log, the
  // composer folding after a send, the same clamp seen a frame late. It still
  // lost one: in WebKit (the desktop app) the first streamed line overflows the
  // port by a fraction of a pixel, our write lands `scrollTop` on 2, the engine
  // snaps it to 0 a frame later, and that 2px "move up" turned the follow off
  // for the rest of the run — the reader then watched the reply stream below a
  // port that never moved, and every unconditional write (a card opening, the
  // run settling) read as a jump "to a different place". Chromium never snaps,
  // which is why the same build looked fine in a browser.
  //
  // So the direction comes from the gesture, and the scroll event only applies
  // it: within a short window after a wheel tick / touch move / scroll key, or
  // while the pointer is down on the scrollbar, a scroll event re-reads the
  // flag — UP is "let me read" and drops it with no distance threshold (a 20px
  // flick must not be out-raced by the next frame's write), DOWN re-arms it
  // once the reader is inside `NEAR_BOTTOM_PX` of the tail. Rubber-banding off
  // the bottom edge bounces the offset back UP, but it does so after a wheel
  // DOWN, so it re-arms rather than disarms. Outside a gesture the event is
  // ignored. That is the same model the bots thread uses (a geometry read on
  // the reader's scroll), with the gesture gate added because a reply streams
  // here token by token and a clamp per token was the thing killing the follow.
  useEffect(() => {
    const wrap = port.current;
    if (!wrap) return;
    const nearBottom = () =>
      wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < NEAR_BOTTOM_PX;
    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    /** The scroll events until this instant are the reader's. */
    let gestureUntil = 0;
    /** Which way the reader is going: -1 up (reading), +1 down (catching up). */
    let gestureDir = 0;
    /** The pointer is down on the scrollbar (a press on the port's own box, not
     *  on anything in it): every scroll event until it lifts is the reader's,
     *  and the bar has no direction of its own so it is read off the move. */
    let barDrag = false;
    let lastTop = wrap.scrollTop;
    const gesture = (dir: number, ms: number) => {
      gestureDir = dir;
      gestureUntil = now() + ms;
      // Up is answered on the spot, so no write can land between the gesture
      // and the scroll event it produces. Down AT the tail is answered on the
      // spot too (CodeRabbit, PR #1748): a reader clamped onto the bottom by
      // a shrink has nowhere to scroll, so the wheel tick produces no scroll
      // event for `onScroll` to re-arm on — the gesture itself is the answer.
      if (dir < 0) followTail.current = false;
      else if (nearBottom()) followTail.current = true;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      barDrag = false; // a wheel means the bar was let go, whatever we missed
      gesture(e.deltaY < 0 ? -1 : 1, GESTURE_MS);
    };
    // Lent to the effects that re-arm the follow on their own authority (a
    // send, an open card): the gesture window they interrupt must not disarm
    // it again on the scroll event their own write produces.
    clearGesture.current = () => {
      gestureDir = 0;
      gestureUntil = 0;
      barDrag = false;
    };
    // A finger dragging DOWN scrolls the content up: the same "let me read".
    // Tracked across touchmove rather than read off the scrollport, and the
    // window after the finger lifts is long because momentum keeps scrolling
    // in the finger's direction well after the last touch event.
    // `touchY` is the anchor the NEXT move is measured from, and it only moves
    // once a move has registered, so a slow drag of a pixel per event still
    // adds up to a gesture (threshold-free in effect, 2px of jitter aside).
    let touchY: number | null = null;
    let touchMoved = false;
    const onTouchStart = (e: TouchEvent) => {
      touchY = e.touches[0] ? e.touches[0].clientY : null;
      touchMoved = false;
      barDrag = false;
      // A fresh finger carries no direction: a tap after an earlier drag up
      // must not re-open that drag's window.
      gestureDir = 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0] ? e.touches[0].clientY : null;
      if (y !== null && touchY !== null && Math.abs(y - touchY) > 2) {
        gesture(y > touchY ? -1 : 1, TOUCH_MS);
        touchMoved = true;
        touchY = y;
      }
    };
    const onTouchEnd = () => {
      touchY = null;
      if (touchMoved && gestureDir) gestureUntil = now() + TOUCH_MS;
    };
    // The keyboard scrolls the port only when focus is in it and not in a
    // field; a key that moves the view is a gesture like any other.
    // AND ON <body>: clicking the log's text does not focus it (it is not
    // focusable), so the keys land on <body> while the browser still scrolls
    // the port the reader last pressed in. Listening on the port alone missed
    // every one of those, and the follow pulled a PageUp straight back to the
    // tail. So a key on <body> counts when the last press was inside the port.
    let pressedInside = false;
    const onDocPointerDown = (e: PointerEvent) => {
      pressedInside = typeof Node !== "undefined" && e.target instanceof Node && wrap.contains(e.target);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;

      const dir = KEY_DIR[e.key];
      if (dir) gesture(dir, GESTURE_MS);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target === wrap) barDrag = true;
    };
    const onPointerUp = () => {
      barDrag = false;
    };
    // A release the document never saw (the pointer left the window, the
    // window lost focus mid-drag) would leave `barDrag` stuck, and the drag
    // branch below would then read every clamp as a move — the bug class this
    // effect exists to kill. Any wheel or touch clears it too (above).
    const win = typeof window === "undefined" ? null : window;
    win?.addEventListener("blur", onPointerUp);
    const onScroll = () => {
      const top = wrap.scrollTop;
      const moved = top - lastTop;
      lastTop = top;
      if (barDrag) {
        if (moved < 0) followTail.current = false;
        else if (nearBottom()) followTail.current = true;
        return;
      }
      if (now() > gestureUntil) {
        // A clamp, a snap, or our own write. A pinned reader who is no longer
        // on the tail after one of those was moved by the browser, not by
        // themselves (the composer's measuring collapse, above): put them back.
        // Bounded by the same budget as the write's own retries, or a WebKit
        // snap that fires a scroll event per frame would keep this armed for
        // as long as the reply streams.
        if (followTail.current && !atTail() && settleTries < SETTLE_FRAMES) armSettle();
        return;
      }
      if (gestureDir < 0) followTail.current = false;
      else if (nearBottom()) followTail.current = true;
    };
    // …AND AGAIN NEXT FRAME (the bots thread's `pinToEnd`, threadDom.ts).
    // WebKit clamps a `scrollTop` written inside a ResizeObserver callback
    // against the scrollable range of the PREVIOUS layout: the composer grows
    // a line, the port shrinks by it, this observer fires with the new numbers
    // in hand — and the write lands on the old maximum, which is where the
    // reader already is, so nothing moves and the reply's last line sits
    // behind the composer (Akshil 2026-10-19: "when I do multi-line it jumps
    // the content up and down every time I do a new line"). The next frame's
    // write sees the settled range. Still behind the flag, so a wheel up in
    // between wins.
    //
    // AND UNTIL IT STICKS, a few frames at most: the composer's auto-grow
    // measures itself by collapsing to `height: auto` for one forced layout,
    // which makes the port momentarily taller and clamps the offset DOWN by
    // the lines the box gave up — and WebKit then takes a frame or two before a
    // write against the restored range lands where it should.
    // 2px of slack: sub-pixel layout rounds the three numbers separately.
    const atTail = () => wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight <= 2;
    let settle = 0;
    let settleTries = 0;
    const armSettle = () => {
      if (settle || typeof requestAnimationFrame === "undefined") return;
      settle = requestAnimationFrame(() => {
        settle = 0;
        if (!followTail.current) return;
        wrap.scrollTop = wrap.scrollHeight;
        if (!atTail() && ++settleTries < SETTLE_FRAMES) armSettle();
      });
    };
    const followBottom = () => {
      if (!followTail.current) return;
      wrap.scrollTop = wrap.scrollHeight;
      settleTries = 0;
      armSettle();
    };
    // Lent to the schedule banner and the run's settle, which must ask the
    // flag rather than write `scrollTop` themselves (see `followRef`).
    if (followRef) followRef.current = followBottom;
    wrap.addEventListener("wheel", onWheel, { passive: true });
    wrap.addEventListener("touchstart", onTouchStart, { passive: true });
    wrap.addEventListener("touchmove", onTouchMove, { passive: true });
    wrap.addEventListener("touchend", onTouchEnd, { passive: true });
    wrap.addEventListener("touchcancel", onTouchEnd, { passive: true });
    const kdoc = typeof document === "undefined" ? null : document;
    // Keys on <body> after a press in the log (above); keys inside the port
    // reach the port's own listener.
    const onBodyKeyDown = (e: KeyboardEvent) => {
      const t = e.target;
      if (pressedInside && (!t || t === kdoc?.body || t === kdoc?.documentElement)) onKeyDown(e);
    };
    wrap.addEventListener("keydown", onKeyDown);
    kdoc?.addEventListener("keydown", onBodyKeyDown, true);
    kdoc?.addEventListener("pointerdown", onDocPointerDown, true);
    wrap.addEventListener("pointerdown", onPointerDown);
    const doc = typeof document === "undefined" ? null : document;
    doc?.addEventListener("pointerup", onPointerUp, true);
    doc?.addEventListener("pointercancel", onPointerUp, true);
    wrap.addEventListener("scroll", onScroll, { passive: true });
    // Belt and braces for the one growth a ResizeObserver can miss: a replaced
    // element that reserves its box up front paints into a box that never
    // changes size, and any LAYOUT its load shifts may land in the frame the
    // observer already answered. `load` does not bubble, hence the capture.
    wrap.addEventListener("load", followBottom, true);
    // Growth is OBSERVED, not announced: most of what lands in a live turn
    // grows AFTER the append that scrolled (a chip expanding, a code block as
    // the highlighter runs, a picture once it loads). Writing scrollTop cannot
    // resize anything, so this observer cannot re-enter itself.
    const grown =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(followBottom);
    if (grown && log.current) grown.observe(log.current);
    // AND THE SCROLLPORT ITSELF, not only the log (#10). The composer growing
    // under a pinned log (a multi-line draft, the card unfolding on focus) is
    // the port shrinking — the same growth seen from the other side — and the
    // log never changed size, so the observer above never hears about it. The
    // flag decides what to do about it exactly as before, so a reader who has
    // scrolled up is not moved by the composer.
    if (grown) grown.observe(wrap);
    return () => {
      if (settle && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(settle);
      wrap.removeEventListener("wheel", onWheel);
      wrap.removeEventListener("touchstart", onTouchStart);
      wrap.removeEventListener("touchmove", onTouchMove);
      wrap.removeEventListener("touchend", onTouchEnd);
      wrap.removeEventListener("touchcancel", onTouchEnd);
      wrap.removeEventListener("keydown", onKeyDown);
      kdoc?.removeEventListener("keydown", onBodyKeyDown, true);
      kdoc?.removeEventListener("pointerdown", onDocPointerDown, true);
      wrap.removeEventListener("pointerdown", onPointerDown);
      doc?.removeEventListener("pointerup", onPointerUp, true);
      doc?.removeEventListener("pointercancel", onPointerUp, true);
      win?.removeEventListener("blur", onPointerUp);
      wrap.removeEventListener("scroll", onScroll);
      wrap.removeEventListener("load", followBottom, true);
      grown?.disconnect();
      if (followRef) followRef.current = null;
      clearGesture.current = null;
    };
  }, [followRef]);
  // A new turn is the reader asking for the tail again: sending re-arms the
  // follow that scrolling up turned off, so the answer to what they just asked
  // streams in front of them (T:13466-13470). Layout effect, so the write lands
  // in the frame the turn was painted in.
  const lastTurnKey = state.turns.length ? state.turns[state.turns.length - 1].key : "";
  const userTurns = state.turns.filter((t) => t.role === "user").length;
  // The newest bubble THIS page sent (a live send's key is `u:<seq>`, or it
  // carries its `clientId`; a re-read history turn has neither), "" for none.
  let lastSent = "";
  for (let i = state.turns.length - 1; i >= 0; i--) {
    const t = state.turns[i]!;
    if (t.role !== "user") continue;
    if (t.clientId || t.key.startsWith("u:")) lastSent = t.key;
    break;
  }
  // Every send key this log has shown, and the user-turn count last seen
  // (null: not yet mounted). A re-read RELABELS a send (`u:N` → its uuid →
  // ""), and a dropped optimistic bubble brings an older `u:M` back: neither
  // is a send, and neither may re-arm the follow on a reader who scrolled up
  // (review, PR #2797) — only a count that changed (the follow's one trigger
  // before PR #2797) or a key never shown before does.
  const sentSeen = useRef(new Set(lastSent ? [lastSent] : []));
  const turnsSeen = useRef<number | null>(null);
  useLayoutEffect(() => {
    const sent = lastSent !== "" && !sentSeen.current.has(lastSent);
    if (lastSent) sentSeen.current.add(lastSent);
    const counted = turnsSeen.current !== userTurns;
    turnsSeen.current = userTurns;
    if (!sent && !counted) return;
    // A chat landed on a search match stays there (until the reader scrolls):
    // a live history re-read changes the user-turn count without anyone
    // sending. A SEND is the reader asking for the tail (review, PR #2797):
    // the composer sits outside the log, so its keys never reached the
    // landing's own `forget` — the landing ends here and the follow re-arms.
    if (landed.current && !sent) return;
    landed.current = null;
    followTail.current = true;
    // …and the gesture that turned it off is spent (CodeRabbit, PR #1748): a
    // send inside a flick's window would otherwise see this write's own scroll
    // event, read it as the flick, and drop the follow of the reply just asked for.
    clearGesture.current?.();
    if (port.current) port.current.scrollTop = port.current.scrollHeight;
  }, [userTurns, lastSent]);
  useLayoutEffect(() => {
    // Everything the reader did NOT ask for goes through the flag.
    if (followTail.current && port.current) port.current.scrollTop = port.current.scrollHeight;
  }, [lastTurnKey, state.rev]);
  const openCards = openCardIds(state.permissions);

  // ── THE ANSWERED CARD'S RECEIPT COMES INTO VIEW (T:14738-14742) ───────────
  //
  // Answering a card while scrolled up to re-read the reply moved it out of the
  // bottom stack and into its turn — and left the "✓ Allowed" receipt off
  // screen, so the click had no visible consequence at all. T is careful about
  // the scope: "Following the tail is the log's own rule while a run streams;
  // otherwise the most this may do is keep the card the user was just looking at
  // on screen — scrolling a reader who is somewhere else entirely would be the
  // move yanking the page." Hence both conditions, `!followTail && wasVisible`.
  //
  // `wasVisible` has to be read BEFORE the move, and T can: it does the
  // `appendChild` itself. React re-renders the row in its new place, so by the
  // time a layout effect runs the old box is gone — which is why visibility is
  // sampled for the OPEN cards on every commit and read back on the transition.
  // Cheap: open cards are 0 or 1 in almost every state, and the run is blocked
  // while there is one.
  const cardWasVisible = useRef(new Map<string, boolean>());
  const wereOpen = useRef<string[]>([]);
  useLayoutEffect(() => {
    const wrap = port.current;
    const open = state.permissions
      .filter((p) => p && p.id && (!p.decision || !p.parkedIn))
      .map((p) => p.id);
    // The transition, off the PREVIOUS commit's open set: a row that was open
    // and is now filed into a turn.
    //
    // PER PARKED CARD, with no whole-pass gate on the open set (PR3 review,
    // finding #4). `!open.length` was the first answer to Bugbot PR #1074 — one
    // poll can both answer a card and open the next one, and the open card is
    // the hard block, so the receipt must not be the last thing to move the
    // viewport. But it also silenced the reveal for the reported case itself:
    // answering ONE of two open cards left the other open, so the receipt of
    // the card just clicked never came into view.
    //
    // T has no such gate. It gets the priority from ORDER instead:
    // `syncPermissions` calls `parkResolvedCard` per resolved card and
    // `pinOpenCards` after the loop, so the open card's scroll always lands
    // last. This file now reads the same way — the open-card effect below is
    // declared AFTER this one, which is the order layout effects run in.
    if (wrap && !followTail.current) {
      const parked = new Set(
        state.permissions.filter((p) => p && p.id && p.decision && p.parkedIn).map((p) => p.id),
      );
      for (const id of wereOpen.current) {
        if (!parked.has(id)) continue;
        if (!cardWasVisible.current.get(id)) continue;
        const el = findCard(log.current, id);
        // `block: "nearest"` and nothing else, exactly as T has it: the least
        // the browser can do to make the receipt reachable, rather than
        // centring it and moving a reader who did not ask to be moved.
        if (el) el.scrollIntoView({ block: "nearest" });
      }
    }
    // …and re-sample for the next commit.
    const seen = new Map<string, boolean>();
    if (wrap) {
      const portBox = wrap.getBoundingClientRect();
      for (const id of open) {
        const el = findCard(log.current, id);
        if (!el) continue;
        const box = el.getBoundingClientRect();
        seen.set(id, box.bottom > portBox.top && box.top < portBox.bottom);
      }
    }
    cardWasVisible.current = seen;
    wereOpen.current = open;
  }, [state.permissions, state.rev]);

  // An open card is a HARD BLOCK: the run cannot continue without the user, so a
  // reader who has scrolled away is waiting on something they cannot see. One of
  // the few places that scrolls unconditionally (T:14652-14663).
  //
  // DECLARED LAST OF THE THREE, and that placement is load-bearing: it is
  // `pinOpenCards` running after `parkResolvedCard`'s loop (T:14774), so a poll
  // that both answers a card and opens the next one ends at the card the run is
  // blocked on rather than at the receipt — a receipt is a courtesy, an open
  // card is the block.
  //
  // KEYED ON THE IDS, not the COUNT: T scrolls per card MOUNT, and one card
  // resolving while another opens in the same poll leaves the count unchanged —
  // so the new card, which the run is blocked on, never brought the scrollport
  // to itself.
  // ONE rule for bringing the open card into view, used by the open effect and
  // by the waiting bar's jump button.
  // The NEWEST open card (the one the waiting bar names), not the whole pin
  // wrapper, which also holds the trailing working line.
  const newestCard = (): HTMLElement | null => {
    const wrapper = pin.current;
    if (!wrapper) return null;
    const found = wrapper.querySelectorAll?.("[data-perm-id]");
    const last = found && found.length ? (found[found.length - 1] as HTMLElement) : null;
    return last ?? wrapper;
  };
  const newestCardRef = useRef(newestCard);
  newestCardRef.current = newestCard;
  const revealOpenCard = useCallback((smooth: boolean) => {
    const wrap = port.current;
    if (!wrap) return;
    const go = (top: number) => {
      const reduce =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (smooth && !reduce && typeof wrap.scrollTo === "function") {
        wrap.scrollTo({ top, behavior: "smooth" });
      } else wrap.scrollTop = top;
    };
    // A card that fits in the port ends at the bottom, as before. A card taller
    // than the port is brought in TOP-first: its question is the part the
    // reader needs, and the follow must not yank it to its bottom afterwards.
    const box = newestCardRef.current()?.getBoundingClientRect?.();
    const view = wrap.getBoundingClientRect?.();
    if (box && view && box.height > wrap.clientHeight) {
      const top = box.top - view.top + wrap.scrollTop;
      go(Math.max(0, top - 12));
      followTail.current = false;
      return;
    }
    go(wrap.scrollHeight);
  }, []);
  useLayoutEffect(() => {
    if (!openCards) return;
    revealOpenCard(false);
  }, [openCards, state.historyLoading, revealOpenCard]);
  useEffect(() => {
    if (!jumpRef) return;
    jumpRef.current = () => revealOpenCard(true);
    return () => {
      jumpRef.current = null;
    };
  }, [jumpRef, revealOpenCard]);
  // Is the open card on screen? Tests stub the DOM, so no observer means yes.
  useEffect(() => {
    if (!onOpenCardVisible) return;
    // No open card: nothing to be off screen, so the next card starts visible.
    if (!openCards) {
      onOpenCardVisible(true);
      return;
    }
    const root = port.current;
    const target = newestCardRef.current();
    if (!root || !target || typeof IntersectionObserver === "undefined") {
      onOpenCardVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last) onOpenCardVisible(last.isIntersecting);
      },
      { root, threshold: 0.01 },
    );
    io.observe(target);
    return () => {
      io.disconnect();
      onOpenCardVisible(true);
    };
  }, [openCards, state.historyLoading, onOpenCardVisible]);

  // The open card is an ordinary block at the end of the log (user request
  // 2026-10-23); the wrapper is only kept as a handle for scrolling it into view.
  const pin = useRef<HTMLDivElement>(null);

  // ── the first paint lands at the bottom (#26) ────────────────────────────
  //
  // "Opening a session with an open card flashes the top of the chat then
  // scrolls down." Every rule above writes `scrollTop` in a LAYOUT effect, which
  // is before paint — but only for the tree that has already laid out. A
  // restored session paints its turns first (`historyLoading` false is the frame
  // the turns arrive in) and the pictures, highlighted code blocks and expanded
  // chips inside them keep GROWING for several frames after; each of those is
  // answered by the ResizeObserver, and the reader watches the transcript walk
  // down to the tail.
  //
  // So the log is not painted at all until the first of those writes has landed:
  // `is-settling` is `visibility: hidden` (it still lays out — that is the point),
  // and it comes off in the same layout effect that scrolls, so no frame is ever
  // shown at the top. `settled` starts TRUE where there is no layout to wait for
  // (a test renderer, SSR): hiding a tree that can never be measured would hide
  // it for good.
  //
  // AND THE SAME RULE COVERS ADOPTION (R2-11). On the cards wall a tile that is
  // waiting on a question painted its transcript first, scrolled itself to the
  // bottom, and only then — when `adoptLiveRun` had found the run and its first
  // poll had delivered the permission row — grew the card, which moved
  // everything again: two flashes for one open. `state.adopting` is the run
  // controller saying "there may still be a live run to attach to here", so the
  // log stays hidden across that window and the card and the turns arrive in the
  // same frame.
  //
  // READ STRUCTURALLY, not off the type: the flag is the protocol layer's to
  // add and this file must not have to land in the same commit. Absent, it is
  // `undefined` — which is not `true`, so a controller that never publishes it
  // behaves exactly as before.
  const adopting = (state as { adopting?: boolean }).adopting === true;
  const [settled, setSettled] = useState(() => typeof ResizeObserver === "undefined");
  // Turns animate in (`chat-rise`) only once the log has been settled a moment,
  // so a restored history does not play 180 ms of rise on load.
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!settled || live) return;
    const id = setTimeout(() => setLive(true), 400);
    return () => clearTimeout(id);
  }, [settled, live]);
  const firstBottom = useRef(false);
  useLayoutEffect(() => {
    if (firstBottom.current || state.historyLoading || adopting) return;
    firstBottom.current = true;
    // A card present on first render lands top-first (a tall one must not be
    // overwritten by a bottom landing); otherwise the log lands at the bottom.
    if (openCards) revealOpenCard(false);
    else if (port.current) port.current.scrollTop = port.current.scrollHeight;
    setSettled(true);
  }, [state.historyLoading, adopting, state.rev, openCards, revealOpenCard]);

  // ── ?msg= anchor ─────────────────────────────────────────────────────────
  // EVERYTHING here degrades to silence: no param, a uuid from another
  // transcript, a uuid whose record this page does not render — each ends with
  // the chat exactly as it would have been, because landing at the bottom of
  // the right conversation is a far better failure than a throw on a stale link.
  // Read through a ref, not a dependency: the callback is rebuilt every render
  // by the host, and re-running this effect for it tore down the flare's own
  // timer while `anchorSpent` blocked ever rescheduling it — so the halo never
  // faded.
  const anchorSeek = useRef<(() => void) | null>(null);
  /** This transcript's own entry in the search marks (search-marks.ts). */
  const marksOwner = useRef({});
  /** The search landing this chat last made, while the reader has not
   *  scrolled away: what a reload lands on again and a re-render re-marks. */
  const landed = useRef<{ anchor: string; session: string | null | undefined; uuid: string; marks: string[] } | null>(null);
  const [reland, setReland] = useState<string | null>(null);
  const exchangeOfRef = useRef<Map<string, string>>(new Map());
  const spend = useRef(onAnchorSpent);
  spend.current = onAnchorSpent;
  // THE MARKS GO with the conversation they were drawn on, and when the page
  // that searched clears its box (it says so on its window and the top one).
  // …EXCEPT A RELOAD OF THE SAME CONVERSATION (a live chat's history is
  // re-read, a card's chat remounts its log): the words are found and marked
  // again, unless the reader has scrolled away since (`landed`).
  useEffect(() => {
    const marker = marksOwner.current;
    clearMarks(marker);
    const was = landed.current;
    if (was && was.session === state.sessionId) {
      anchorSpent.current = null;
      setReland(was.anchor);
    } else landed.current = null;
    const off = () => {
      // The landing's delayed re-marks (400 / 1200 ms) and its retries go
      // with it (review, PR #2797): left running they drew the marks back.
      anchorSeek.current?.();
      anchorSeek.current = null;
      landed.current = null;
      clearMarks(marker);
    };
    const wins = new Set<Window>([window]);
    try {
      if (window.top) wins.add(window.top);
    } catch {
      // a foreign top: only this window's own search can clear
    }
    for (const w of wins) w.addEventListener(SEARCH_CLEARED, off);
    return () => {
      for (const w of wins) w.removeEventListener(SEARCH_CLEARED, off);
      clearMarks(marker);
    };
  }, [state.transcriptGen]);
  useEffect(() => {
    // AN EMPTY LOG THAT HAS NOT LOADED YET IS NOT A TRANSCRIPT TO SPEND ON.
    // `transcriptGen === 0` with no turns is the first render, before the
    // host's boot effect flips `historyLoading` on: spending the anchor there
    // landed it on an empty log every time a task page opened from a message
    // link (owner E2E R1, F2). A conversation started with Send never bumps
    // the generation but HAS turns, so it is not held back (Bugbot #1099).
    const anchor = msgAnchor || reland;
    if (
      !anchor ||
      anchorSpent.current === anchor ||
      state.historyLoading ||
      (state.transcriptGen === 0 && state.turns.length === 0)
    )
      return;
    // Spent on the first transcript it is offered, landed or not: left armed, a
    // uuid that matched nothing here would flare whichever turn of a DIFFERENT
    // conversation happened to carry that id.
    anchorSpent.current = anchor;
    const again = !msgAnchor;
    if (again) setReland(null);
    // A NEW ANCHOR ON THE CHAT ALREADY OPEN (a second match line of the same
    // task) takes over: the last one's retries must not land on its words.
    anchorSeek.current?.();
    anchorSeek.current = null;
    const wrap = port.current;
    // An anchor may name the WORDS to land on after its uuid (the Tasks
    // search's match lines, platform/lib/msg-anchor): the turn is found by its
    // uuid, then the first place in that exchange that says the words is the
    // target — Claude's matching text can sit far down a long reply, and the
    // turn's top was the "unrelated content" a match line used to land on.
    const { uuid, words, marks } = splitAnchor(anchor);
    const search = marks.length > 0;
    const marker = marksOwner.current;
    clearMarks(marker);
    const turnEl = findTurn(log.current, uuid);
    if (!again) spend.current?.();
    if (!turnEl || !wrap) {
      // A turn that is not drawn YET (a live chat's history arrives in steps)
      // keeps the anchor armed: it lands when the turn shows up.
      if (!turnEl && search) anchorSpent.current = null;
      return;
    }
    // AND THE FOLLOW GOES OFF. The reader has asked to be somewhere that is not
    // the tail, and the flag's other writer is a ResizeObserver — a picture
    // loading above the anchor would otherwise pull them straight back down,
    // which is the same fight `settleAnchor` exists to win.
    followTail.current = false;
    const still =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const land = (el: HTMLElement) => {
      scrollToAnchor(el, still);
      stopSettle.current?.();
      stopSettle.current = settleAnchor(wrap, el, still);
    };
    land(turnEl);
    setFlare(uuid);
    if (!words) return;
    // THE WORDS OFTEN LIVE IN THE EXCHANGE'S "WORKED FOR" FOLD: a long run's
    // intermediate replies are hidden behind it, not rendered, so nothing
    // there could be found or measured — the misses deep in long replies.
    // Look first; open that one fold only when the words are not on screen
    // already, then look again once it has drawn (a few short retries while
    // markdown settles), and centre THEM: the settle timers then hold the
    // words, never the turn's top.
    const ex = exchangeOfRef.current.get(uuid);
    let tries = 0;
    let timer = 0;
    const seek = () => {
      const turn = findTurn(log.current, uuid);
      // The exchange alone first: a fold just opened may not have drawn yet,
      // and a later mention below it must not win the race.
      const hit = turn ? findWords(turn, words, tries >= 6) : null;
      if (hit && turn) {
        land(hit);
        // …AND THE SEARCH'S WORDS MARKED in that exchange (search-marks.ts),
        // drawn again as it settles: a late markdown pass replaces the text
        // the first ranges sat on.
        if (marks.length === 0) return;
        // Remembered, so a reload of this conversation lands again and a
        // re-render marks again — until the reader takes the wheel.
        landed.current = { anchor, session: state.sessionId, uuid, marks };
        const forget = () => {
          landed.current = null;
          for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) wrap.removeEventListener(ev, forget);
        };
        for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"])
          wrap.addEventListener(ev, forget, { passive: true });
        const mark = () => {
          const at = findTurn(log.current, uuid);
          if (at) markExchange(marker, at, marks);
        };
        mark();
        for (const ms of [400, 1200]) remark.push(window.setTimeout(mark, ms));
        return;
      }
      if (tries === 0 && ex && !openFolds.current.has(ex)) {
        openFolds.current.add(ex);
        bumpFold((n) => n + 1);
      }
      if (++tries < 12) timer = window.setTimeout(seek, 120);
    };
    const remark: number[] = [];
    seek();
    anchorSeek.current = () => {
      window.clearTimeout(timer);
      for (const t of remark) window.clearTimeout(t);
    };
  }, [msgAnchor, reland, state.historyLoading, state.transcriptGen, state.turns.length]);
  // The flare's own effect, keyed on the flare: one timer per halo, torn down
  // only when the halo it belongs to goes.
  useEffect(() => {
    if (!flare) return;
    const off = window.setTimeout(() => setFlare(null), ANCHOR_FLARE_MS);
    return () => window.clearTimeout(off);
  }, [flare]);
  useEffect(() => () => {
    stopSettle.current?.();
    anchorSeek.current?.();
  }, []);


  const onStop = useCallback(() => void actions.stopRun(), [actions]);
  // Ctrl+B / "background": one request at a time, so a double press cannot send twice.
  const bgInFlight = useRef(false);
  const onBackground = useCallback(() => {
    const runId = state.runId;
    const toolUseId = state.working?.activity?.tool?.id;
    if (!runId || !toolUseId || bgInFlight.current) return;
    bgInFlight.current = true;
    const fail = (reason: string) => {
      console.warn("[claude] background failed:", reason);
      actions.addNote("Could not send that command to the background" + (reason ? ": " + reason : "."), "⏹");
    };
    runAgent("task_background", { run_id: runId, tool_use_id: toolUseId })
      .then((res) => {
        if ("error" in res && res.error) fail(String(res.error));
        else if ((res as { backgrounded?: boolean }).backgrounded === false) fail("the command was not running yet");
      })
      .catch((err) => fail(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        bgInFlight.current = false;
      });
  }, [actions, state.runId, state.working?.activity?.tool?.id]);
  // Ctrl+B and the running row's "background" button share one gate. The key is
  // claimed here, not by a row, so it works with the working line hidden too.
  const agentInfo = useAgent();
  const canBackground =
    !!state.working && agentInfo.backend === "claude" && backgroundable(state.working, state.status, state.tasks);
  useBackgroundShortcut(log, canBackground, onBackground);
  // Rows that draw the hint claim it; the working line draws it when none did.
  const [pillClaims, setPillClaims] = useState(0);
  const claimPill = useCallback(() => {
    setPillClaims((n) => n + 1);
    return () => setPillClaims((n) => n - 1);
  }, []);
  const runControls = useMemo<RunControls | null>(() => {
    const tool = state.working?.activity?.tool;
    if (!canBackground || !tool?.id) return null;
    return {
      claim: claimPill,
      toolUseId: tool.id,
      title: isAgentTool(tool.name)
        ? "Send this subagent to the background (Ctrl+B)"
        : "Send this command to the background (Ctrl+B)",
      onBackground,
    };
  }, [canBackground, state.working?.activity?.tool?.id, state.working?.activity?.tool?.name, onBackground, claimPill]);
  // The live row is the streaming turn's trailing run; it is the last thing
  // drawn, and when its newest member is a running tool it already says what is
  // happening, so the bottom line would only repeat it.
  const lastRowRunning = lastRowRunningTool(state.turns, state.status);
  // No row named the call: the working line carries the hint (and the call).
  const hintOnLine = !!runControls && pillClaims === 0;

  // WHERE each parked card sits INSIDE its turn (#18). Passing a `<CardStack/>`
  // to every turn regardless would defeat `Turn`'s own memo — a fresh child
  // element per render is a changed prop — and most turns never hold one.
  const parked = useMemo(() => parkPlan(state.turns, state.permissions), [
    state.turns,
    state.permissions,
  ]);

  // Every id `parkPlan` filed inline, so the bottom stack skips them even when
  // the row carries no `parkedIn`.
  const placedIds = useMemo(() => {
    const s = new Set<string>();
    for (const plan of parked.values()) {
      for (const ids of plan.after.values()) for (const id of ids) s.add(id);
      for (const id of plan.tail) s.add(id);
    }
    return s;
  }, [parked]);

  // ── ONE "WORKED FOR" FOLD PER EXCHANGE (protocol/exchanges.ts) ────────────
  //
  // Everything an exchange did hides behind one row above its final answer. The
  // reader's opens are a Set held in a ref plus a bump, not `useState`: every
  // other turn's props must stay identical across a click or `Turn`'s memo — the
  // thing that keeps a settled reply's markdown from re-parsing on every 400 ms
  // poll — misses for the whole log. Keyed by the exchange's first assistant
  // turn, never persisted, and a different conversation is a different set
  // (`transcriptGen`: this component is not remounted between conversations).
  const openFolds = useRef(new Set<string>());
  const [foldGen, bumpFold] = useState(0);
  // A RE-RENDER THAT REBUILT THE TEXT (a live reply growing, a fold drawn)
  // leaves the marks on dead ranges: drawn again on the next frame.
  useEffect(() => {
    const at = landed.current;
    if (!at) return undefined;
    const frame = requestAnimationFrame(() => {
      const turn = findTurn(log.current, at.uuid);
      if (turn && landed.current === at) markExchange(marksOwner.current, turn, at.marks);
    });
    return () => cancelAnimationFrame(frame);
  }, [state.turns, foldGen]);
  const foldsGen = useRef(state.transcriptGen);
  // THE READER'S WHOLE-EXCHANGE FOLDS (avatar / message click), the same shape
  // and the same lifetime as `openFolds`. Empty by default and only ever
  // filled by a click: nothing folds on restore, reopen or a new response.
  const collapsedEx = useRef(new Set<string>());
  if (foldsGen.current !== state.transcriptGen) {
    foldsGen.current = state.transcriptGen;
    openFolds.current.clear();
    collapsedEx.current.clear();
  }
  // ── THE JUMP BUTTON AND THE NEW RULE (the bots thread's, ui/chatSeen.ts) ──
  //
  // SEEN is written while the reader sits at the end with the chat on screen;
  // the NEW rule is the seen mark AS OF OPENING this conversation, set only when
  // a reply is already past it, and it stays put until another conversation
  // opens; the pill counts replies past the opening baseline that never came
  // into view. All three reset with `transcriptGen`, the same event the fold
  // map hangs on: this component is not remounted between conversations.
  // `ruleSeen`: the NEW rule has been on screen this open, so the ↑ pill that
  // points back up at it is retired (the rule itself stays until you leave).
  const unread = useRef({ gen: -1, opened: false, mark: null as string | null, base: 0, viewed: 0, ruleSeen: false, wakeSeen: new Set<string>(), wakeInit: false, seen: null as string | null, wakeDecided: false, wakeNew: null as string | null });
  const ur = unread.current;
  if (ur.gen !== state.transcriptGen) {
    ur.gen = state.transcriptGen;
    ur.opened = false;
    ur.mark = null;
    ur.base = 0;
    ur.viewed = 0;
    ur.ruleSeen = false;
    ur.wakeSeen = new Set<string>();
    ur.wakeInit = false;
    ur.seen = null;
    ur.wakeDecided = false;
    ur.wakeNew = null;
  }
  // Decided in render, once the transcript has landed (the fold seed's own
  // gate, so the seed below can keep the unseen replies open),
  // so the frame that first paints the log already carries the rule — and
  // BEFORE the measure below can mark this open as seen.
  if (!ur.opened && !state.historyLoading && state.turns.length > 0) {
    ur.opened = true;
    const seen = getChatSeen(state.sessionId);
    const first = firstNewIndex(state.turns, seen);
    ur.seen = seen;
    ur.mark = first >= 0 ? seen : null;
    // The pill counts past what you had seen (in replies): up to the rule, or everything.
    ur.base = first >= 0 ? newsBefore(state.turns, first) : newsBefore(state.turns);
  }
  const newAt = ur.mark ? firstNewIndex(state.turns, ur.mark) : -1;
  // The rule itself sits above the message of yours that reply answers, and not at all when nothing sits above it.
  const ruleAt = shownRuleIndex(state.turns, newRuleIndex(state.turns, newAt));
  // THE "WORKED FOR" LABEL, per exchange host. Recomputed only when the turns
  // change; the strings it hands the plan are stable, so a settled row's memo holds.
  const worked = useMemo(
    () => workedForPlan(state.turns, state.status !== "idle"),
    [state.turns, state.status],
  );
  const planRef = useRef<Map<string, TurnPlan> | null>(null);
  const plans = useMemo(() => {
    const next = planExchanges(state.turns, {
      open: openFolds.current,
      collapsed: collapsedEx.current,
      running: state.status !== "idle",
      worked,
      prev: planRef.current,
    });
    planRef.current = next;
    return next;
    // `foldGen` is the click: the Set is mutated in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.turns, state.status, worked, foldGen, state.transcriptGen]);
  // THE WAKE "NEW" LINE: one break of the last exchange, chosen once at opening
  // from the mark's `w` (chatSeen `wakeNewId`), before the first measure marks
  // anything seen. The other breaks stay as invisible anchors.
  if (ur.opened && !ur.wakeDecided) {
    ur.wakeDecided = true;
    ur.wakeNew = wakeNewId(ur.seen, state.turns, lastExchangeWakeIds(state.turns, plans), ruleAt);
  }
  const onToggleCollapse = useCallback((exchange: string) => {
    const set = collapsedEx.current;
    if (!set.delete(exchange)) set.add(exchange);
    // Same rule as the fold row: the log's height changed on purpose, so drop
    // the follow BEFORE it changes (the ResizeObserver would snap to the end).
    followTail.current = false;
    bumpFold((n) => n + 1);
  }, []);
  // user turn key -> the exchange its message heads (its first assistant turn)
  const exchangeOf = useMemo(() => {
    const m = new Map<string, string>();
    let userKey: string | null = null;
    for (const t of state.turns) {
      if (t.role === "user") userKey = t.key;
      else if (t.role === "assistant" && userKey !== null && !m.has(userKey)) m.set(userKey, t.key);
    }
    return m;
  }, [state.turns]);
  // The anchor effect (above) reads it after render.
  exchangeOfRef.current = exchangeOf;
  const onToggleFold = useCallback((exchange: string) => {
    const set = openFolds.current;
    if (!set.delete(exchange)) set.add(exchange);
    // THE READER JUST CHANGED THE LOG'S HEIGHT ON PURPOSE: the ResizeObserver
    // answers a resize by writing `scrollTop = scrollHeight`, and what was just
    // opened would go off the bottom. A gesture that asks to READ something drops
    // the follow first (same line as the `?msg=` anchor).
    followTail.current = false;
    bumpFold((n) => n + 1);
  }, []);
  // …and the same for every disclosure BELOW a turn — a run's `more`/`less`, a
  // chip, a thinking block — which resize the log the same way from five levels
  // down a memoized tree (ui/cardPolicy `useHoldTail`).
  useHoldTail(useCallback(() => {
    followTail.current = false;
  }, []));

  // ONE JUMP AT A TIME: a second click (or a double-click) takes over from
  // wherever the first one has got to.
  const jumpAnim = useRef<(() => void) | null>(null);
  // A rail jump asks to be somewhere that is not the tail: same rule as the
  // fold row, or the next resize snaps the smooth scroll back to the end. The
  // gesture window goes too: ↓ near the tail is a rail key now, and its window
  // would re-arm the follow on the jump's own scroll events.
  const dropFollow = useCallback(() => {
    // One scroll writer at a time: a jump pill still gliding gives way.
    jumpAnim.current?.();
    clearGesture.current?.();
    followTail.current = false;
  }, []);
  // …and a rail jump whose turn could not reach the top (it landed ON the
  // end) re-arms the follow, so a reply streaming there is followed. Only on
  // the end itself, not within END_GAP_PX of it: a turn that landed 40px short
  // was snapped to the tail by the next resize (a chat still settling after it
  // opened), which read as the press doing nothing.
  const railLanded = useCallback(() => {
    const wrap = port.current;
    if (wrap && wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight <= 2) followTail.current = true;
  }, []);

  const [jumpState, setJumpState] = useState<JumpState>(NO_JUMP);
  // Where each pill goes, read at the click (a turn index, or the NEW rule).
  const jumpTargets = useRef<{ up: JumpTarget | null; down: JumpTarget | null }>({ up: null, down: null });
  // SETTLED = the reply to your last message is finished (chatSeen
  // `seenSettled`: not while the restore has yet to say whether a run is live,
  // but not for the adoption watch's whole ~3 s either).
  const settledNow = seenSettled(state);
  const jumpLive = useRef({ turns: state.turns, sessionId: state.sessionId, settled: settledNow, forking: !!state.fork, ruleAt, plans });
  jumpLive.current = { turns: state.turns, sessionId: state.sessionId, settled: settledNow, forking: !!state.fork, ruleAt, plans };
  const measureJump = useCallback(() => {
    const wrap = port.current;
    const logEl = log.current;
    const u = unread.current;
    if (!wrap || !logEl) return;
    const { turns, sessionId, settled: done, forking, ruleAt: rAt, plans: pl } = jumpLive.current;
    // Hidden (a rail card that is not open, a display:none tab): nothing is
    // on screen, so nothing is seen and there is nothing to point at.
    if (!wrap.clientHeight) return;
    const view = wrap.getBoundingClientRect();
    // Your last message (a line still waiting to be sent included): ↑ goes
    // back to its top (jumpTarget.ts).
    const mine = lastMine(logEl);
    const mineTop = mine ? mine.getBoundingClientRect().top - view.top : null;
    const up = upShown(mineTop);
    const down = downShown(wrap);
    const downMsg = downToMsg(mineTop, wrap);
    const total = newsBefore(turns);
    const els = turnEls(logEl);
    if (u.opened) {
      if (atEnd(wrap)) {
        // At the end everything above is behind you: a reply taller than the
        // port never shows 40% of itself (bots `updateToBottom`).
        u.viewed = total;
        // Not mid-fork: the log is cut at the fork point under the ORIGINAL
        // session's id until the new one is minted, and a mark written from it
        // would put NEW above replies already read there.
        // …and only with the reader HERE (reader-here, D1631: the window in
        // front, not merely not hidden) and the chat OPEN, not a hover preview
        // of it (`data-chat-preview` on the rail card): the same two things a
        // task's unread dot waits for (shell/task-open-read), so the dot on
        // the task and this mark move together.
        if (!forking && readerHere() && !wrap.closest("[data-chat-preview]")) {
          setChatSeen(sessionId, seenMarkOf(turns, done, lastExchangeWakeIds(turns, pl).length));
        }
      } else if (total > Math.max(u.viewed, u.base)) {
        // "Viewed" = 40% of a reply (or of the port, for a tall one) has been
        // on screen. Walk the turn roots from the newest down to the high-water.
        let ord = total;
        for (let i = Math.min(turns.length, els.length) - 1; i >= 0; i--) {
          if (!isNews(turns[i])) continue;
          if (ord <= Math.max(u.viewed, u.base)) break;
          const box = els[i].getBoundingClientRect();
          const need = Math.min(box.height, view.height) * 0.4;
          if (Math.min(box.bottom, view.bottom) - Math.max(box.top, view.top) >= need) {
            u.viewed = ord;
            break;
          }
          ord--;
        }
      }
    }
    const n = u.opened ? Math.max(0, total - Math.max(u.base, u.viewed)) : 0;
    const box = (el: Element | null) => {
      const b = el?.getBoundingClientRect();
      return b ? sideOf(b.top - view.top, b.bottom - view.top, view.height) : null;
    };
    const topOf = (el: Element | null) => (el ? el.getBoundingClientRect().top - view.top : 0);
    let upN = 0;
    let downN = 0;
    const targets: { up: JumpTarget | null; down: JumpTarget | null } = { up: null, down: null };
    // Unread replies: the pill goes on the side their landing is — the NEW
    // rule, or the message of yours the first unread reply answers.
    if (n > 0) {
      const at = newsIndex(turns, Math.max(u.base, u.viewed) + 1);
      const anchor = newRuleIndex(turns, at);
      if (anchor >= 0) {
        let t: JumpTarget = anchor === rAt ? "rule" : anchor;
        let side = box(targetEl(logEl, els, t));
        // Your message already on screen with the reply under the fold: a
        // landing on the message would not move, so the pill goes to the reply.
        if (side === "on" && at !== anchor) {
          t = at;
          side = box(els[at] ?? null);
        }
        // Still partly on screen (a tall reply after a scrollbar drag): the
        // pill points where the click lands, so ↓ never scrolls up.
        if (side === "on") side = landingSide(topOf(targetEl(logEl, els, t)));
        if (side === "above") {
          upN = n;
          targets.up = t;
        } else {
          downN = n;
          targets.down = t;
        }
      }
    }
    // The NEW rule off screen (above you after opening at the end; below you
    // after a scrollbar drag past it): that side's button grows into the pill
    // for the replies under it, until the rule is on screen once.
    if (u.opened && !u.ruleSeen && (rAt >= 0 || u.wakeNew !== null)) {
      const side = box(logEl.querySelector(".chat-newrule"));
      if (side === "on") u.ruleSeen = true;
      else if (side === "above" && !upN) {
        upN = Math.max(0, total - u.base);
        targets.up = "rule";
      } else if (side === "below" && !downN) {
        downN = Math.max(0, total - u.base);
        targets.down = "rule";
      }
    }
    // LATER REPLIES AFTER A WAKE (`.chat-wakerule`): a wake adds to the SAME turn,
    // so the turn counts above cannot see it. Rules already drawn on opening are
    // covered by the NEW rule; after that a rule is seen when it crosses the port
    // (or sits behind you while you follow the tail). ↓ goes to the first unseen
    // one below you, unless an unread turn's landing comes before it. The count
    // is the turn count PLUS the unseen rules below you, except a rule that
    // starts an unread turn the turn count already holds (`unreadTurns`).
    if (u.opened) {
      const rules = Array.from(logEl.querySelectorAll<HTMLElement>(".chat-wakerule[data-wake-key]")).map((el) => {
        const b = el.getBoundingClientRect();
        return {
          key: el.dataset.wakeKey ?? "",
          top: b.top - view.top,
          bottom: b.bottom - view.top,
          lead: el.dataset.wakeLead === "1",
          turn: els.findIndex((e) => e.contains(el)),
        };
      });
      markWakeSeen(rules, u.wakeSeen, { height: view.height, atEnd: atEnd(wrap), first: !u.wakeInit });
      u.wakeInit = true;
      const w = unseenWake(rules, u.wakeSeen, view.height);
      if (w) {
        const cur = targets.down === null ? null : targetEl(logEl, els, targets.down);
        if (wakeBeatsTarget(cur ? topOf(cur) : null, w.top)) targets.down = { wake: w.key };
      }
      // The turns the turn-based ↓ count took: the news past the high-water, but
      // only when that count is what holds ↓ (downN > 0 so far).
      const unreadTurns = new Set<number>();
      if (downN > 0) {
        const hi = Math.max(u.base, u.viewed);
        let ord = 0;
        for (let i = 0; i < Math.min(turns.length, els.length); i++) {
          if (isNews(turns[i]) && ++ord > hi) unreadTurns.add(i);
        }
      }
      downN += extraWakeCount(rules, u.wakeSeen, view.height, unreadTurns);
    }
    jumpTargets.current = targets;
    setJumpState((s) =>
      s.up === up && s.down === down && s.downMsg === downMsg && s.upN === upN && s.downN === downN
        ? s
        : { up, down, downMsg, upN, downN },
    );
  }, []);
  // Coalesced to one measure a frame: a streaming reply commits every frame.
  const jumpFrame = useRef(0);
  const scheduleJump = useCallback(() => {
    if (jumpFrame.current) return;
    if (typeof requestAnimationFrame === "undefined") {
      measureJump();
      return;
    }
    jumpFrame.current = requestAnimationFrame(() => {
      jumpFrame.current = 0;
      measureJump();
    });
  }, [measureJump]);
  useLayoutEffect(() => {
    scheduleJump();
  });
  useEffect(() => {
    const wrap = port.current;
    if (!wrap) return;
    wrap.addEventListener("scroll", scheduleJump, { passive: true });
    const doc = typeof document === "undefined" ? null : document;
    doc?.addEventListener("visibilitychange", scheduleJump);
    // The reader coming back to the window (reader-here): what sat at the end
    // while they were away is seen now.
    const offReader = subscribeReaderHere(scheduleJump);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleJump);
    ro?.observe(wrap);
    // …and the log: a picture or a chip growing moves your message without a
    // scroll event when nothing re-pins the port.
    if (log.current) ro?.observe(log.current);
    return () => {
      wrap.removeEventListener("scroll", scheduleJump);
      doc?.removeEventListener("visibilitychange", scheduleJump);
      offReader();
      ro?.disconnect();
      if (jumpFrame.current && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = 0;
    };
  }, [scheduleJump]);
  useEffect(() => () => jumpAnim.current?.(), []);
  const onJump = useCallback((to: "msg" | "end" | "new-up" | "new-down") => {
    const wrap = port.current;
    if (!wrap) return;
    jumpAnim.current?.();
    clearGesture.current?.();
    const max = () => wrap.scrollHeight - wrap.clientHeight;
    // The follow stays OFF while the scroll runs: on, every frame of it would
    // read as "pinned and not at the tail" and the settle would snap it there.
    followTail.current = false;
    if (to === "end") {
      jumpAnim.current = animateScroll(wrap, max, (landed) => {
        jumpAnim.current = null;
        if (!landed) return; // the reader took over mid-way
        // Landed: the follow re-arms (bots ToBottom), so a reply goes on
        // streaming in front of you, and everything above is behind you.
        clearGesture.current?.();
        followTail.current = true;
        unread.current.viewed = newsBefore(jumpLive.current.turns);
        wrap.scrollTop = wrap.scrollHeight;
        scheduleJump();
      });
      scheduleJump();
      return;
    }
    const logEl = log.current;
    if (!logEl) return;
    let el: HTMLElement | null;
    let flare: HTMLElement | null;
    // Resolved again every frame: when the exchange settles mid-scroll React
    // replaces the wake rule's element (its anchor moves to another segment), and
    // a captured one would measure as detached.
    let find: () => HTMLElement | null;
    if (to === "msg") {
      find = () => lastMine(logEl);
      el = flare = find();
    } else {
      const t = jumpTargets.current[to === "new-up" ? "up" : "down"];
      if (t === null) return;
      find = () => targetEl(logEl, turnEls(logEl), t);
      const els = turnEls(logEl);
      el = targetEl(logEl, els, t);
      // The rule's message (or the reply it sits on) is what the flare marks.
      flare = t === "rule" ? (els[jumpLive.current.ruleAt] ?? null) : el;
    }
    if (!el) return;
    const dest = () => {
      const target = find();
      // Gone for a frame (mid-replace): hold where the scroll is.
      if (!target || !target.isConnected) return wrap.scrollTop;
      const top = target.getBoundingClientRect().top - wrap.getBoundingClientRect().top + wrap.scrollTop;
      return Math.max(0, Math.min(top - MSG_LAND_PX, max()));
    };
    // Only your own message flares: a reply has no bubble to ring.
    if (flare?.classList.contains("user")) {
      flareEl(flare, typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
    }
    // Its top, just under the port's top — read every frame, so a picture
    // loading above it does not throw the landing off.
    jumpAnim.current = animateScroll(wrap, dest, (landed) => {
      jumpAnim.current = null;
      // A target near the end cannot reach the top: the landing IS the end,
      // and a reply that starts streaming there must be followed.
      if (landed && wrap.scrollTop >= max() - END_GAP_PX) followTail.current = true;
      scheduleJump();
    });
    scheduleJump();
  }, [scheduleJump]);

  const onJumpUp = useCallback(() => onJump(jumpTargets.current.up !== null && jumpState.upN ? "new-up" : "msg"), [onJump, jumpState.upN]);
  const onJumpDown = useCallback(
    () => onJump(jumpTargets.current.down !== null && jumpState.downN ? "new-down" : jumpState.downMsg ? "msg" : "end"),
    [onJump, jumpState.downN, jumpState.downMsg],
  );

  // BREAKOUT PICK MODE: every turn of an exchange shares one pick; the prompt
  // turn carries the check. An exchange still streaming or pending is locked.
  const pickFor = useMemo(() => (pick ? pickPlan(state.turns, pick.keys, pick.onToggle) : new Map<string, TurnPick>()), [pick, state.turns]);

  return (
    <RunControlsContext.Provider value={runControls}>
    <div className={railShown(state.turns, state.historyLoading) ? "chat-logwrap has-rail" : "chat-logwrap"} ref={port}>
      {state.historyLoading ? null : <ChatRail turns={state.turns} port={port} onJump={dropFollow} onLand={railLanded} />}
      {state.historyLoading || !settled ? null : (
        <JumpButton dir="up" shown={jumpState.up} newCount={jumpState.upN} onJump={onJumpUp} />
      )}
      <WakeNewContext.Provider value={ur.wakeNew}>
      <div className={cn("chat-log", !settled && "is-settling", live && "is-live")} ref={log}>
        {state.historyLoading ? (
          <HistorySkeleton />
        ) : (
          <>
            {state.turns.map((turn, ti) => {
              const plan = parked.get(turn.key);
              // A `<CardStack/>` for one position, by id: the same list, the
              // same three card kinds, restricted to the rows that belong here.
              const stack = (ids: string[]) => (
                <CardStack
                  rows={state.permissions}
                  ids={ids}
                  placement="parked"
                  turnKey={turn.key}
                  liveMode={liveMode}
                  pickerMode={pickerMode}
                  actions={actions}
                />
              );
              const after = plan?.after.size
                ? new Map(Array.from(plan.after, ([i, ids]) => [i, stack(ids)]))
                : null;
              return (
                // A FRAGMENT WITH A FIXED SLOT for the NEW rule: the rule is
                // `null` everywhere else, so it coming or going never shifts
                // the Turn inside and never remounts it.
                <Fragment key={turn.key}>
                {ti === ruleAt ? (
                  <div className="chat-newrule" role="separator" aria-label="New messages">
                    New
                  </div>
                ) : null}
                <Turn
                  turn={turn}
                  anchored={turn.role === "user" && !!flare && (turn.uuid === flare || !!turn.aliases?.includes(flare))}
                  {...(ti === state.turns.length - 1 && isLiveLastTurn(state.turns, state.status) ? { liveTail: true } : {})}
                  {...(turn.role === "error" && ti === state.turns.length - 1 && !state.trouble ? { offerFix: true } : {})}
                  {...(tail && tail.turnKey === turn.key ? { tail } : {})}
                  {...(onShowSent ? { onShowSent } : {})}
                  {...(onPullPending ? { onPullPending } : {})}
                  {...(onFork ? { onFork } : {})}
                  {...(pickFor.get(turn.key) ? { pick: pickFor.get(turn.key)! } : {})}
                  {...(onBreakoutContext ? { onBreakoutContext } : {})}
                  {...(after ? { cardsAfter: after } : {})}
                  {...(onOpenShot ? { onOpenShot } : {})}
                  {...(paneNoun ? { paneNoun } : {})}
                  cwd={cwd}
                  {...(plans.get(turn.key) ? { plan: plans.get(turn.key)! } : {})}
                  onToggleFold={onToggleFold}
                  onToggleCollapse={onToggleCollapse}
                  {...(turn.role === "user" && exchangeOf.get(turn.key) ? { collapseKey: exchangeOf.get(turn.key)! } : {})}
                >
                  {/* Parked cards belong to the turn they were answered in —
                      whichever turn that was, streaming or long finished.
                      `streaming` is cleared at run end (run-controller's
                      `runEnding`), so gating on it made every resolved card
                      vanish from the transcript the moment its turn ended; T
                      parks the node into the turn's DOM and it stays
                      (T:14728-14742). These are the ones with no tool chip of
                      their own to sit under, so they go at the turn's tail. */}
                  {plan?.tail.length ? stack(plan.tail) : null}
                </Turn>
                </Fragment>
              );
            })}
            {/* THE ROW AND THE CARD, both (#27). T appends a red row per failure
                AND draws the actionable card for the newest one; the port
                suppressed the row the card duplicated, which left an API error
                or a session limit with no line at the end of the log saying the
                turn had stopped — "last line = the error" is the request. The
                row is the log entry, the card is what the user can act on. */}
            {state.trouble ? (
              <TroubleView
                trouble={state.trouble}
                messageShownAbove={newestErrorText(state.turns) === state.trouble.message.trim()}
                {...(what ? { what } : {})}
                {...(comebackPending !== undefined ? { comebackPending } : {})}
                {...(state.trouble.kind === "limit" && onLimitRetry
                  ? { onRetry: onLimitRetry, retryLabel: limitRetrying ? "Retrying\u2026" : LIMIT_RETRY_LABEL }
                  : {})}
                {...(state.trouble.kind === "limit" && limitSwitch ? { switchModel: limitSwitch } : {})}
              />
            ) : null}
            {/* THE RECAP LINE, last in the log (after the error row, if any):
                what happened while the reader was away is the newest thing
                said, so it goes where the newest thing goes. */}
            {recap ?? null}
            {trailing ?? null}
            {/* THE TAIL (#17). An OPEN card is an ordinary block at the end of
                the log, scrolled into view when it opens (not pinned over the
                transcript: user request 2026-10-23). The working line sits with
                it — "Waiting for your approval" and the thing to approve are one
                statement. Answered cards are NOT in here: they have already been
                parked back into their turn above, at the chip they answered. */}
            <div
              className={cn("chat-tailpin", openCards && "has-open")}
              ref={pin}
            >
              <CardStack
                rows={state.permissions}
                placement="open"
                placed={placedIds}
                liveMode={liveMode}
                pickerMode={pickerMode}
                actions={actions}
              />
              {state.working && !workingLineHidden(state.working, state.status, lastRowRunning && !hintOnLine) ? (
                <WorkingLine working={state.working} status={state.status} onStop={onStop} showStop={showLineStop} tasks={state.tasks} waitingOn={waitingSecretLabel(state.permissions)} bg={hintOnLine ? runControls : null} />
              ) : null}
            </div>
          </>
        )}
      </div>
      </WakeNewContext.Provider>
      {state.historyLoading || !settled ? null : (
        <JumpButton dir="down" shown={jumpState.down} toMsg={jumpState.downMsg} newCount={jumpState.downN} onJump={onJumpDown} />
      )}
    </div>
    </RunControlsContext.Provider>
  );
});

/** What the jump buttons point at. */
interface JumpState {
  up: boolean;
  down: boolean;
  /** ↓ goes to your last message (it is below you), not the end. */
  downMsg: boolean;
  /** Unread replies whose landing is above / below you (> 0 = that side's pill). */
  upN: number;
  downN: number;
}
const NO_JUMP: JumpState = { up: false, down: false, downMsg: false, upN: 0, downN: 0 };
/** A pill's landing: the NEW rule, a turn by index, or a wake rule by its key. */
type JumpTarget = "rule" | number | { wake: string };

/** The log's turn roots, index-aligned with `turns`. A stopped reply draws its
 *  "Stopped." note as a sibling root (not a turn); the NEW rule is not one. */
function turnEls(logEl: HTMLElement): HTMLElement[] {
  return Array.from(logEl.children).filter(
    (el) => el.classList.contains("turn") && !el.classList.contains("is-stop-note"),
  ) as HTMLElement[];
}

function targetEl(logEl: HTMLElement, els: HTMLElement[], t: JumpTarget): HTMLElement | null {
  if (typeof t === "object") {
    const key = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(t.wake) : t.wake.replace(/["\\]/g, "\\$&");
    return logEl.querySelector<HTMLElement>(`.chat-wakerule[data-wake-key="${key}"]`);
  }
  return t === "rule" ? logEl.querySelector<HTMLElement>(".chat-newrule") : (els[t] ?? null);
}

/** Your last message in the log, a line still waiting to be sent included
 *  (`.c-waiting-turn` is a `.turn.user` too); the "Interrupted by you" line is
 *  drawn as a note and is not one. */
function lastMine(logEl: HTMLElement): HTMLElement | null {
  const all = logEl.querySelectorAll<HTMLElement>(".turn.user");
  return all.length ? all[all.length - 1] : null;
}

/** The landing's flare on the message jumped to (`.is-anchored`'s halo), on the
 *  Web Animations API rather than a class: the row is React's, and a re-render
 *  mid-flare would strip a class it did not set. */
function flareEl(el: HTMLElement, still: boolean): void {
  if (typeof el.animate !== "function") return;
  const target = (el.querySelector(".bubble") as HTMLElement | null) ?? el;
  const accent =
    (typeof getComputedStyle === "function" ? getComputedStyle(target).getPropertyValue("--c-accent").trim() : "") ||
    "#d97757";
  const ring = `0 0 0 3px color-mix(in srgb, ${accent} 45%, transparent)`;
  const none = "0 0 0 3px transparent";
  target.animate(
    still
      ? [{ boxShadow: ring }, { boxShadow: ring }, { boxShadow: none }]
      : [{ boxShadow: none }, { boxShadow: ring, offset: 0.15 }, { boxShadow: ring, offset: 0.55 }, { boxShadow: none }],
    { duration: ANCHOR_FLARE_MS, easing: "ease-out" },
  );
}

/** One turn's parked cards: which segment each sits AFTER, plus the ones with
 *  nowhere better to go. */
export interface ParkPlan {
  /** segment index → the ids of the cards drawn immediately after it. */
  after: Map<number, string[]>;
  /** Card ids for the turn's tail. */
  tail: string[];
}

/**
 * WHERE A RESOLVED CARD PARKS (#18): immediately after the tool chip it
 * answered, in chronological position, every time.
 *
 * The port filed every parked card at the END of its turn, which is right when
 * the approval was the last thing that happened in the turn and arbitrary the
 * rest of the time — a Bash approved twenty chips ago showed its receipt under
 * the final paragraph, and the same conversation reloaded put it somewhere else
 * again because a later turn had become the live one.
 *
 * The chip is found in two steps, and the second is the one that works today:
 *   1. `row.toolUseId` against the segment's own `tool_use` id — exact, and the
 *      field the protocol layer is being asked to carry (agent.py already writes
 *      `tool_use_id` into the permission request; the poll's row shape drops it);
 *   2. otherwise the LAST not-yet-claimed tool segment of the same tool NAME.
 *      A turn's approvals arrive in the order the tools do, so walking the cards
 *      in arrival order and claiming chips left to right reconstructs the
 *      pairing for the ordinary case (one Bash, one Edit, one Write) and for
 *      repeats of the same tool.
 * A card that matches neither — an AskUserQuestion, a plan, an approval whose
 * chip never made it into the replayed transcript — goes to the turn's tail,
 * which is where it was before.
 */
export function parkPlan(
  turns: ChatState["turns"],
  rows: ChatState["permissions"],
): Map<string, ParkPlan> {
  const out = new Map<string, ParkPlan>();
  const claimed = new Map<string, Set<number>>();
  const planFor = (key: string): ParkPlan => {
    let plan = out.get(key);
    if (!plan) out.set(key, (plan = { after: new Map(), tail: [] }));
    return plan;
  };
  const takenFor = (key: string): Set<number> => {
    let taken = claimed.get(key);
    if (!taken) claimed.set(key, (taken = new Set<number>()));
    return taken;
  };
  const file = (key: string, at: number, id: string) => {
    takenFor(key).add(at);
    const plan = planFor(key);
    const list = plan.after.get(at);
    if (list) list.push(id);
    else plan.after.set(at, [id]);
  };
  // PASS 1 — THE EXACT CHIP, IN ANY TURN. `parkedIn` is the turn that was
  // streaming when the card was answered; a long run split by mid-run
  // follow-ups has its question chip in an EARLIER turn, and filing by
  // `parkedIn` alone sent the card to the newest turn's tail, after every
  // later chip. Every exact match is filed (and its chip marked taken) BEFORE
  // any name-match fallback runs, so a fallback row that happens to come first
  // in `rows` cannot take a chip another row names exactly.
  const placed = new Set<string>();
  for (const p of rows) {
    if (!p || !p.id || !p.decision || !p.toolUseId) continue;
    const wanted = p.toolUseId;
    for (const turn of turns) {
      if (turn.role !== "assistant") continue;
      const at = (turn.segments ?? []).findIndex((s) => s.kind === "tool" && s.id === wanted);
      if (at >= 0) {
        file(turn.key, at, p.id);
        placed.add(p.id);
        break;
      }
    }
  }
  // PASS 2 — the `parkedIn` / name-match fallback for the rest.
  for (const p of rows) {
    if (!p || !p.id || !p.decision) continue;
    if (placed.has(p.id) || !p.parkedIn) continue;
    const key = p.parkedIn;
    const plan = planFor(key);
    const turn = turns.find((t) => t.key === key);
    const segs = (turn && turn.role === "assistant" ? turn.segments : null) ?? [];
    const at = chipFor(segs, p, takenFor(key));
    if (at < 0) plan.tail.push(p.id);
    else file(key, at, p.id);
  }
  return out;
}

/** The index of the tool chip a card answered, or -1. See `parkPlan`. */
function chipFor(
  segs: readonly Segment[],
  row: ChatState["permissions"][number],
  taken: Set<number>,
): number {
  // TO WIRE (protocol): `PermissionRow.toolUseId`, from the permission
  // request's `tool_use_id` — permission_server.py already writes it into the
  // .req.json, agent.py's poll row just does not forward it. Read structurally
  // rather than off the type so this file does not have to land in the same
  // commit as `protocol/types.ts`; the name-match fallback below covers the
  // ordinary case until it arrives.
  const wanted = (row as { toolUseId?: string }).toolUseId;
  if (wanted) {
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.kind === "tool" && seg.id === wanted) return i;
    }
  }
  if (!row.tool) return -1;
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i];
    if (seg.kind === "tool" && seg.name === row.tool && !taken.has(i)) return i;
  }
  return -1;
}

/** The open cards' ids, in request order, as one string — the dependency for
 *  "a card the run is blocked on appeared". Exported for the test: the rule is
 *  per card MOUNT, and a count cannot express it (T:14652-14663). */
export function openCardIds(rows: ChatState["permissions"]): string {
  return openCardRows(rows)
    .map((p) => p.id)
    .join(",");
}

/** The newest assistant turn's key, or null — the one reply the fold rule
 *  leaves open (design.md §B). Exported for the test: "the last ASSISTANT
 *  turn", not "the last turn", because a note or an error row after a reply
 *  must not make that reply fold. */
/** WHICH TURNS WEAR "Worked for …" and what it says: the LAST assistant turn
 *  before the next user turn (a reply split by a follow-up or a card is still
 *  one piece of work), measured from that user turn. Never a streaming turn,
 *  and while a run is going the log's final turn is skipped too — more may
 *  still land on it. */
export function workedForPlan(
  turns: ChatState["turns"],
  running: boolean,
): Map<string, { workedFor: string; workedHint?: string }> {
  const out = new Map<string, { workedFor: string; workedHint?: string }>();
  let startTs: number | undefined;
  let last: AssistantTurn | null = null;
  const flush = (atEnd: boolean) => {
    if (last && !last.streaming && !(atEnd && running)) {
      const words = turnWorkedWords(startTs, last.segments ?? [], last.endedAt);
      if (words) {
        const first = (last.segments ?? []).find((seg) => seg && typeof seg.ts === "number");
        const hint = stampTitle(startTs ?? first?.ts);
        out.set(last.key, { workedFor: words, ...(hint ? { workedHint: hint } : {}) });
      }
    }
    last = null;
  };
  for (const t of turns) {
    if (t.role === "user") {
      flush(false);
      startTs = t.ts;
    } else if (t.role === "assistant") last = t;
  }
  flush(true);
  return out;
}

export function lastAssistantKey(turns: ChatState["turns"]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === "assistant") return turns[i].key;
  return null;
}

/** The last `role: "error"` row's key, which is the one the trouble card at the
 *  tail is reporting (the controller writes both in one patch). Exported for the
 *  test: the rule is "the newest error row is the card", not "any error row". */
export function lastErrorKey(turns: ChatState["turns"]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === "error") return turns[i].key;
  return null;
}

/** The trimmed text of the last `role: "error"` row, or null. */
function newestErrorText(turns: ChatState["turns"]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role === "error") return String(t.text ?? "").trim();
  }
  return null;
}

/** T:12885-12891 — compared as a string against what the render wrote rather
 *  than built into a selector: a uuid off a url is untrusted input, and
 *  `[data-msg="…"]` with a quote in it throws. */
/** The card node for a permission row. A `dataset` walk rather than an
 *  attribute selector, for the reason `findTurn` below is one: a row id is
 *  server-shaped and would have to be CSS-escaped to be safe in a selector,
 *  and there is never more than a handful of cards to walk. */
function findCard(log: HTMLElement | null, id: string): HTMLElement | null {
  if (!log) return null;
  for (const el of log.querySelectorAll<HTMLElement>("[data-perm-id]"))
    if (el.dataset.permId === id) return el;
  return null;
}

function findTurn(log: HTMLElement | null, uuid: string): HTMLElement | null {
  if (!log) return null;
  for (const el of log.querySelectorAll<HTMLElement>(".turn[data-msg]"))
    if (el.dataset.msg === uuid) return el;
  // An earlier copy of a message the usage limit made us send again, folded
  // into the bubble that got answered (`data-msg-aliases`, D1707).
  if (uuid)
    for (const el of log.querySelectorAll<HTMLElement>(".turn[data-msg-aliases]"))
      if ((el.dataset.msgAliases || "").split(" ").includes(uuid)) return el;
  return null;
}

/** The element in `turn`'s exchange — the turn and the turns after it, up to
 *  the next anchored (user) turn — that holds the first place `words` are
 *  said. Matched over the exchange's text as ONE string, whitespace collapsed
 *  and case folded, so words that rendered markdown split across elements
 *  (a code span, bold) still match; mapped back to the text node it starts
 *  in. Then the rest of the log below it (an anchor indexed before a bubble
 *  the chat draws between them still names the right words), then the first
 *  word alone in the exchange — those two only when `wide`, once the opened
 *  fold has had its time to draw. Null when nothing says them. */
function findWords(turn: HTMLElement, words: string, wide: boolean): HTMLElement | null {
  const want = words.toLowerCase().replace(/\s+/g, " ").trim();
  const exchange = flatText(turn, true);
  const tries: [() => ReturnType<typeof flatText>, string][] = [[() => exchange, want]];
  if (wide) tries.push([() => flatText(turn, false), want], [() => exchange, want.split(" ")[0] ?? ""]);
  for (const [text, w] of tries) {
    if (w.length < 2) continue;
    const { flat, at } = text();
    const i = flat.indexOf(w);
    if (i >= 0) return at(i)?.parentElement ?? null;
  }
  return null;
}

/** The longest stretch the wide pass folds (characters): past it, a huge
 *  log's tail is not worth a frame. */
const WIDE_SCAN_CAP = 400_000;

/** The text from `turn` on — to the next anchored turn when `exchange`, else
 *  to the end of the log (at most `WIDE_SCAN_CAP` characters) — as one folded
 *  string (whitespace runs collapsed, case folded), and where each text node
 *  starts in it. One pass per node, joined once: no per-character work. */
function flatText(turn: HTMLElement, exchange: boolean): { flat: string; at: (i: number) => Text | null } {
  const nodes: Text[] = [];
  const starts: number[] = [];
  const parts: string[] = [];
  let len = 0;
  let space = true;
  for (let el: Element | null = turn; el && (exchange || len < WIDE_SCAN_CAP); el = el.nextElementSibling) {
    if (exchange && el !== turn && el.matches(".turn[data-msg]")) break;
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      let t = (n.nodeValue ?? "").toLowerCase().replace(/\s+/g, " ");
      if (space && t.startsWith(" ")) t = t.slice(1);
      if (!t) continue;
      nodes.push(n as Text);
      starts.push(len);
      parts.push(t);
      len += t.length;
      space = t.endsWith(" ");
    }
  }
  const flat = parts.join("");
  const at = (i: number): Text | null => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return nodes[lo] ?? null;
  };
  return { flat, at };
}

function scrollToAnchor(el: HTMLElement, still: boolean): void {
  try {
    el.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
  } catch {
    el.scrollIntoView(); // an engine that takes no options object
  }
}

/** Hold the anchored turn in view while the transcript finishes settling, and
 *  only while it has actually drifted OUT of view — a turn that is merely
 *  off-centre has already done its job. Any deliberate scroll cancels the rest
 *  outright: once the reader has taken the wheel, nothing here may take it back
 *  (T:12902-12945). */
function settleAnchor(wrap: HTMLElement, el: HTMLElement, still: boolean): () => void {
  const timers: number[] = [];
  const stop = () => {
    for (const t of timers) window.clearTimeout(t);
    timers.length = 0;
    for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"])
      wrap.removeEventListener(ev, stop);
  };
  for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"])
    wrap.addEventListener(ev, stop, { passive: true });
  const last = ANCHOR_SETTLE_MS[ANCHOR_SETTLE_MS.length - 1];
  for (const delay of ANCHOR_SETTLE_MS) {
    timers.push(
      window.setTimeout(() => {
        if (!el.isConnected) return stop();
        // Out of the scroller's box, not merely off its centre.
        const box = wrap.getBoundingClientRect();
        const seen = el.getBoundingClientRect();
        if (seen.bottom <= box.top || seen.top >= box.bottom) scrollToAnchor(el, still);
        if (delay === last) stop();
      }, delay),
    );
  }
  return stop;
}

/** While `history` is in flight. The SHAPE of a conversation, not a grey block:
 *  a right-aligned prompt and a reply behind the avatar, so the column does not
 *  jump when the real turns land. */
function HistorySkeleton() {
  return (
    <div className="chat-skeleton" aria-hidden="true">
      {[0, 1].map((i) => (
        <div key={i} className="chat-skeleton">
          <div className="chat-skeleton-row is-user">
            <Skeleton className="h-8 w-1/2 rounded-2xl" />
          </div>
          <div className="chat-skeleton-row">
            <Skeleton className="size-6 shrink-0 rounded-full" />
            <div className="flex w-full flex-col gap-2">
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export default Transcript;
