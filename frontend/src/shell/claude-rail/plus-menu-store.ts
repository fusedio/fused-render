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
//
//   * `settingsOpen` — the bar's Settings menu is up (GlobalSidebar; a click
//     took it, as a held + menu): a window open to BOTH. Without it the + went
//     on previewing over it — two menus of one bar up at once (QA,
//     2026-12-13) — and so did the rings.
import { useSyncExternalStore } from "react";

let menuHeld = false;
let railOpen = false;
let settingsOpen = false;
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
export function setSettingsMenuOpen(on: boolean): void {
  if (settingsOpen === on) return;
  settingsOpen = on;
  emit();
}
/** Is one of the bar's own menus — the + held, or Settings — up? (For the
 *  rail.) */
export function usePlusMenuHeld(): boolean {
  return useSyncExternalStore(subscribe, () => menuHeld || settingsOpen, () => false);
}
/** Has the rail a window open — pinned or clicked — or the bar its Settings
 *  menu? (For the + door.) */
export function useRailWindowOpen(): boolean {
  return useSyncExternalStore(subscribe, () => railOpen || settingsOpen, () => false);
}
export function resetPlusMenuStoreForTests(): void {
  menuHeld = false;
  railOpen = false;
  settingsOpen = false;
}
