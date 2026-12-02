// THE OPEN RING AS A TAB OF ITS WINDOW (Akshil, 2026-11-30: "can we make it
// like both windows are attached and bg of claude chat fills in the item
// fill"; `rail_attach_enabled`, rail-attach-flag.ts, default off).
//
// The ring whose window stands — window A's card docked on the rail
// (RailPeek, rail-peek-lib `attachBox`), or the chat the open side panel
// shows (ClaudeRail) — sits in a tab: filled with the background of what
// stands beside it at that row (the chat's), edged over, round and under the
// ring, and open on its left, where it covers the rail's left border. The
// window's background runs on into the ring's row, so window and ring read
// as one shape.
//
// TWO PIECES. The tab itself (`RailAttachTab`) is drawn INSIDE the rail,
// first among its children, so the ring paints over it (a ring is
// positioned, the tab earlier in tree order) and takes every hover and
// press. The docked card stands OVER the rail (z 45) with its right border
// on the rail's border; that border is broken at the ring's row by a 1px
// strip of the same fill on the body above the card (`RailAttachSeam`,
// RailPeek's). The ring's own open wash steps aside while it is attached
// (`data-attached`, claude-rail.css): the tab is its look.
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

/** The ring of `key` in `rail`: the list's ring first, else the favourites'
 *  (the same chat can stand in both). */
export function ringIn(rail: HTMLElement | null, key: string | null): HTMLElement | null {
  if (!rail || !key) return null;
  const sel = `a.claude-rail-chat[data-task-key="${CSS.escape(key)}"]`;
  return rail.querySelector<HTMLElement>(`.claude-rail-chats ${sel}`) ?? rail.querySelector<HTMLElement>(sel);
}

/** The background of what stands just left of the rail at height `y`: the
 *  first painted background up from the element there. Null when nothing
 *  paints one (the tab keeps its default, the rail's own). */
function fillBeside(rail: DOMRect, y: number): string | null {
  let el = document.elementFromPoint(rail.left - 3, y);
  while (el) {
    const bg = getComputedStyle(el).backgroundColor;
    if (bg && bg !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(bg)) return bg;
    el = el.parentElement;
  }
  return null;
}

interface Measured {
  /** The ring's row, viewport y: 2px over and under the ring (its wash's
   *  box, `.claude-rail-chat::after`). */
  top: number;
  height: number;
  /** The rail's border-box, viewport. */
  railLeft: number;
  railTop: number;
  railWidth: number;
  fill: string | null;
}

function same(a: Measured | null, b: Measured | null): boolean {
  return (
    !!a &&
    !!b &&
    a.top === b.top &&
    a.height === b.height &&
    a.railLeft === b.railLeft &&
    a.railTop === b.railTop &&
    a.railWidth === b.railWidth &&
    a.fill === b.fill
  );
}

/** Where the ring of `ringKey` stands beside `rail`, and the ring marked
 *  `data-attached` meanwhile. THE RING IS FOUND AFTER THE COMMIT, never in
 *  render: a ring that arrives in the same update as its key (the panel's
 *  first chat) is not in the DOM yet while its owner renders (CodeRabbit,
 *  PR #2560). Subscribed once per key (any scroll — the rail's list scrolls
 *  its rings — any resize, and two frames after it attaches, when the window
 *  beside it has painted), and found and measured again after every render
 *  of the owner; set only when it moved. */
