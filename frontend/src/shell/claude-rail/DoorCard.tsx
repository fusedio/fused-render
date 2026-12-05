// WINDOW A'S CHASSIS FOR A NAV DOOR'S CARD (owner, 2026-11-07 / 2026-11-09):
// the Tasks card (TasksPeek), and the Bots and Git cards that stood beside it
// (their components are gone; their stores remain), are one kind of
// thing — a page's content in window A's frame, off one of the rail's nav
// doors — and this is the frame: everything that is not the content. It was
// the Tasks card's body until the Bots card wanted the very same behaviour
// ("make sure window A behaviour is like Tasks' behaviour, and you cover all
// edge cases"): one code path, so the two cannot drift.
//
// WHAT IT DOES, for the store it is given (door-card-store):
//   - registers a card while `enabled` (a Bots card only where the server
//     offers Bots), and says whether it has ROOM beside
//     the rail; none, and the door is a plain link until the window, the rail
//     or the row changes shape (FavouritePeek's rule);
//   - a PREVIEW never outlives its rail; a pinned card follows the reader to
//     the next page's rail;
//   - stands left of the rail, its top level with the door, at WINDOW A'S
//     SIZE — the remembered `canvasRailPeek` (rail-peek-lib `railCardSize`),
//     which its grips write too — clamped inside the row and keeping CLEAR of
//     window B's box (`favBox`, rail-slots-lib `placeColumn`), never closing it;
//   - the rail card's classes (`.claude-rail-peek`, claude-rail.css), its
//     two-frame show and fade, bridge and safe cone, inert while hidden;
//   - a press inside pins a preview (PeekIntent `pressStart`) and is the
//     content's to claim (`onClaim`); which focus holds the card (an
//     editable, a popup, the keyboard); Escape closes a PREVIEW (a pinned
//     card closes by its ×, the door or Open only), on the card and, with the
//     focus nowhere, on the document;
//   - THE KEYBOARD IS NEVER LEFT ON THE BODY: a card that shuts with the
//     focus inside hands it to the door; a sub-view (a chat) opening over the
//     list puts it on Back (`backRef`); Back puts it on the × (`closeRef`);
//     the door's Enter lands it on Back, else the × (the store's focuser).
//
// THE CONTENT draws the head and body through `children(api)`: `visible`,
// `pinned`, `close`, `openPage`, the two focus refs, and `onSubEscape` for a
// chat's own Escape. Its hooks live in the content component, which reads
// the store itself for `up` (the open chat resets on any close, and the
// content mounts on the first opening and stays).
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { navigateUrl } from "@platform/lib/router";
import { getUiLayout, patchUiLayout, subscribeUiLayout } from "@platform/lib/ui-layout";
import type { DoorCardStore } from "./door-card-store";
import { useFavPeekState } from "./fav-peek-store";
import { publishWindowABox, setSnapGuides } from "./card-snap";
import { viewPress } from "./rail-pin-lib";
import {
  FLOAT_GRIPS,
  RAIL_HEAD_SELECTOR,
  floatPlacement,
  floatResize,
  isDockEdge,
  snapResize,
  viewportOf,
  type MoveEdge,
} from "./rail-move-lib";
import { freezeFromDock, magnetBox, usePusher, useWindowBox } from "./rail-move-store";
import { drawnBox, useCardMove, useRailResizing } from "./useCardMove";
import { placeColumn } from "./rail-slots-lib";
import {
  PEEK_MAX_WIDTH,
  PEEK_MIN_HEIGHT,
  PEEK_MIN_WIDTH,
  bottomClear,
  dragResize,
  inSafeCone,
  railCardSize,
  rowOf,
  type Box,
  type ResizeEdge,
} from "./rail-peek-lib";

const ALL_GRIPS: readonly ResizeEdge[] = ["l", "t", "b", "tl", "bl"];

/** A door's box at the top of `rail`: where a held card with no door and no
 *  box of its own stands (`standsWithoutDoor`). */
function railTop(rail: HTMLElement): DOMRect {
  const r = rail.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: 0, right: r.right, bottom: r.top, x: r.left, y: r.top, toJSON: () => ({}) } as DOMRect;
}

/** Window A's size as remembered (header). */
function cardSize(): { width: number; height: number } {
  return railCardSize(getUiLayout().canvasRailPeek ?? null);
}

