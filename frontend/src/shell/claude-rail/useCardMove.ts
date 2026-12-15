// THE HEAD DRAG THAT MOVES A PINNED RAIL WINDOW (rail-move-lib header; owner,
// 2026-11-17). ONE copy for the four chassis — RailPeek (the list's card and
// the favourite's), DoorCard (Tasks / Bots / Git), BotPeek and the + card's
// Modal popover (through ClaudeRail) — so the grab cannot drift between them.
//
// The breakout window's drag (shell/breakout/BreakoutCards `FloatingCard`):
// a press on the head (not on a control) arms it, the pointer is captured,
// moves are coalesced to one write per animation frame, the box is clamped
// fully inside the viewport. Ours waits
// for MOVE_THRESHOLD_PX of travel before the card leaves its dock, so a plain
// click or double-click on the head never moves it, and swallows the click a
// real drag ends with. While a drag is on, the page's frames take no pointer
// (`.rail-card-moving` on <html>; the app page seam's own trick, app-page.css)
// and nothing selects.
//
// The handlers go on the card's BOX (the fixed element that moves): a press
// is read against the head by selector (rail-move-lib `headPress`), and only
// a press inside the box's own DOM counts — React carries a portaled menu's
// press up the card's tree, the DOM does not.
//
// THE EDGE MAGNET (owner, 2026-11-17; design.md "Round 3 rulings" B9): within
// EDGE_SNAP_PX the dragged box lands flush with an edge of the other window's
// card (docked or floating, while it is up — rail-move-store `windowBox`) or
// of the viewport — or centred on either (owner, 2026-11-18: "top bottom
// left right middle everywhere") — each axis on its own, with the dashed
// guides along every line it stands on (card-snap) until the release. A
// pin's drag lines up with the NEAREST OTHER PIN, whichever section (owner,
// 2026-11-24, many pins; rail-move-store `magnetBox`).
//
// MANY PINS (rail-slots-lib; owner, 2026-11-24): a pinned card moves under
// its OWN key — its pin's id (`pinId`), never its window's —
// so each pin has its own position, its own drag and its own place in the
// stacking (an inline z-index, `z`, last pressed on top). A pin whose mark
// goes (its ×) keeps the box it last drew while it fades out, and never
// falls back to the dock.
//
// "BACK WHERE I LEFT IT" (owner, 2026-11-17, B10): the stored position is the
// spot the reader dragged to, and a window that shrinks does NOT rewrite it —
// each chassis draws `floatPlacement(pos, size, viewport)` again as the
// window resizes, squeezed while the room is short and back at its spot when
// the room returns. A drag that starts from a squeezed box starts from the
// box as drawn, so its release commits that.
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { flushSync } from "react-dom";
import type { Size } from "./rail-move-lib";
import {
  DRAG_TO_PIN_HINT,
  MOVE_CONTROL_SELECTOR,
  clampPos,
  headPress,
  isFloating,
  pastThreshold,
  raised,
  snapEdges,
  viewportOf,
  type MoveTarget,
  type Pos,
  type RailWindow,
} from "./rail-move-lib";
import {
  PIN_Z_TOP,
  commitWindowBox,
  commitWindowPos,
  noteFrontWindow,
  pinZ,
  sectionFloats,
  setLiveWindowPos,
  subscribeWindowPos,
  useFrontWindow,
  magnetBox,
  windowPos,
  windowSize,
  type MoveKey,
} from "./rail-move-store";
import type { Box } from "./rail-peek-lib";
import { setSnapGuides } from "./card-snap";
import { isADetached } from "@platform/lib/last-chat";
import { setDetachedSize } from "@shell/workspace/panel-width";

/** WHERE A FLOATING CARD IS DRAWN THIS RENDER: `box` as its chassis placed
 *  it, moved to the window's position now (`pos`, inside the viewport) — or
 *  `box` itself for a card that does not float. */