function useRingRow(rail: HTMLElement | null, ringKey: string | null, mark: boolean): Measured | null {
  const [m, setM] = useState<Measured | null>(null);
  const was = useRef<Measured | null>(null);
  /** The ring last found, wearing the mark when `mark`. */
  const ringRef = useRef<HTMLElement | null>(null);
  const measure = useRef<() => void>(() => {});
  measure.current = () => {
    const ring = ringIn(rail, ringKey);
    if (ring !== ringRef.current) {
      if (mark) {
        ringRef.current?.removeAttribute("data-attached");
        ring?.setAttribute("data-attached", "");
      }
      ringRef.current = ring;
    }
    if (!ring || !rail) {
      if (was.current) {
        was.current = null;
        setM(null);
      }
      return;
    }
    const r = ring.getBoundingClientRect();
    const b = rail.getBoundingClientRect();
    const next: Measured = {
      top: Math.round(r.top - 2),
      height: Math.round(r.height + 4),
      railLeft: Math.round(b.left),
      railTop: Math.round(b.top),
      railWidth: Math.round(b.width),
      fill: fillBeside(b, r.top + r.height / 2),
    };
    if (same(was.current, next)) return;
    was.current = next;
    setM(next);
  };
  useLayoutEffect(() => {
    if (!rail || !ringKey) return;
    const run = () => measure.current();
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(run);
    });
    window.addEventListener("scroll", run, { capture: true, passive: true });
    window.addEventListener("resize", run);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
    ro?.observe(rail);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", run, { capture: true });
      window.removeEventListener("resize", run);
      ro?.disconnect();
    };
  }, [rail, ringKey]);
  // The owner re-rendered: the ring may have come, gone or moved (a re-sort,
  // a card opening beside it).
  useLayoutEffect(() => measure.current());
  // Unmounted: the mark goes with it.
  useLayoutEffect(
    () => () => {
      if (mark) ringRef.current?.removeAttribute("data-attached");
      ringRef.current = null;
    },
    [mark],
  );
  return ringKey ? m : null;
}

/** THE TAB, in the rail (ClaudeRail draws it first among the rail's
 *  children). `kind` picks the edge's tone: the card's own border, or the
 *  rail's beside the panel. */
export function RailAttachTab({
  rail,
  ringKey,
  kind,
}: {
  rail: HTMLElement | null;
  ringKey: string | null;
  kind: "card" | "panel";
}) {
  const m = useRingRow(rail, ringKey, true);
  if (!m) return null;
  return (
    <span
      className={`claude-rail-attach-tab is-${kind}`}
      aria-hidden="true"
      style={{
        top: m.top - m.railTop,
        height: m.height,
        width: m.railWidth - 2,
        ...(m.fill ? { background: m.fill } : {}),
      }}
    />
  );
}

/** THE SEAM, over the docked card's right border at the ring's row
 *  (RailPeek draws it on the body, above the card). */
export function RailAttachSeam({ rail, ringKey }: { rail: HTMLElement | null; ringKey: string | null }) {
  const m = useRingRow(rail, ringKey, false);
  if (!m || typeof document === "undefined") return null;
  return createPortal(
    <span
      className="claude-rail-attach-seam"
      aria-hidden="true"
      style={{
        left: m.railLeft,
        top: m.top + 1,
        height: m.height - 2,
        ...(m.fill ? { background: m.fill } : {}),
      }}
    />,
    document.body,
  );
}

// WHICH RING WINDOW A'S DOCKED CARD HAS ATTACHED, AND IN WHICH RAIL
// (RailPeek publishes it, that rail's ClaudeRail draws its tab). Every
// window-A RailPeek mounts — free-pin slots, a split's second rail — so a
// publish carries its owner: only a non-null key is published, and a
// release clears the store only while it still holds that owner's key.
export interface CardTab {
  key: string;
  rail: HTMLElement | null;
  owner: object;
}
let cardTab: CardTab | null = null;
const listeners = new Set<() => void>();
function tell(): void {
  for (const fn of [...listeners]) fn();
}
export function publishCardTab(owner: object, key: string, rail: HTMLElement | null): void {
  if (cardTab && cardTab.owner === owner && cardTab.key === key && cardTab.rail === rail) return;
  cardTab = { key, rail, owner };
  tell();
}
export function releaseCardTab(owner: object): void {
  if (cardTab?.owner !== owner) return;
  cardTab = null;
  tell();
}
export function useCardTab(): CardTab | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => cardTab,
    () => null,
  );
}
