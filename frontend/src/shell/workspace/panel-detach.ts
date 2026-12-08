// DRAG THE PANEL'S CHAT OUT INTO A PINNED FLOATING WINDOW (owner, 2026-12-07:
// "drag the sidebar header to get into a pinned floating window, remember
// size"). The rules are panel-detach-lib's; this is the gesture.
//
// A press on an empty part of the shown chat's head arms it. Past the rail
// cards' threshold the panel closes through the host's own door — the chat's
// leave guard asks first, as for any close, and a "no" ends the drag with
// nothing changed — and the chat is a `task:<key>` free pin of window A from
// then on (last-chat `addAPin`, its frozen box written first,
// rail-move-store `commitWindowBox`), drawn by the rail like any pinned task
// card, on the same shared chat as the panel's mount (apps/claude
// protocol/chat-store: one controller per file and session), so a running
// reply streams on in it. Until release the pointer moves it as a card's head
// drag moves a pin — the live position, the edge magnet, frames inert under
// the drag — and the release commits the spot. A plain click on the head, or
// a release before the threshold, is the head's own as ever.
//
//   * ALREADY PINNED (either section): that pin moves to the drop spot, at its
//     own size; no second window.
//   * ESCAPE MID-DRAG puts everything back: the new pin goes (an existing one
//     stays where it stood) and the panel opens on the chat again.
//   * THE COMPOSER'S UNSENT WORDS are written before the panel closes (ChatView
//     "LEAVING A CHAT SAVES ITS DRAFT"), so the card opens on them.
//   * THE SIZE: panel-detach-lib `detachSize`; a resize of a dragged-out
//     window is remembered for the next drag-out (useCardMove `commitBox` →
//     panel-width `setDetachedSize`). The drag-out itself writes none: its
//     size was fitted to this viewport, and a small window would shrink it.
//   * NOT BACK INTO THE PANEL: from here the window is any pinned task card.
import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { addADetached, addAPin, dropADetached, dropAPin, isADetached, lastTaskPinSize, favPinId, favPins, aPins } from "@platform/lib/last-chat";
import { chatDraftKey, peekDraftSyncer } from "@platform/lib/drafts";
import { onDragLost } from "@platform/lib/dragEnd";
import { readTasksRows } from "@shell/tasksPulse";
import { setSnapGuides } from "@shell/claude-rail/card-snap";
import { snapEdges, viewportOf, type Pos, type Size } from "@shell/claude-rail/rail-move-lib";
import { commitWindowBox, commitWindowPos, magnetBox, noteFrontWindow, setLiveWindowPos, windowSize } from "@shell/claude-rail/rail-move-store";
import { aPinWord } from "@shell/claude-rail/rail-pin-lib";
import { pinOf } from "@shell/claude-rail/rail-slots-lib";
import { setCardMoving, setRailResizing, swallowNextClick } from "@shell/claude-rail/useCardMove";
import { detachGrab, detachHeadPress, detachPos, detachSize, detachTaskKey, pastThreshold } from "./panel-detach-lib";
import { getDetachedSize } from "./panel-width";
import type { RightView } from "./workspace-lib";

/** The chat the panel shows, as a drag-out needs it. */
export interface DetachChat {
  sessionId: string | null;
  queued: string | null;
  file: string;
  /** The panel's view now: what an Escape opens again. */
  view: RightView;
}

interface Drag {
  pointerId: number;
  sx: number;
  sy: number;
  key: string;
  chat: DetachChat;
  panel: { left: number; top: number; width: number; height: number };
  /** armed: pressed, under the threshold; closing: the panel's close asked
   *  (a leave guard may be asking); moving: a pin under the pointer. */
  phase: "armed" | "closing" | "moving";
  pointer: { x: number; y: number };
  size: Size;
  grab: { x: number; y: number };
  /** The pin it moves, once placed, and how to take it back (Escape). */
  pin: string | null;
  undo: (() => void) | null;
  latest: Pos | null;
  released: boolean;
  cancelled: boolean;
  raf: number;
  stop: () => void;
}

