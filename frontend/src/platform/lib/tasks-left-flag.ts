// The task rail stands on the LEFT of the window: ALWAYS, since D1686 (Akshil,
// 2026-12-14: "let's remove these two flags they will be on by default for
// normal users"). It was the `tasks_left_enabled` preference (D1614, SPEC
// WS-62), an Experimental switch; the switch is gone and the server's key is
// read by nobody. The left bar's recent apps leave it to make room, and
// TASKS_LEFT_CLASS sits on <html>, so CSS and the layout code can key on it.
//
// The hook and the getter stay so every caller keeps its one question to ask.
// Everything that touches `document` is guarded: the module is safe in tests
// and outside a browser.
import { setRailOnLeft } from "@platform/lib/rail-side";

/** On <html>, always (D1686). */
export const TASKS_LEFT_CLASS = "tasks-left";

/** The class for the CSS, and the side for the geometry (platform/lib
 *  rail-side, which the rail's pure placement rules read): said in both
 *  places at once so a card is never placed for one side and styled for the
 *  other. Before first paint: this runs as soon as the module loads. */
setRailOnLeft(true);
try {
  const root = typeof document === "undefined" ? undefined : document.documentElement;
  root?.classList?.add(TASKS_LEFT_CLASS);
} catch {
  /* no document: nothing to style */
}

/** Always on (D1686). */
export function tasksLeftNow(): boolean {
  return true;
}

/** React hook: always on (D1686). */
export function useTasksLeft(): boolean {
  return true;
}
