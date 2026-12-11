// THE TASK RAIL'S SEAT IN THE LEFT BAR (the "Tasks on the left" preference,
// platform/lib/tasks-left-flag; Akshil, 2026-12-11: "one column … move right
// rail into left one, with [its top] below the Community button under a
// separator, and pins and bots above the Settings button").
//
// With the preference on, the window has ONE icon column: the left bar's. The
// bar keeps its head (the Fused mark), its four page icons and its foot (the
// setup ring, Settings) and gives up Recent; between the two it draws an empty
// box — the seat — and the workspace's rail is drawn INSIDE it (shell/
// claude-rail ClaudeRail, a portal), top to bottom as it always was: the New
// chat door, the place's chats, then its own foot, the favourites and the
// pinned bots, which so come to stand just above Settings.
//
// The bar and the rail are siblings that know nothing of each other (the bar
// is the shell's for every route, the rail the workspace host's), and the
// platform's frame may not import the shell — so the seat is said here: the
// frame hands its element in, the rail reads it.
import { useSyncExternalStore } from "react";

let seat: HTMLElement | null = null;
/** The last element that was the seat, and how many there have been. */
let last: HTMLElement | null = null;
let seats = 0;
const listeners = new Set<() => void>();

/** The frame's ref callback: the seat's element, null when it goes. */
export function setRailSeat(el: HTMLElement | null): void {
  if (seat === el) return;
  seat = el;
  if (el && el !== last) {
    last = el;
    seats += 1;
  }
  for (const fn of [...listeners]) fn();
}

/** WHICH SEAT, as a number — the rail drawn in it is keyed on this (workspace
 *  WorkspaceHost), so another seat element is another rail: what the rail
 *  measured and registered on its own element never outlives the box it was
 *  drawn in. The same element put back is the same seat. */
export function railSeatCount(): number {
  return seats;
}

export function railSeat(): HTMLElement | null {
  return seat;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The seat as it stands: null until the left bar has drawn it. */
export function useRailSeat(): HTMLElement | null {
  return useSyncExternalStore(subscribe, railSeat, () => null);
}

/** Marks the seat's element (SidebarFrame), so the rail's row can be told
 *  from the column it is drawn in (claude-rail rail-peek-lib `rowOf`). */
export const RAIL_SEAT_ATTR = "data-rail-seat";