/** The element a press landed on (a text node's parent). */
function elementOf(t: EventTarget | null): Element | null {
  if (t instanceof Element) return t;
  return t instanceof Node ? t.parentElement : null;
}

export function usePanelDetach(o: {
  box: RefObject<HTMLElement | null>;
  /** The shown chat, read at the press; null when the panel shows none. */
  chat: () => DetachChat | null;
  /** The host's door: null closes the panel (true once closed — a chat's
   *  leave guard may say no), a view opens it again. */
  setView: (view: RightView | null) => Promise<boolean>;
}): (e: ReactPointerEvent<HTMLElement>) => void {
  const now = useRef(o);
  now.current = o;
  const drag = useRef<Drag | null>(null);

  const place = (d: Drag) => {
    const view = viewportOf(window);
    d.latest = detachPos(d.pointer, d.grab, d.size, view);
    if (d.pin === null || d.phase !== "moving") return;
    // THE EDGE MAGNET, as a pin's head drag has it (useCardMove).
    const other = magnetBox("b", true, { self: d.pin, box: { ...d.latest, ...d.size } });
    const snapped = snapEdges(d.latest, d.size, other, view);
    d.latest = snapped.pos;
    setSnapGuides(snapped.x, snapped.y);
    if (!d.raf) {
      d.raf = requestAnimationFrame(() => {
        d.raf = 0;
        if (drag.current === d && d.pin && d.latest) setLiveWindowPos(d.pin, d.latest);
      });
    }
  };

  /** The gesture is over: listeners, classes and guides go. `commit`: the
   *  pin stands where it was let go. */
  const finish = (d: Drag, commit: boolean) => {
    if (drag.current !== d) return;
    drag.current = null;
    d.stop();
    if (d.raf) cancelAnimationFrame(d.raf);
    d.raf = 0;
    if (d.phase === "armed") return;
    setSnapGuides([], []);
    setCardMoving(false);
    document.documentElement.classList.remove("ws-panel-detaching");
    if (d.pin === null) return;
    setRailResizing(false);
    if (commit && d.latest) {
      commitWindowPos(d.pin, d.latest);
      // The click this release ends with was the drag's — unless the release
      // came before the close was answered, its click long gone.
      if (!d.released) swallowNextClick();
    } else setLiveWindowPos(d.pin, null);
  };

  /** The panel closed: the chat becomes its pin, under the pointer. */
  const pinIt = (d: Drag) => {
    const word = aPinWord({ kind: "task", key: d.key });
    const win = pinOf(d.key, { aWords: aPins(), favKeys: favPins() });
    const pinId = win === "b" ? favPinId(d.key) : word;
    d.phase = "moving";
    d.pin = pinId;
    if (win) {
      // ALREADY PINNED: that pin moves, at its own size.
      d.size = windowSize(pinId) ?? d.size;
      d.grab = { x: Math.min(d.grab.x, d.size.width), y: Math.min(d.grab.y, d.size.height) };
      d.undo = null;
      // A section A pin dragged out answers to its task from now on, as a new
      // one does (ClaudeRail's ring-absent rule); Escape takes a mark it did
      // not have before back off.
      if (win === "a" && !isADetached(word)) {
        addADetached(word);
        d.undo = () => dropADetached(word);
      }
    } else {
      d.latest = detachPos(d.pointer, d.grab, d.size, viewportOf(window));
      // The mark first, then the box, then the pin: the rail's orphan rule
      // and the card's first placement read them (rail-move-store
      // `freezeFromDock`'s order).
      addADetached(word);
      commitWindowBox(word, { ...d.latest, ...d.size });
      addAPin(word);
      d.undo = () => dropAPin(word);
    }
    noteFrontWindow(win ?? "a", pinId);
    // A pin moved from outside its card does not glide behind the pointer.
    setRailResizing(true);
    place(d);
  };

  /** ESCAPE (header): everything as it was before the press. */
  const putBack = (d: Drag) => {
    const reopen = d.phase === "moving";
    const undo = d.undo;
    finish(d, false);
    undo?.();
    if (reopen) void now.current.setView(d.chat.view);
  };

  useEffect(() => () => {
    const d = drag.current;
    if (d) finish(d, true);
  }, []);

  return (e) => {
    if (e.button !== 0 || drag.current) return;
    const box = now.current.box.current;
    const el = elementOf(e.target);
    // Only a press inside the panel's own DOM: React carries a portaled
    // menu's press up this tree, the DOM does not.
    if (!box || !el || !box.contains(el) || !detachHeadPress(el)) return;
    const chat = now.current.chat();
    if (!chat) return;
    const key = detachTaskKey(chat.sessionId, chat.queued, readTasksRows());
    if (key === null) return;
    const r = box.getBoundingClientRect();
    const d: Drag = {
      pointerId: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      key,
      chat,
      panel: { left: r.left, top: r.top, width: r.width, height: r.height },
      phase: "armed",
      pointer: { x: e.clientX, y: e.clientY },
      size: { width: 0, height: 0 },
      grab: { x: 0, y: 0 },
      pin: null,
      undo: null,
      latest: null,
      released: false,
      cancelled: false,
      raf: 0,
      stop: () => {},
    };
    drag.current = d;

    const start = () => {
      d.phase = "closing";
      setCardMoving(true);
      document.documentElement.classList.add("ws-panel-detaching");
      try {
        window.getSelection?.()?.removeAllRanges();
      } catch {
        // No selection API: nothing was selected.
      }
      // This task's own last window size first (last-chat
      // `lastTaskPinSize`), else the remembered drag-out size, else the
      // panel's.
      d.size = detachSize(lastTaskPinSize(key) ?? getDetachedSize(), { width: d.panel.width, height: d.panel.height }, viewportOf(window));
      d.grab = detachGrab({ x: d.sx, y: d.sy }, d.panel, d.size);
      place(d);
      // The unsent words are written before the panel closes (header).
      if (chat.sessionId) peekDraftSyncer(chatDraftKey(chat.sessionId, chat.file))?.flushNow();
      void now.current.setView(null).then((closed) => {
        if (drag.current !== d) {
          // Ended meanwhile (unmount): an open panel it closed opens again.
          if (closed && d.cancelled) void now.current.setView(chat.view);
          return;
        }
        if (!closed) return finish(d, false);
        if (d.cancelled) {
          finish(d, false);
          void now.current.setView(chat.view);
          return;
        }
        pinIt(d);
        if (d.released) finish(d, true);
      });
    };
    const move = (ev: PointerEvent) => {
      // Let go while the close was asked: the spot is the release's, not
      // wherever the pointer goes to answer a leave guard.
      if (ev.pointerId !== d.pointerId || drag.current !== d || d.released) return;
      d.pointer = { x: ev.clientX, y: ev.clientY };
      if (d.phase === "armed") {
        if (pastThreshold(ev.clientX - d.sx, ev.clientY - d.sy)) start();
        return;
      }
      place(d);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointerId) return;
      // The spot is the release's own, not the last move's.
      if (d.phase !== "armed" && !d.released && drag.current === d) {
        d.pointer = { x: ev.clientX, y: ev.clientY };
        place(d);
      }
      release();
    };
    const release = () => {
      if (d.phase === "closing") {
        // The close is still being asked: the pin lands where it was let go.
        d.released = true;
        return;
      }
      finish(d, true);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (d.phase === "armed") return finish(d, false);
      if (d.phase === "closing") {
        // A leave guard's question may be up: it hears the key too.
        d.cancelled = true;
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      putBack(d);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("keydown", onKey, true);
    // A release outside the window sends no pointerup: end it anyway.
    const detachLost = onDragLost(null, e.pointerId, release);
    d.stop = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("keydown", onKey, true);
      detachLost();
    };
  };
}