export function drawnBox<B extends { left: number; top: number; width: number; height: number }>(box: B | null, pos: Pos | null): B | null {
  if (!box || !pos) return box;
  const at = clampPos(pos, box, viewportOf(typeof window === "undefined" ? undefined : window));
  return at.left === box.left && at.top === box.top ? box : { ...box, left: at.left, top: at.top };
}

/** On <html> while a rail card's GRIP is held (a resize): a pin the resized
 *  non-pin pushes follows it frame by frame, with no glide (claude-rail.css;
 *  owner, 2026-11-19: "when we resize the non-pin window the movement of
 *  pinned windows based on that is a bit sluggish and not responsive"). The
 *  glide is for a push that arrives all at once — a window opening or
 *  closing; under a drag it trailed the edge by the transition's length. */
export const RESIZING_CLASS = "rail-card-resizing";
let resizers = 0;
/** A grip went down (`true`) or came up (`false`); counted, so two cards
 *  cannot clear each other's. */
export function setRailResizing(on: boolean): void {
  resizers = Math.max(0, resizers + (on ? 1 : -1));
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle(RESIZING_CLASS, resizers > 0);
}
/** `resizing`: this card's grip is held. Lowered on release and on unmount. */
export function useRailResizing(resizing: boolean): void {
  useEffect(() => {
    if (!resizing) return;
    setRailResizing(true);
    return () => setRailResizing(false);
  }, [resizing]);
}

/** On <html> while a card is being moved: frames take no pointer, nothing
 *  selects (claude-rail.css). */
const MOVING_CLASS = "rail-card-moving";

const NO_HINT: Record<string, string> = {};

export interface CardMove {
  /** Pinned AND placed by the reader: the card stands at `pos`, not beside
   *  the rail. */
  floating: boolean;
  /** The window's position while floating, else null. */
  pos: Pos | null;
  /** A drag is moving the card now. */
  dragging: boolean;
  /** For the box: ` is-movable` (pinned: the head grabs), ` is-floating`,
   *  ` is-dragging`, ` is-front` (pressed last, rail-move-lib `raised`) —
   *  "" while none applies, so a card with nothing to move renders as it was. */
  className: string;
  /** For a CHAT's box (D1641): the head row's caption where a press would
   *  grab it — "Click and drag to pin the chat" on a non-pin, "…to move…" on
   *  a pinned one — and nowhere else in the box (platform/lib/hints
   *  `data-hint-grab`). Empty while the head grabs nothing. */
  grabHint: Record<string, string>;
  /** A FREE PIN'S z-index (rail-move-store `pinZ`: last pressed on top), for
   *  the box's inline style; null for every other card (its class rules). */
  z: number | null;
  /** What this card moves under: its pin's id (free pins), else its window. */
  key: MoveKey;
  /** The box's pointerdown (bubble phase). */
  onPointerDown(e: ReactPointerEvent<HTMLElement>): void;
  /** Any press inside the card (its capture handler): this window is on top. */
  notePress(): void;
  /** Where the window now stands for good (a left or top resize moved it),
   *  or docked (`null`). */
  setPos(pos: Pos | null): void;
  /** WHERE THIS CARD FLOATS, read live (a placement outside render: a resize,
   *  a scroll) — its key's position, or, for a free pin whose mark has gone
   *  (its ×, while it fades), the spot it had. */
  at(): Pos | null;
  /** …and its frozen size (free pins), the same way. */
  size(): Size | null;
  /** A FREE PIN'S BOX, WHOLE (a resize's release): its frozen box now.
   *  `changed`: which sides the resize moved, against its drag's start. */
  commitBox(box: Box, changed?: { width: boolean; height: boolean }): void;
}

interface Drag {
  sx: number;
  sy: number;
  left: number;
  top: number;
  width: number;
  height: number;
  pointerId: number;
  el: HTMLElement;
  moved: boolean;
  latest: Pos | null;
  raf: number;
}

