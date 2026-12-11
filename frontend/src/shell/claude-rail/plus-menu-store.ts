// THE BAR'S + MENU AND THE RAIL'S WINDOWS KNOW OF EACH OTHER (D1622).
//
// With the task rail on the left bar the + is a door among the rail's doors
// (NewTabMenu `rail`; D1621), but its window is a menu the rail does not
// draw — so the two could stand together: a held menu with a door's preview
// beside it, a pinned card with the menu previewing over it. The rail's own
// rule ("with any window open no ring, face or door previews on a hover",
// ClaudeRail `railQuiet`) reaches across through these two facts:
//
//   * `menuHeld`  — the bar's + menu is HELD (a click took it): the rail
//     counts it as a window open, and its doors and rings stop previewing;
//   * `railOpen`  — the rail has a window open (pinned or clicked): the +
//     stops previewing on a hover, and says its name instead.
//
// A press on the other still opens it: a held menu goes on any press outside
// it, the door's card comes up on that same press.
import { useSyncExternalStore } from "react";

let menuHeld = false;
let railOpen = false;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const emit = () => listeners.forEach((fn) => fn());

export function setPlusMenuHeld(on: boolean): void {
  if (menuHeld === on) return;
  menuHeld = on;
  emit();
}
export function setRailWindowOpen(on: boolean): void {
  if (railOpen === on) return;
  railOpen = on;
  emit();
}
/** Is the bar's + menu held open? (For the rail.) */
export function usePlusMenuHeld(): boolean {
  return useSyncExternalStore(subscribe, () => menuHeld, () => false);
}
/** Has the rail a window open — pinned or clicked? (For the + door.) */
export function useRailWindowOpen(): boolean {
  return useSyncExternalStore(subscribe, () => railOpen, () => false);
}
export function resetPlusMenuStoreForTests(): void {
  menuHeld = false;
  railOpen = false;
}
