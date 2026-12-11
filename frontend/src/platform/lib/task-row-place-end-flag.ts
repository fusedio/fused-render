// Whether a task row in the right rail says its folder pill AFTER its title —
// `status ring · title … folder · count · time` — the
// `task_row_place_end_enabled` preference (shell/prefs.py), an Experimental
// flag, default off (owner, 2026-12-10: the folder moves to the right side,
// just left of the message count). Two surfaces read it: the count item's
// list (shell/claude-rail/RailMoreList) and the rail ring's hover row
// (platform/lib/hints `renderRowHint`, told through the ring's
// `data-hint-place-at`). OFF, both keep the pill before the title.
//
// Same shape as share-app-flag.ts — ONE FETCH, NOT A POLL, the `generation`
// counter for the in-flight-read race, and the re-read when a window comes
// back (prefs-reread.ts). The switch lives on the Preferences page — a tab's
// own frame, or the settings modal — while the rail it changes is the
// host's: so a flip is also ANNOUNCED through localStorage (the chat flags'
// way, apps/claude/feature-flag `RECAP_FLAG_BROADCAST_KEY`), and the host's
// rail reorders as the switch settles, not on the next focus.
import { useEffect, useState } from "react";
import { getPrefsShared, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";

/** The last answer, or `null` while nobody has asked yet. Null renders as
 *  OFF: the flag defaults off, so the rows keep today's order until the
 *  answer lands. */
let enabled: boolean | null = null;
let reading: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<(v: boolean) => void>();

function set(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  for (const listener of listeners) listener(next);
}

/** `=== true`: opt-in, so a server that predates the field reads as off. */
const answer = (p: Prefs) => p.task_row_place_end?.enabled === true;

/** The re-read already taken in. prefs-reread hands a focus that lands while
 *  its GET is still in flight the SAME promise again; counting it as new
 *  would re-stamp it after a publish made meanwhile and let its stale answer
 *  through (CodeRabbit, PR #2850). */
let lastReread: Promise<Prefs> | null = null;

function onReread(fresh: Promise<Prefs>) {
  if (fresh === lastReread) return;
  lastReread = fresh;
  // A newer read supersedes the one still in flight (the initial GET).
  generation += 1;
  const departed = generation;
  fresh
    .then((p) => {
      if (generation === departed) set(answer(p));
    })
    .catch(() => {
      // A failed re-read answers nothing (CodeRabbit, PR #2850): hand the
      // floor back to the read it superseded, and if no answer has landed at
      // all, let the next mount ask again.
      if (generation !== departed) return;
      generation = departed - 1;
      if (enabled === null) reading = null;
    });
}

function read(): Promise<void> {
  onPrefsReread(onReread);
  if (reading) return reading;
  const departed = generation;
  reading = getPrefsShared() // single-flight across flag modules (api.ts)
    .then((p) => {
      if (generation === departed) set(answer(p));
    })
    .catch(() => {
      // A failed read is not an answer: the next mount asks again.
      reading = null;
    })
    .then(() => {});
  return reading;
}

/** The `localStorage` key a flip is announced on, so every OTHER document of
 *  this app (the workspace host beside a Preferences tab) hears it through
 *  the `storage` event. */
const BROADCAST_KEY = "fused-render:task-row-place-end";

/** Hand over a known-fresh answer — the prefs payload a PUT returned. Called
 *  by the Preferences page's toggle. */
export function publishTaskRowPlaceEnd(next: boolean) {
  // Bump FIRST so a read already in flight drops its (stale) answer.
  generation += 1;
  reading = Promise.resolve();
  set(next);
  try {
    localStorage.setItem(BROADCAST_KEY, JSON.stringify({ on: next, at: Date.now() }));
  } catch {
    // Storage may be unavailable; the other documents re-read on focus.
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => {
    if (ev.key !== BROADCAST_KEY || !ev.newValue) return;
    try {
      const on = (JSON.parse(ev.newValue) as { on?: unknown }).on === true;
      generation += 1;
      reading = Promise.resolve();
      set(on);
    } catch {
      // Malformed: the next focus re-reads.
    }
  });
}

/** Subscribe. The first reader triggers the one read; later ones reuse it. */
export function useTaskRowPlaceEnd(): boolean {
  const [current, setCurrent] = useState(enabled === true);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(enabled === true);
    void read();
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return current;
}