/** The element a press landed on (a text node's parent). */
function elementOf(t: EventTarget | null): (MoveTarget & Node) | null {
  const n = t as (Node & Partial<MoveTarget>) | null;
  if (!n) return null;
  if (typeof n.closest === "function") return n as MoveTarget & Node;
  const p = n.parentElement as (Node & Partial<MoveTarget>) | null | undefined;
  return p && typeof p.closest === "function" ? (p as MoveTarget & Node) : null;
}

/** `.rail-card-moving` on <html> (header) — also the panel chat's drag-out's
 *  (shell/workspace panel-detach), which moves a pin from outside its card. */
export function setCardMoving(on: boolean): void {
  const cl = typeof document === "undefined" ? null : document.documentElement?.classList;
  if (!cl) return;
  if (on) cl.add(MOVING_CLASS);
  else cl.remove(MOVING_CLASS);
}

/** A real drag ends with a click on whatever the pointer came up over (the
 *  head's title, a seat): that click was the drag's, not a press. */
export function swallowNextClick(): void {
  if (typeof window === "undefined") return;
  const swallow = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
    off();
  };
  const off = () => window.removeEventListener("click", swallow, true);
  window.addEventListener("click", swallow, true);
  // No click came (the pointer came up off the card): forget it.
  window.setTimeout(off, 0);
}