export interface DoorCardApi {
  /** Drawn and shown (placed, on, with room). */
  visible: boolean;
  /** Pinned by a press (the door's or one inside). */
  pinned: boolean;
  /** The ×: hands the keyboard to the door and puts the card down. */
  close(): void;
  /** Open: the page itself (`href` unless another is given); the card goes
   *  once the hop went (a leave guard may refuse it — FavouritePeek's rule).
   *  Resolves false when refused. */
  openPage(href?: string): Promise<boolean>;
  /** The head's × — the keyboard's seat with the list up. */
  closeRef: RefObject<HTMLButtonElement>;
  /** The chat head's Back — the keyboard's seat with a chat up. */
  backRef: RefObject<HTMLButtonElement>;
  /** A chat's own Escape, let through: closes a preview, never a pinned card. */
  onSubEscape(): void;
  /** THE PIN ICON (rail-pin-lib): the card's pin (`held`) and its toggle,
   *  for the content's head (RailPinButton). */
  pin: { pinned: boolean; onToggle: () => void };
}

export interface DoorCardProps {
  store: DoorCardStore;
  /** The door's page: where a press with no room goes, Open's default. */
  href?: string;
  /** A door with no page of its own (the Git door): what a press that found
   *  no room does instead of navigating to `href` (the page's Git panel). */
  onNoRoomPress?: () => void;
  /** The card's own class beside `.claude-rail-peek` (its CSS hook). */
  className: string;
  ariaLabel: string;
  /** The rail the card stands beside, where the content says (the Git card:
   *  the rail whose door opened it). Absent: the top rail
   *  (`useFavPeekState().rail`), and a PREVIEW never outlives it. Given, the
   *  content owns that rule (git-peek-store `forgetGitCardRail`). */
  rail?: HTMLElement | null;
  /** Only where the content can exist at all (default true). Off: no card is
   *  registered and the door stays a plain link. */
  enabled?: boolean;
  /** A sub-view (a chat) is open over the list: the keyboard's seat is Back. */
  subOpen: boolean;
  /** A press, click or key inside (React's capture phase, across portals):
   *  the content's claim (task-peek-store `notePressInCard`). */
  onClaim?: () => void;
  /** Shown or hidden, as it changes (the content's read marks, its chat's
   *  `smallCardShown`). */
  onVisible?: (visible: boolean) => void;
  /** A HELD card whose door the rail stops drawing keeps standing where it
   *  stood (the Tasks card in a workspace: the open panel takes the Tasks
   *  door away, WS-49). Off: the card waits, hidden, for its door. */
  standsWithoutDoor?: boolean;
  children: (api: DoorCardApi) => ReactNode;
}

