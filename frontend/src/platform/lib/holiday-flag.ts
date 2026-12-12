// Holiday decorations (D1628): a Santa hat on the left rail's Fused mark
// (shell/GlobalSidebar) and light snow across the header band (platform/ui/
// HolidaySnow), from Dec 1 to Jan 7 in local time, every year — the
// `holiday_decorations_enabled` preference (shell/prefs.py, Preferences ›
// General › Appearance). DEFAULT ON: only a stored `false` is off. The season
// rule is Fused Workbench's own (application client/src/udfrun/components/
// shared/christmas-decorations.tsx `isHolidaySeason`), so both apps dress up
// and undress on the same days.
//
// Same shape as tasks-left-flag.ts, smaller — ONE FETCH, NOT A POLL, through
// the single-flight `getPrefsShared`, a `generation` counter so a publish
// made while a read is in flight wins, and a localStorage memo ("1" / "0") so
// a reader who turned it off does not see the hat flash in on every reload
// before the read lands. No memo yet: nothing until the read answers.
//
// EVERY DOCUMENT FOLLOWS THE SWITCH: the Preferences page is often a frame of
// its own while the rail and the band are the host's. A flip reaches the
// others through the prefs channel (api.ts `onPrefsWrittenElsewhere`), the
// memo's `storage` event, and the re-read when a window comes back
// (prefs-reread.ts).
import { useSyncExternalStore } from "react";
import { getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";

/** True from Dec 1 through Jan 7 (local time), every year. */
export function isHolidaySeason(now: Date = new Date()): boolean {
  const month = now.getMonth();
  return month === 11 || (month === 0 && now.getDate() <= 7);
}

/** localStorage memo of the last answer: "1" or "0". */
export const HOLIDAY_MEMO_KEY = "fused-render:holiday-decorations";

function memoRead(): boolean | null {
  try {
    const v = localStorage.getItem(HOLIDAY_MEMO_KEY);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null;
  }
}

function memoWrite(v: boolean): void {
  try {
    localStorage.setItem(HOLIDAY_MEMO_KEY, v ? "1" : "0");
  } catch {
    /* no storage: nothing remembered */
  }
}

/** `!== false`: default on, so a server that predates the field reads as on. */
const answer = (p: Prefs) => p.holiday_decorations?.enabled !== false;

let value = memoRead() === true;
let generation = 0;
const listeners = new Set<() => void>();

function adopt(next: boolean): void {
  if (value === next) return;
  value = next;
  for (const fn of [...listeners]) fn();
}

function take(p: Prefs): void {
  const next = answer(p);
  memoWrite(next);
  adopt(next);
}

/** Reads already taken in: prefs-reread hands the same in-flight GET to every
 *  window return made while it is out. */
const registered = new WeakSet<Promise<Prefs>>();

function read(fresh: Promise<Prefs>): void {
  if (registered.has(fresh)) return;
  registered.add(fresh);
  const departed = generation;
  fresh
    .then((p) => {
      if (generation === departed) take(p);
    })
    .catch(() => {
      /* a failed read is not an answer: what stands, stands */
    });
}

if (typeof window !== "undefined") {
  read(getPrefsShared()); // single-flight across flag modules (api.ts)
  try {
    onPrefsReread(read);
    onPrefsWrittenElsewhere((p) => {
      generation += 1;
      take(p);
    });
    window.addEventListener("storage", (e: StorageEvent) => {
      if (e.key !== HOLIDAY_MEMO_KEY) return;
      generation += 1;
      adopt(e.newValue === "1");
    });
  } catch {
    /* no window events: the first read and the memo are all there is */
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function enabledNow(): boolean {
  return value;
}

/** Hand over a known-fresh answer — call after a successful PUT. */
export function publishHolidayDecorations(on: boolean): void {
  // Bump FIRST so a read already in flight drops its (stale) answer.
  generation += 1;
  memoWrite(on);
  adopt(on);
}

/** Whether to dress up now: the switch on AND the season. */
export function useHolidayDecorations(): boolean {
  const on = useSyncExternalStore(subscribe, enabledNow, () => false);
  return on && isHolidaySeason();
}
