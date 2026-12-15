// The `canvases_enabled` preference (D427, shell/prefs.py) for code that may
// not import apps/canvases (scripts/check-boundaries.mjs) — today the explorer
// home search's "S3" group (apps/explorer/RemoteHitsGroup.tsx).
//
// The same module-level cache + subscribe shape as apps/canvases/feature-flag.ts
// and apps/explorer/lib/ranked-search-pref.ts: one read per page load (through
// the single-flight `getPrefsShared`, so it shares the GET those modules fire),
// a generation guard so a read that departed before a publish cannot overwrite
// it, and `publishCanvasesFlag` for the Preferences toggle. That toggle calls
// apps/canvases/feature-flag.ts's `publishCanvasesEnabled`, which forwards here,
// so a reader of this module hears it at once.
//
// Default OFF, like the canvases flag itself: null/unread renders as off.
//
// Another document's PUT (the Settings frame, another window) arrives through
// the prefs channel (api.ts `onPrefsWrittenElsewhere`), as in feature-flag.ts:
// a document that never imports the canvases app still follows the switch.
import { useEffect, useState } from "react";
import { getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";

let enabled: boolean | null = null;
let reading: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<(v: boolean) => void>();

function set(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  for (const listener of listeners) listener(next);
}

/** The newest prefs `revision` applied here, from a read or another
 *  document's PUT (holiday-flag.ts's rule): a broadcast older than the read
 *  already taken must not put the old answer back. None = never outdated. */
let newest = -Infinity;
function outdated(p: Prefs): boolean {
  return typeof p.revision === "number" && p.revision < newest;
}
function note(p: Prefs): void {
  if (typeof p.revision === "number" && p.revision > newest) newest = p.revision;
}

function read(): Promise<void> {
  if (reading) return reading;
  const departed = generation;
  reading = getPrefsShared()
    .then((p) => {
      if (generation === departed && !outdated(p)) {
        note(p);
        set(p.canvases.enabled);
      }
    })
    .catch(() => {
      // A failed read is not an answer: stay off and let the next mount retry.
      reading = null;
    })
    .then(() => {});
  return reading;
}

/** Hand over a known-fresh answer (the Preferences toggle's PUT reply). */
export function publishCanvasesFlag(next: boolean) {
  generation += 1;
  reading = Promise.resolve();
  set(next);
}

if (typeof window !== "undefined") {
  onPrefsWrittenElsewhere((p) => {
    if (!p?.canvases || outdated(p)) return;
    note(p);
    publishCanvasesFlag(p.canvases.enabled);
  });
}

/** Subscribe. Off until the first read lands. */
export function useCanvasesFlag(): boolean {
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