export function DoorCard({
  store,
  href,
  onNoRoomPress,
  rail: railProp,
  className,
  ariaLabel,
  enabled = true,
  subOpen,
  onClaim,
  onVisible,
  standsWithoutDoor = false,
  children,
}: DoorCardProps) {
  const on = enabled;
  const card = store.useCard();
  // …and window B's box (`favBox`): this card is window A's and keeps CLEAR
  // of the favourite's or the bot's card — above it in the rail's column,
  // else over it (rail-slots-lib `placeColumn`) — never closes it (owner,
  // 2026-11-08).
  const fav = useFavPeekState();
  const favBox = fav.favBox;
  const rail = railProp === undefined ? fav.rail : railProp;
  const railGiven = railProp !== undefined;
  const intent = store.intent();
  // HOVER / TEMP / PIN (rail-pin-lib): a press makes the card temp and only
  // its pin holds it.

  // A card stands behind every rail's door while enabled (the store's
  // `ready`); off, nothing shows.
  useEffect(() => (on ? store.registerCard() : undefined), [on, store]);
  useEffect(() => {
    if (!on) store.close();
  }, [on, store]);

  // NO ROOM beside this rail: the door is a plain link until the window, the
  // rail or the row it stands in changes shape (FavouritePeek's rule).
  const [noRoom, setNoRoom] = useState(false);
  useEffect(() => store.setRoom(!noRoom), [noRoom, store]);
  useEffect(() => {
    setNoRoom(false);
    const re = () => setNoRoom(false);
    window.addEventListener("resize", re);
    const ro = rail && typeof ResizeObserver !== "undefined" ? new ResizeObserver(re) : null;
    if (rail && ro) {
      ro.observe(rail);
      const r = rowOf(rail);
      if (r) ro.observe(r);
    }
    return () => {
      window.removeEventListener("resize", re);
      ro?.disconnect();
    };
  }, [rail]);
  // …and when window B moves or goes (its box is part of the room; ClaudeRail
  // does the same for the list's card).
  useEffect(() => {
    setNoRoom(false);
  }, [favBox]);
  // A PREVIEW NEVER OUTLIVES ITS RAIL; a pinned card follows the reader to the
  // next page's rail (header). With the pin (rail-pin-lib `hopKeeps`), only a
  // HELD card follows: a temp one goes with the hop too.
  const railWas = useRef(rail);
  useEffect(() => {
    if (railWas.current === rail) return;
    railWas.current = rail;
    const s = store.state();
    if (!railGiven && !s.held) store.close();
  }, [rail, store, railGiven]);

  const up = on && card.up;
  // A PINNED WINDOW MOVES (rail-move-lib; owner, 2026-11-17): every door card
  // is window A's. Pinned and dragged by its head, it FLOATS at the window's
  // position — kept through a swap to a ring, another door or the + card.
  // FREE PINS (many pins, 2026-11-24): at ITS OWN pin's box, under its word
  // (the store's `pinWord`) — every door card a pin of its own.
  const togglePinRef = useRef<() => void>(() => {});
  const move = useCardMove({
    win: "a",
    pinId: store.pinWord,
    movable: card.held,
    headSelector: RAIL_HEAD_SELECTOR,
    shown: up ? String(card.seq) : null,
    // A non-pin's head drag pins it (useCardMove `dragPins`): the pin icon's
    // own press (`togglePin`, below).
    // …never beside the workspace's panel (rail-panel.ts): A does not pin.
    dragPins: !card.held && up ? () => togglePinRef.current() : null,
  });
  const floatingRef = useRef(false);
  floatingRef.current = move.floating;
  // FREE PINS (rail-slots-lib): pinned, the card is frozen at the box its own
  // pin's id holds (its word; many pins, 2026-11-24); not pinned, it shares the rail's column with window
  // B's non-pin and pushes the pins it would cover.

  // WHERE IT STANDS (header): left of the rail, its top level with the rail's
  // door, at window A's size, clamped inside the row.
  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const boxRef = useRef<Box | null>(null);
  boxRef.current = box;
  const [shownOn, setShownOn] = useState(false);
  const row = useMemo(() => rowOf(rail), [rail]);
  const railLeft = useRef(0);
  // The door this card stands by — one still in the document (a door taken
  // off the rail leaves nothing to stand by).
  const doorNow = (): HTMLElement | null => {
    const d = store.doorOf(rail);
    return d && d.isConnected !== false ? d : null;
  };
  // A door drawing (or going) places the card again (the store says so: a
  // registration renders nothing of this card's by itself) — a card restored
  // pinned before its door was drawn finds it the moment it is.
  const [, setDoorTick] = useState(0);
  useEffect(() => store.subscribeDoors?.(() => setDoorTick((n) => n + 1)), [store]);
  const door = doorNow();
  // A HELD card whose door is not drawn keeps the box it last stood in
  // (`standsWithoutDoor`): the workspace's Tasks card pinned while the
  // open panel takes the rail's Tasks door away (WS-41, WS-49) — it stands,
  // and is level with its door again once the panel closes. Such a card with
  // no box yet (restored pinned on a load with the panel open) stands at the
  // rail's top meanwhile.
  const keepsBox = standsWithoutDoor && card.held;
  const want = up && !noRoom && !!rail && (!!door || keepsBox);
  const place = (): Box | null => {
    // FLOATING: at the window's position, window A's size, inside the
    // viewport; never "no room" (rail-move-lib).
    const at = floatingRef.current ? move.at() : null;
    if (at) return floatPlacement(at, move.size() ?? cardSize(), viewportOf(window));
    const door = doorNow();
    if (standsWithoutDoor && rail && !door && store.state().held && boxRef.current) return boxRef.current;
    // The doorless held card with no box yet: anchored at the rail's top.
    const d: Pick<HTMLElement, "getBoundingClientRect"> | null =
      door ?? (standsWithoutDoor && rail && store.state().held ? { getBoundingClientRect: () => railTop(rail) } : null);
    if (!rail || !d || !row) return null;
    const r = rail.getBoundingClientRect();
    railLeft.current = r.left;
    const size = cardSize();
    return placeColumn(d.getBoundingClientRect(), r, row.getBoundingClientRect(), favBox, {
      width: size.width,
      maxHeight: size.height,
    });
  };
  // No room: the card goes and the door is a link (above) — and a PRESS that
  // found none takes the link's own way to the page.
  const lostRoom = (atOpen: boolean) => {
    const pressed = atOpen && store.state().pinned;
    store.close();
    setNoRoom(true);
    if (!pressed) return;
    if (onNoRoomPress) onNoRoomPress();
    else if (href) void navigateUrl(href);
  };

  // THE GRIPS AND THEIR DRAG (RailPeek's; window A's key, `canvasRailPeek`).
  const [resizing, setResizing] = useState<MoveEdge | null>(null);
  const resizingRef = useRef<MoveEdge | null>(null);
  resizingRef.current = resizing;
  useRailResizing(resizing !== null);
  const dragStart = useRef<{
    x: number;
    y: number;
    box: Box;
    pointerId: number;
    corner: MoveEdge;
    el: HTMLElement;
    floating: boolean;
    /** Window B's card as it stood at the press, for the held edge's magnet
     *  (rail-move-lib `snapResize`): read once, never per move. */
    other: Box | null;
  } | null>(null);
  const dragLast = useRef<Box | null>(null);
  const onGripDown = (corner: MoveEdge) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !box) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStart.current = {
      x: e.clientX,
      y: e.clientY,
      box,
      pointerId: e.pointerId,
      corner,
      el: e.currentTarget,
      floating: move.floating,
      other: magnetBox("b", move.floating, { self: move.key, box }),
    };
    dragLast.current = null;
    setResizing(corner);
  };
  const onGripMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current;
    if (!start || start.pointerId !== e.pointerId) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    // FLOATING (rail-move-lib `floatResize`): inside the viewport, with the
    // held edge's magnet to window B's card as it stands and to the app
    // window (`snapResize`; owner, 2026-11-18).
    if (start.floating || !isDockEdge(start.corner)) {
      const lim = { minWidth: PEEK_MIN_WIDTH, minHeight: PEEK_MIN_HEIGHT, maxWidth: PEEK_MAX_WIDTH };
      const view = viewportOf(window);
      const pulled = snapResize(start.corner, dx, dy, (x, y) => floatResize(start.corner, start.box, x, y, view, lim), start.other, view);
      setSnapGuides(pulled.x, pulled.y);
      const fl = pulled.box;
      dragLast.current = fl;
      setBox((prev) => (prev && sameBox(prev, fl) ? prev : fl));
      return;
    }
    if (!row) return;
    // Never over window B's card under it (RailPeek's own floor,
    // rail-peek-lib `bottomClear`; owner, 2026-11-08).
    const bounds = row.getBoundingClientRect();
    const dock = start.corner;
    const floor = bottomClear(start.box, favBox);
    let next: Box;
    // WITH THE PIN (window B's card may float): the held edge's magnet on
    // either axis (`snapResize`) — the width magnet is its left↔left case.
    const pulled = snapResize(dock, dx, dy, (x, y) => dragResize(dock, start.box, x, y, bounds, floor), start.other, viewportOf(window));
    setSnapGuides(pulled.x, pulled.y);
    next = pulled.box;
    dragLast.current = next;
    setBox((prev) => (prev && sameBox(prev, next) ? prev : next));
  };
  const endDrag = (save: boolean) => {
    const start = dragStart.current;
    dragStart.current = null;
    setResizing(null);
    setSnapGuides([], []);
    const last = dragLast.current;
    dragLast.current = null;
    if (start && start.el.hasPointerCapture?.(start.pointerId)) start.el.releasePointerCapture(start.pointerId);
    // A FREE PIN'S RESIZE IS THE PIN'S ALONE (rail-slots-lib): the window's
    // frozen box, never the shared size.
    if (start?.floating) {
      if (save && last && !sameBox(last, start.box)) move.commitBox(last);
      return;
    }
    if (!save || !start || !last || (last.width === start.box.width && last.height === start.box.height)) return;
    // Only a dimension the drag changed, past the grips' minimums (RailPeek
    // `endDrag`); the other keeps what was remembered.
    const prev = cardSize();
    const width = last.width !== start.box.width && last.width >= PEEK_MIN_WIDTH ? last.width : prev.width;
    const height = last.height !== start.box.height && last.height >= PEEK_MIN_HEIGHT ? last.height : prev.height;
    patchUiLayout((d) =>
      d.canvasRailPeek?.width === width && d.canvasRailPeek?.height === height ? d : { ...d, canvasRailPeek: { width, height } },
    );
  };
  const onGripUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current;
    if (!start || start.pointerId !== e.pointerId) return;
    endDrag(true);
  };
  const visible = shownOn && box !== null && want;
  useEffect(() => {
    if (dragStart.current && !visible) endDrag(false);
  }, [visible]);
  // A card that leaves the page under a resize takes its guides with it (no
  // pointerup will come to clear them; reviewer, 2026-11-18).
  useEffect(
    () => () => {
      if (dragStart.current) setSnapGuides([], []);
    },
    [],
  );
  // Its live box for window B's head drag (rail-move-store `windowBox`).
  useWindowBox("a", visible ? box : null, move.floating ? move.key : null);
  // A clicked-open non-pin pushes the pins it covers (rail-slots-lib).
  usePusher("a", visible && !move.floating && card.pinned ? box : null);
  // Window A's box, for window B's grips to snap to (card-snap.ts).
  // …but not where it FLOATS: window B places itself as if it were not there.
  useEffect(() => {
    if (!visible || !box || move.floating) return;
    publishWindowABox("door:" + className, box);
    return () => publishWindowABox("door:" + className, null);
  }, [visible, box, className, move.floating]);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  useEffect(() => {
    onVisibleRef.current?.(visible);
  }, [visible]);
  // A ui-layout hydrate (or another card's drag) lands a new size: re-render.
  const [, setLayoutTick] = useState(0);
  useEffect(() => subscribeUiLayout(() => setLayoutTick((n) => n + 1)), []);

  // PLACED, THEN SHOWN (RailPeek header): the box on this frame, the class on
  // the next; a close keeps the box, so the fade has somewhere to fade.
  useLayoutEffect(() => {
    if (!want) {
      setShownOn(false);
      return;
    }
    const next = place();
    if (!next) {
      lostRoom(true);
      return;
    }
    setBox(next);
    const raf = requestAnimationFrame(() => setShownOn(true));
    return () => cancelAnimationFrame(raf);
  }, [want, rail]);
  // FOLLOW THE DOOR while up: a resize, the row changing shape; plus every
  // render, cheaply.
  useEffect(() => {
    if (!want || !rail) return;
    const re = () => {
      if (resizingRef.current) return;
      const next = place();
      if (!next) {
        lostRoom(false);
        return;
      }
      setBox((prev) => (prev && sameBox(prev, next) ? prev : next));
    };
    window.addEventListener("resize", re);
    const ro = row && typeof ResizeObserver !== "undefined" ? new ResizeObserver(re) : null;
    if (row && ro) ro.observe(row);
    return () => {
      window.removeEventListener("resize", re);
      ro?.disconnect();
    };
  }, [want, rail, row, favBox]);
  useEffect(() => {
    if (!want || resizing || !box) return;
    const next = place();
    if (next && !sameBox(next, box)) setBox(next);
  });

  // THE SAFE CONE from the door to the card's near edge, and the BRIDGE over
  // the gap to the rail (RailPeek; rail-peek-lib `inSafeCone`).
  const coneOn = useRef(false);
  const setCone = (inside: boolean) => {
    if (coneOn.current === inside) return;
    coneOn.current = inside;
    if (inside) intent.enterCone();
    else intent.leaveCone();
  };
  useEffect(() => {
    // None for a FLOATING card: it is pinned, and stands nowhere near its door.
    if (!shownOn || !box || !door || move.floating) return;
    const r = door.getBoundingClientRect();
    const apex = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    const onMove = (e: PointerEvent) => {
      const inCard = cardRef.current?.contains(e.target as Node) ?? false;
      setCone(!inCard && inSafeCone({ x: e.clientX, y: e.clientY }, apex, box));
    };
    document.addEventListener("pointermove", onMove, true);
    return () => {
      document.removeEventListener("pointermove", onMove, true);
      setCone(false);
    };
  }, [shownOn, box, door, move.floating]);

  // A PRESS INSIDE pins a preview (PeekIntent `pressStart`), and is the
  // content's to claim (`onClaim`) — React's capture phase, so a menu or
  // modal the views portal out counts.
  useEffect(() => {
    const upNow = () => intent.pressEnd();
    window.addEventListener("pointerup", upNow, true);
    window.addEventListener("pointercancel", upNow, true);
    return () => {
      window.removeEventListener("pointerup", upNow, true);
      window.removeEventListener("pointercancel", upNow, true);
    };
  }, [intent]);
  const claim = () => onClaim?.();

  // INERT WHILE HIDDEN (RailPeek).
  useLayoutEffect(() => {
    cardRef.current?.toggleAttribute("inert", !visible);
  }, [visible]);

  // THE KEYBOARD IS NEVER LEFT ON THE BODY (header).
  const handBack = useCallback(() => {
    const a = document.activeElement;
    if (a && cardRef.current?.contains(a)) store.doorOf(rail)?.focus({ preventScroll: true });
  }, [rail, store]);
  const close = useCallback(() => {
    handBack();
    store.close(true);
  }, [handBack, store]);
  const subWas = useRef(false);
  useEffect(() => {
    const was = subWas.current;
    subWas.current = subOpen;
    if (!visible) return;
    const a = document.activeElement;
    const lost = !a || a === document.body || !!cardRef.current?.contains(a);
    if (subOpen && !was && lost) backRef.current?.focus({ preventScroll: true });
    else if (!subOpen && was && lost) closeRef.current?.focus({ preventScroll: true });
  }, [subOpen, visible]);

  // THE DOOR'S ENTER LANDS THE KEYBOARD HERE (the store's `focusCard`): on
  // Back over a chat, else on the ×.
  useEffect(
    () =>
      store.registerFocus(() => {
        (backRef.current ?? closeRef.current)?.focus({ preventScroll: true });
        return !!cardRef.current?.contains(document.activeElement);
      }),
    [store],
  );

  // WHICH FOCUS HOLDS THE CARD (RailPeek): an editable, a popup of its own,
  // or focus the keyboard brought.
  const lastKeyAt = useRef(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key.startsWith("Arrow")) lastKeyAt.current = Date.now();
    };
    const onPointer = () => {
      lastKeyAt.current = 0;
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, []);
  const onFocusCapture = (e: ReactFocusEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    const editable = t.matches("textarea, input, select, [contenteditable=''], [contenteditable='true']");
    const pop = t.closest("[role='menu'], [role='listbox'], [role='dialog'], [role='alertdialog']");
    const popup = !!pop && pop !== cardRef.current;
    const keyboard = Date.now() - lastKeyAt.current < 400;
    intent.hold(editable || popup || keyboard);
  };
  const onBlurCapture = (e: ReactFocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    intent.hold(false);
  };
  // ESCAPE closes a PREVIEW (a pinned card closes by its ×, the door or Open
  // only); never from a popup inside the card, whose Escape is its own.
  // WITH THE PIN (owner, 2026-11-16: "a consistent behaviour"): a hover and a
  // TEMP card close on Escape, only a pinned (held) one ignores it.
  const escapeKeeps = card.held;
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented || escapeKeeps) return;
    const t = e.target as HTMLElement;
    const pop = t.closest("[role='menu'], [role='listbox'], [role='dialog'], [role='alertdialog']");
    if (pop && pop !== cardRef.current) return;
    e.preventDefault();
    close();
  };
  // …and with the focus nowhere (a hover's preview: the pointer brought it,
  // the keyboard is on the body), the document's Escape does the same.
  const previewing = visible && !escapeKeeps;
  useEffect(() => {
    if (!previewing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target !== document.body && e.target !== document.documentElement) return;
      e.preventDefault();
      store.close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [previewing, store]);
  const onSubEscape = useCallback(() => {
    const s = store.state();
    if (!s.held) close();
  }, [close, store]);
  // OPEN: the page itself; the card goes once the hop went (a leave guard
  // may refuse it — FavouritePeek's rule).
  const openPage = useCallback(
    (to = href): Promise<boolean> =>
      to === undefined
        ? Promise.resolve(false)
        : navigateUrl(to).then((went) => {
            if (went !== false) close();
            return went;
          }),
    [close, href],
  );

  const held = card.held;
  const togglePin = useCallback(() => {
    const held = store.state().held;
    // FREE PINS: a pinned card's seat is its × — it closes (rail-slots-lib "A
    // PINNED WINDOW CLOSES BY ITS ×").
    // The card's own close (`close`), not the store's alone: it hands the
    // keyboard back to the door first (CodeRabbit on #2349 — the × pressed
    // by keyboard left the focus in a card gone inert).
    if (held) {
      close();
      return;
    }
    // …and the pin's press freezes the window where it stands, before the
    // hold makes it float (rail-move-store `freezeFromDock`).
    if (store.pinWord) freezeFromDock("a", store.pinWord);
    store.setHeld(true);
  }, [store, close]);
  togglePinRef.current = togglePin;
  const api = useMemo<DoorCardApi>(
    () => ({
      visible,
      pinned: card.pinned,
      close,
      openPage,
      closeRef,
      backRef,
      onSubEscape,
      pin: { pinned: held, onToggle: togglePin },
    }),
    [visible, card.pinned, close, openPage, onSubEscape, held, togglePin],
  );

  if (!on) return null;
  // None while FLOATING.
  const bridge =
    !move.floating && box && railLeft.current > box.left + box.width + 1
      ? { left: box.left + box.width, top: box.top, width: Math.max(0, railLeft.current - 3 - (box.left + box.width)), height: box.height }
      : null;

  // A FREE PIN IS DRAWN WHERE ITS WINDOW STANDS THIS RENDER (owner, 2026-11-19:
  // a pushed pin trailed the edge of the window being resized): `box` follows
  // the window's position through a placement effect, a render or two behind;
  // the position itself (`move.pos`, pushed and all) is in hand now. The size
  // is the box's. Not while this card's own grip is held: the grip moves it.
  const drawn = move.floating && !resizing ? drawnBox(box, move.pos) : box;
  return createPortal(
    <>
      {bridge && (
        <div
          className={"claude-rail-peek-bridge" + (visible ? " is-on" : "")}
          aria-hidden="true"
          style={bridge}
          onPointerEnter={() => setCone(true)}
          onPointerLeave={() => setCone(false)}
        />
      )}
      <div
        ref={cardRef}
        id={store.id}
        className={
          "claude-rail-peek claude-rail-door-peek " +
          className +
          " favs-on" +
          (visible ? " is-on" : "") +
          (resizing ? " is-resizing" : "") +
          move.className
        }
        role="dialog"
        aria-label={ariaLabel}
        // A free pin stands in the pins' own stacking (useCardMove `z`).
        style={drawn ? { left: drawn.left, top: drawn.top, width: drawn.width, height: drawn.height, ...(move.z !== null ? { zIndex: move.z } : {}) } : undefined}
        onPointerEnter={() => intent.enterCard()}
        onPointerLeave={() => intent.leaveCard()}
        onPointerDownCapture={() => {
          claim();
          // The rail's outside-press watcher reads it (rail-pin-lib).
          store.press.inside = true;
          viewPress.inside = true;
          move.notePress();
          intent.pressStart();
        }}
        onPointerDown={move.onPointerDown}
        onClickCapture={claim}
        onKeyDownCapture={claim}
        onFocusCapture={onFocusCapture}
        onBlurCapture={onBlurCapture}
        onKeyDown={onKeyDown}
      >
        {visible &&
          // …and, FLOATING, the right edge and corners too (rail-move-lib).
          (move.floating ? FLOAT_GRIPS : ALL_GRIPS).map((corner) => (
            <div
              key={corner}
              className={"claude-rail-peek-grip is-" + corner + (resizing === corner ? " is-active" : "")}
              aria-hidden="true"
              onPointerDown={onGripDown(corner)}
              onPointerMove={onGripMove}
              onPointerUp={onGripUp}
              onPointerCancel={onGripUp}
              onLostPointerCapture={() => dragStart.current && endDrag(true)}
            />
          ))}
        {visible &&
          (move.floating ? FLOAT_GRIPS : ALL_GRIPS).map((e) => <div key={"ring-" + e} className={"rail-grip-ring is-" + e} aria-hidden="true" />)}
        <div className="claude-rail-peek-card">
          {children(api)}
        </div>
      </div>
    </>,
    document.body,
  );
}

function sameBox(a: Box, b: Box): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}
