// Whether native browser tabs are OFFERED on this machine — the
// `browser_tabs_enabled` preference (shell/prefs.py), read by the entry points:
// the + menu's "New browser tab" (shell/workspace NewTabMenu), the
// `/browser/<id>` page (apps/browser) and the Profiles settings row. Default
// off. `available` is whether this process could show one at all (the macOS
// app with its Chromium engine); the tab page asks the API for the live answer.
//
// Same shape as monitor-flag.ts — ONE FETCH, NOT A POLL: the pref changes only
// on Preferences, which PUBLISHES the new value, so the menu row appears or
// goes with the switch. The `generation` counter keeps a pre-toggle GET that
// lands after the publish from writing the old value back.
import { useEffect, useState } from "react";
import { getPrefsShared } from "@platform/lib/api";

/** The last answer, or `null` while nobody has asked yet. The menu treats null
 *  as OFF; the page holds on it (a reload must not flash "turned off"). */
let enabled: boolean | null = null;
let reading: Promise<void> | null = null;
let generation = 0;
const RETRY_MS = 3000;
const listeners = new Set<(v: boolean | null) => void>();

function set(next: boolean) {
  if (enabled === next) return;
  enabled = next;
  for (const listener of listeners) listener(next);
}

function read(): Promise<void> {
  if (reading) return reading;
  const departed = generation;
  reading = getPrefsShared()
    .then((p) => {
      // `=== true`: opt-in, so a server that predates the field reads as off.
      if (generation === departed) set(p.browser_tabs?.enabled === true);
    })
    .catch(() => {
      // A failed read is not an answer: retry while someone listens.
      reading = null;
      setTimeout(() => {
        if (enabled === null && listeners.size > 0) void read();
      }, RETRY_MS);
    })
    .then(() => {});
  return reading;
}

/** Hand over a known-fresh answer — the prefs payload a PUT returned. */
export function publishBrowserTabsEnabled(next: boolean) {
  generation += 1;
  reading = Promise.resolve();
  set(next);
}

/** Subscribe. `null` until the one shared read lands, `true`/`false` after. */
export function useBrowserTabsFeature(): boolean | null {
  const [current, setCurrent] = useState<boolean | null>(enabled);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(enabled);
    void read();
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return current;
}
