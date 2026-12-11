// Whether the task rail and the chat panel stand on the LEFT of the window —
// the `tasks_left_enabled` preference (shell/prefs.py; D1614, SPEC WS-62). On, the left bar's
// recent apps leave it to make room. Default OFF — opt-in. While it is on,
// TASKS_LEFT_CLASS sits on <html>, so CSS and the layout code can key on it.
//
// Same shape as live-previews-flag.ts — ONE FETCH, NOT A POLL, through the
// single-flight `getPrefsShared`, with the `generation` counter so a publish
// made while the read is in flight wins over the (stale) answer — PLUS the
// localStorage memo of apps/canvases/feature-flag.ts: the layout is decided
// at first paint, and the read lands after it, so without the memo every
// reload would draw the rail on the wrong side and then jump it across. The
// last answer is kept as "1" / "0" under TASKS_LEFT_MEMO_KEY, applied to
// <html> at module init, and corrected by the read. A failed read keeps the
// memo's value.
//
// EVERY DOCUMENT FOLLOWS THE SWITCH. The Preferences page runs inside an
// iframe while the window's layout lives in the PARENT document, and other
// windows show the same server's layout. Three ways the word arrives, each
// adopted the same way (the value, the class, the subscribers' notice):
//   - the prefs channel (api.ts `onPrefsWrittenElsewhere`): the answer to a
//     PUT made in another document, told to every other one at once;
//   - the memo's `storage` event, which fires in every OTHER same-origin
//     document — the one way left where there is no BroadcastChannel;
//   - the shared re-read when a window comes back into use (prefs-reread.ts):
//     a switch flipped where neither reaches — another browser, a profile.
//
// Everything that touches `document`, `window` or `localStorage` is guarded:
// the module is safe in tests and outside a browser, and localStorage throws
// in some privacy modes.
import { useSyncExternalStore } from "react";
import { getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";
import { setRailOnLeft } from "@platform/lib/rail-side";

/** On <html> while the flag is on. */
export const TASKS_LEFT_CLASS = "tasks-left";
/** localStorage memo of the last answer: "1" or "0". */
export const TASKS_LEFT_MEMO_KEY = "fused-render:tasks-left";

function memoRead(): boolean | null {
  try {
    const v = localStorage.getItem(TASKS_LEFT_MEMO_KEY);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null; // no storage: no first guess
  }
}

function memoWrite(v: boolean): void {
  try {
    localStorage.setItem(TASKS_LEFT_MEMO_KEY, v ? "1" : "0");
  } catch {
    /* no storage: nothing remembered */
  }
}

/** The class for the CSS, and the side for the geometry (platform/lib
 *  rail-side, which the rail's pure placement rules read): one word, said in
 *  both places at once so a card is never placed for one side and styled for
 *  the other. */
function applyClass(on: boolean): void {
  setRailOnLeft(on);
  try {
    const root = typeof document === "undefined" ? undefined : document.documentElement;
    root?.classList?.toggle(TASKS_LEFT_CLASS, on);
  } catch {
    /* no document: nothing to style */
  }
}

let value = memoRead() === true;
/** Newest answer wins: a publish bumps it, and a read that departed earlier
 *  drops its result instead of overwriting the fresher one. */
let generation = 0;
const listeners = new Set<() => void>();

/** Adopt a value: the class always, the subscribers only on a change. */
function adopt(next: boolean): void {
  applyClass(next);
  if (value === next) return;
  value = next;
  for (const fn of [...listeners]) fn();
}

// Before first paint: the memo's "on" is on <html> as soon as this module loads.
applyClass(value);

/** A prefs answer: the memo and the value follow it. */
function take(p: Prefs): void {
  const next = p.tasks_left_enabled === true;
  memoWrite(next);
  adopt(next);
}

/** ONE READ'S ANSWER, UNLESS SOMETHING NEWER WAS HEARD MEANWHILE. A publish
 *  or another document's word bumps `generation`. And a memo that changed
 *  since the read left was written by another document whose `storage` event
 *  has not reached this one yet (a write shows at once, its event is queued):
 *  where it says the other side, that write is the newer answer, and landing
 *  the read over it would put the old side back in the memo for every
 *  document (CodeRabbit, #2856). Where it says the same, the two agree. A
 *  failed read is not an answer: what stands, stands. */
function read(fresh: Promise<Prefs>): void {
  const departed = generation;
  const memoWas = memoRead();
  fresh
    .then((p) => {
      if (generation !== departed) return;
      const memoNow = memoRead();
      if (memoNow !== memoWas && memoNow !== (p.tasks_left_enabled === true)) return;
      take(p);
    })
    .catch(() => {
      /* a failed read is not an answer: the memo's value stands */
    });
}

if (typeof window !== "undefined") {
  read(getPrefsShared()); // single-flight across flag modules (api.ts)

  try {
    // A window coming back re-reads — one GET for every flag module.
    onPrefsReread(read);
    // Another document's PUT: newer than any read still in flight here.
    onPrefsWrittenElsewhere((p) => {
      generation += 1;
      take(p);
    });
  } catch {
    /* no window events: the first read and the memo are all there is */
  }

  try {
    window.addEventListener("storage", (e: StorageEvent) => {
      if (e.key !== TASKS_LEFT_MEMO_KEY) return;
      // Another same-origin document changed the memo: it is newer than any
      // read still in flight here.
      generation += 1;
      adopt(e.newValue === "1");
    });
  } catch {
    /* no window events: this document just misses the other's changes */
  }
}

/** The value now: the memo's until the prefs answer, then the pref. */
export function tasksLeftNow(): boolean {
  return value;
}

export function subscribeTasksLeft(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** React hook. Off on the server render. */
export function useTasksLeft(): boolean {
  return useSyncExternalStore(subscribeTasksLeft, tasksLeftNow, () => false);
}

/** Hand over a known-fresh answer — call after a successful PUT. */
export function publishTasksLeft(on: boolean): void {
  // Bump FIRST so a read already in flight drops its (stale) answer.
  generation += 1;
  memoWrite(on);
  adopt(on);
}
