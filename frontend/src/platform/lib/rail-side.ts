// WHICH SIDE OF THE WINDOW THE TASK RAIL STANDS ON (Akshil and Isaac,
// 2026-12-11: "see if we can move the task rail to the left side … under a
// flag"). LEFT wherever platform/lib/tasks-left-flag is loaded — always on
// since D1686, and the only writer here; right in a document that never loads
// it (and in tests, by default). On the left the rail's rings ride the left bar's own column; the
// chat panel keeps the window's right edge on either side (D1615).
//
// ONE GEOMETRY, TURNED OVER (D1614). Every rule the rail's windows have — where a
// card stands beside the rail, which of its edges a grip moves, the width
// magnet, the push that clears a pin, the safe cone — was written for a rail
// on the RIGHT, and each is proved there (rail-peek-lib, rail-slots-lib,
// rail-move-lib, popover-place and their tests). None of it is written a
// second time for the left. A rule that knows the rail's side is asked in the
// MIRROR instead: its boxes are turned about the window's middle, the
// right-hand rule answers, and the answer is turned back. So the left rail's
// windows are the right rail's, reflected — same gaps, same clamps, same
// magnets — and a fix to one is a fix to both.
//
// Dependency-free on purpose: the pure geometry libs import this and nothing
// else, so their tests need no prefs, no storage and no document.

let left = false;

/** Is the task rail on the window's LEFT? */
export function railOnLeft(): boolean {
  return left;
}

/** WHAT THE LEFT BAR OPENS STANDS THIS FAR OFF ITS EDGE (D1645; owner,
 *  2026-12-13: "the gap between them is too much … make them close"): a
 *  window, the count list, the + menu and the Settings menu — half the 8px a
 *  card keeps from the right rail (rail-peek-lib `PEEK_GAP`). */
export const LEFT_BAR_GAP = 4;

/** The flag's word (tasks-left-flag `adopt`); a test's, for a mirrored case. */
export function setRailOnLeft(on: boolean): void {
  left = on;
}

/** The side a thing beside the rail opens towards, as the hints spell it
 *  (platform/lib/hints `data-hint-side`): away from the rail's own edge. */
export function railOpensTo(): "left" | "right" {
  return left ? "right" : "left";
}

/** The arrow key that steps from a ring INTO its card: towards the card. */
export function railIntoKey(): "ArrowLeft" | "ArrowRight" {
  return left ? "ArrowRight" : "ArrowLeft";
}

/** …and the arrow that steps back OUT of a window beside the rail, to its
 *  ring: towards the rail. */
export function railBackKey(): "ArrowLeft" | "ArrowRight" {
  return left ? "ArrowLeft" : "ArrowRight";
}

/** The width the mirror turns about: the viewport's. Outside a window (a
 *  test of a rule that never reads the viewport's edges) any axis gives the
 *  same answer, so 0 serves. */
export function mirrorWidth(): number {
  const w = typeof window !== "undefined" ? window.innerWidth : 0;
  return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 0;
}

/** A box turned about the window's middle: what stood `left` from the left
 *  edge stands as far from the right one. Its own inverse. A plain object
 *  comes back whatever came in: a DOMRect's fields are its prototype's, so a
 *  spread alone would carry none of them over. */
export function flipBox<T extends { left: number; width: number }>(box: T, w: number = mirrorWidth()): T {
  const src = box as T & { top?: unknown; height?: unknown };
  const out: Record<string, unknown> = { ...box, left: w - box.left - box.width, width: box.width };
  if (typeof src.top === "number") out.top = src.top;
  if (typeof src.height === "number") out.height = src.height;
  return out as T;
}

/** A viewport x turned the same way. Its own inverse. */
export function flipX(x: number, w: number = mirrorWidth()): number {
  return w - x;
}

/** A grip's name turned over: a left grip is a right one in the mirror, the
 *  top and bottom edges are themselves. */
export function flipGrip<E extends string>(edge: E): E {
  const turned: Record<string, string> = { l: "r", r: "l", tl: "tr", tr: "tl", bl: "br", br: "bl" };
  return (turned[edge] ?? edge) as E;
}
