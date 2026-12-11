// Whether the Tasks search is the conversation search of D1608 — the
// `task_search_enabled` preference (shell/prefs.py, Preferences › Chats &
// tasks › "Search conversations"). DEFAULT OFF: off, the page filters exactly
// as it did before D1608 (tasks-lib `taskMatches`' legacy path), asks the
// server nothing, and draws no marks, match lines or chat landings.
//
// THE GATE LIVES IN A FEW ENTRY POINTS, not in every leaf: Scheduled.tsx (the
// matcher, the transcript fetch, and the contexts every mark, snippet and
// landing reads — empty when off), the search field (TaskFilterControls'
// `searchV2`), the List's fold placement, and WorkspaceHost's re-landing of
// an open chat. The server answers `disabled` on its own (routers/tasks).
//
// The module-level cache + subscribe of apps/explorer/lib/ranked-search-pref.ts:
// the page reads it on every render, and the Preferences switch publishes the
// PUT's answer so a Tasks page already on screen switches without a reload —
// in this document directly, in every other one (the Tasks page is often a
// frame of its own) through the `storage` broadcast apps/claude/feature-flag.ts
// uses for the chat recap switch.
import { useEffect, useState } from "react";
import { getPrefs, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";

let enabled: boolean | null = null;
let reading: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<(v: boolean) => void>();

function set(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  for (const listener of listeners) listener(next);
}

/** A window coming back re-reads (platform/lib/prefs-reread): the recovery for
 *  a broadcast this document never got (review, PR #2797) — a resolved first
 *  read is otherwise the answer for as long as the page lives. The generation
 *  check keeps a toggle made meanwhile from being overwritten. */
function onReread(fresh: Promise<Prefs>) {
  const departed = generation;
  fresh
    .then((p) => {
      if (generation === departed) set(p.task_search?.enabled === true);
    })
    .catch(() => {});
}

function read(): Promise<void> {
  onPrefsReread(onReread);
  if (reading) return reading;
  const departed = generation;
  reading = getPrefs()
    .then((p) => {
      if (generation === departed) set(p.task_search?.enabled === true);
    })
    .catch(() => {
      // A failed read is not an answer: stay off and let the next mount ask.
      reading = null;
    })
    .then(() => {});
  return reading;
}

/** The `localStorage` key the switch announces itself on, for the other
 *  documents of this app. */
export const TASK_SEARCH_BROADCAST_KEY = "fused-render:task-search";

function adopt(next: boolean) {
  generation += 1;
  reading = Promise.resolve();
  set(next);
}

/** Hand over a known-fresh answer — the prefs payload a PUT returned (the
 *  Preferences switch) — here and in every other document. */
export function publishTaskSearchEnabled(next: boolean) {
  adopt(next);
  try {
    localStorage.setItem(TASK_SEARCH_BROADCAST_KEY, JSON.stringify({ on: next, at: Date.now() }));
  } catch {
    // Storage may be unavailable; another document re-reads on its next mount.
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => {
    if (ev.key !== TASK_SEARCH_BROADCAST_KEY || !ev.newValue) return;
    try {
      adopt((JSON.parse(ev.newValue) as { on?: unknown }).on === true);
    } catch {
      // Malformed: the next mount re-reads.
    }
  });
}

/** Subscribe. Off until the first read lands — the server's own default. */
export function useTaskSearchEnabled(): boolean {
  const [current, setCurrent] = useState(enabled ?? false);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(enabled ?? false);
    void read();
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return current;
}