export function useCardMove(o: {
  win: RailWindow;
  /** The pin this card is (platform/lib last-chat — a section A
   *  word, `fav:<key>`, `bot:<id>`), or null while it is a non-pin. A card
   *  pinned by its head's drag (`dragPins`) has it from the render its pin's
   *  press flushes, and the drag carries on under it. */
  pinId?: MoveKey | null;
  /** The window is PINNED (held) on this card: its head grabs. */
  movable: boolean;
  /** The card's head (rail-move-lib `RAIL_HEAD_SELECTOR`,
   *  `POPOVER_HEAD_SELECTOR`). */
  headSelector: string;
  /** What the card shows while it is up (any stable key), null while it is
   *  down: a card COMING UP, or swapping what it shows, takes the front — a
   *  hover's preview included, which otherwise opened beside the rail UNDER a
   *  window floating there (owner, 2026-11-17: "if there are two windows …
   *  they overlap"). */
  shown?: string | null;
  /** A NON-PIN'S HEAD DRAG PINS IT (owner, 2026-11-24: "if i move the window
   *  we pin it, like from the topbar … when i click and drag the whole
   *  topbar, that should pin it"): the card's own pin press —
   *  what its pin icon does on a card that is not pinned — or null on one
   *  that has none to give (pinned already, or not up). Called once, when a
   *  head drag on the non-pin passes the threshold: the card is frozen where
   *  it stands and the drag carries on with it as the pin. A plain click on
   *  the head never gets that far, so a click stays a preview. */
  dragPins?: (() => void) | null;
}): CardMove {
  const { win, headSelector } = o;
  // FREE PINS (rail-slots-lib): a pinned window is frozen where it stood, so
  // it always floats and nothing docks it but its unpin.
  const pinId = o.pinId ?? null;
  const key: MoveKey = pinId ?? win;
  const shown = o.shown ?? null;
  const movable = o.movable;
  // A card coming up, or swapping what it shows, goes on top — a pin over
  // the other pins too.
  const frontPin = movable ? pinId : null;
  useEffect(() => {
    if (shown !== null) noteFrontWindow(win, frontPin);
  }, [shown, win, frontPin]);
  // THE BOX A FREE PIN LAST HAD (header "MANY PINS"): its mark going (its ×)
  // must not send the card it still draws while fading back to the dock —
  // nor anywhere else. Kept per key: a card that changes pins starts afresh.
  const had = useRef<{ key: MoveKey; pos: Pos | null; size: Size | null }>({ key, pos: null, size: null });
  const at = (): Pos | null => {
    const pos = windowPos(key);
    if (pos === null && had.current.key === key && had.current.pos) return had.current.pos;
    had.current = { key, pos, size: windowSize(key) };
    return pos;
  };
  const size = (): Size | null => {
    const s = windowSize(key);
    if (s === null && had.current.key === key && windowPos(key) === null) return had.current.size;
    return s;
  };
  // Read live only while this card can float: a drag's every frame would
  // otherwise re-render every card of both windows. The other window counts
  // only as "does it float" (the stacking).
  const otherWin: RailWindow = win === "a" ? "b" : "a";
  const pos = useSyncExternalStore(
    subscribeWindowPos,
    () => (movable ? at() : null),
    () => null,
  );
  const otherFloats = useSyncExternalStore(
    subscribeWindowPos,
    () => sectionFloats(otherWin),
    () => false,
  );
  const front = useFrontWindow();
  const floating = isFloating({ movable, pos });
  const z = useSyncExternalStore(
    subscribeWindowPos,
    () => (pinId !== null && movable ? pinZ(pinId) : null),
    () => null,
  );
  const [dragging, setDragging] = useState(false);
  const drag = useRef<Drag | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const dragPins = !movable ? (o.dragPins ?? null) : null;
  const now = useRef({ movable, headSelector, dragPins, key });
  now.current = { movable, headSelector, dragPins, key };

  const finish = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    stop.current?.();
    stop.current = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    if (!d.moved) return;
    // The magnet's guides go with the drag: release, cancel or unmount.
    setSnapGuides([], []);
    setCardMoving(false);
    setDragging(false);
    try {
      if (d.el.hasPointerCapture?.(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
    } catch {
      // The box left the page under the drag: nothing holds the pointer.
    }
    // Under the key the card moves under now: a non-pin its head's drag
    // pinned took its pin's id in the press's render (`dragPins`).
    const k = now.current.key;
    if (commit && d.latest) {
      commitWindowPos(k, d.latest);
      swallowNextClick();
    } else setLiveWindowPos(k, null);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if ((!now.current.movable && !now.current.dragPins) || e.button !== 0 || drag.current) return;
    const box = e.currentTarget;
    const el = elementOf(e.target);
    if (!el || !box.contains(el) || headPress(el, now.current.headSelector) !== "head") return;
    const r = box.getBoundingClientRect();
    const d: Drag = {
      sx: e.clientX,
      sy: e.clientY,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      pointerId: e.pointerId,
      el: box,
      moved: false,
      latest: null,
      raf: 0,
    };
    drag.current = d;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointerId || drag.current !== d) return;
      const dx = ev.clientX - d.sx;
      const dy = ev.clientY - d.sy;
      if (!d.moved) {
        if (!pastThreshold(dx, dy)) return;
        // A NON-PIN LEAVING ITS DOCK IS PINNED FIRST (`dragPins`): its own
        // pin press freezes it where it stands — the mark, the role and the
        // box — and from this frame on the drag moves a pin. One that can no
        // longer be pinned (it went under the press) is not dragged.
        if (!now.current.movable) {
          const pin = now.current.dragPins;
          if (!pin) {
            finishRef.current(false);
            return;
          }
          // In one synchronous pass, as the pin icon's click is: this is a
          // native listener, and a pin spread over two renders showed the
          // chat in both of its window's slots for a frame.
          flushSync(pin);
          // The press pinned nothing (its card had no task to pin): no drag —
          // the window's position is not this card's to move.
          if (!now.current.movable) {
            finishRef.current(false);
            return;
          }
        }
        d.moved = true;
        setDragging(true);
        setCardMoving(true);
        try {
          d.el.setPointerCapture?.(d.pointerId);
        } catch {
          // A pointer the browser no longer tracks: the window listeners
          // still follow it.
        }
        try {
          window.getSelection?.()?.removeAllRanges();
        } catch {
          // No selection API: nothing was selected.
        }
      }
      const size = { width: d.width, height: d.height };
      const view = viewportOf(window);
      // THE EDGE MAGNET (header): flush with the other window's card — the
      // nearest other pin — or the viewport, an edge or the
      // middle, within EDGE_SNAP_PX, the guides along every line the box now
      // stands on.
      const asked = clampPos({ left: d.left + dx, top: d.top + dy }, size, view);
      const other = magnetBox(otherWin, true, { self: now.current.key, box: { ...asked, ...size } });
      const snapped = snapEdges(asked, size, other, view);
      d.latest = snapped.pos;
      setSnapGuides(snapped.x, snapped.y);
      if (!d.raf) {
        d.raf = requestAnimationFrame(() => {
          d.raf = 0;
          if (drag.current === d && d.latest) setLiveWindowPos(now.current.key, d.latest);
        });
      }
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointerId) return;
      finishRef.current(ev.type !== "pointercancel" || d.moved);
    };
    const lost = () => finishRef.current(true);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    box.addEventListener("lostpointercapture", lost);
    stop.current = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      box.removeEventListener("lostpointercapture", lost);
    };
  };

  // The pin went under the drag (the pin icon by keyboard, a close): the drag
  // goes with it, unsaved. And an unmount ends it the same way.
  useEffect(() => {
    if (!movable) finishRef.current(false);
  }, [movable]);
  useEffect(() => () => finishRef.current(false), []);

  // NOT RE-CLAMPED AS THE WINDOW RESIZES (owner, 2026-11-17: "back where I
  // left it"; header): the stored spot stands, and each chassis draws the box
  // squeezed inside the viewport (rail-move-lib `floatPlacement`) until the
  // room returns.

  // A FREE PIN stands in the pins' own stacking (`z`): on top of them is
  // `is-front`. Every other card: last pressed window on top, as ever.
  const freePin = floating;
  const pinTop = freePin && z === PIN_Z_TOP;
  const isFront = freePin ? pinTop : raised({ win, front, anyFloating: floating || otherFloats });
  return {
    floating,
    pos: floating ? pos : null,
    dragging,
    className:
      // …and a non-pin whose head drag pins it (`dragPins`) grabs the same way.
      (movable || dragPins ? " is-movable" : "") +
      (floating ? " is-floating" : "") +
      (dragging ? " is-dragging" : "") +
      (isFront ? " is-front" : "") +
      // A FREE PIN (rail-slots-lib): under the non-pins, and never dimmed by a
      // ring's hover row (claude-rail.css).
      (freePin ? " is-free-pin" : ""),
    grabHint:
      (movable || dragPins) && !dragging
        ? {
            "data-hint": dragPins ? DRAG_TO_PIN_HINT : "Click and drag to move the chat",
            "data-hint-grab": headSelector,
            "data-hint-grab-not": MOVE_CONTROL_SELECTOR,
          }
        : NO_HINT,
    z: freePin ? z : null,
    key,
    onPointerDown,
    notePress: () => {
      noteFrontWindow(win, now.current.movable ? pinId : null);
    },
    setPos: (p) => commitWindowPos(key, p),
    at,
    size,
    commitBox: (box, changed) => {
      const before = windowSize(key);
      commitWindowBox(key, box);
      // A CHAT DRAGGED OUT OF THE WORKSPACE'S PANEL (owner, 2026-12-07:
      // "remember size"; last-chat `isADetached`): the size the reader
      // resized it to is the next drag-out's (panel-width `setDetachedSize`)
      // — only the side the resize changed (against the drag's start, else
      // the frozen size): a side drawn squeezed by a small viewport keeps the
      // remembered one.
      if (!isADetached(key)) return;
      setDetachedSize(box, {
        width: changed?.width ?? !(before && box.width === before.width),
        height: changed?.height ?? !(before && box.height === before.height),
      });
    },
  };
}
