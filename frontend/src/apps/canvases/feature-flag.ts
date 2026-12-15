// Whether Canvases is OFFERED on this machine — the `canvases_enabled`
// preference (D427, shell/prefs.py), read by the shell rather than by the
// canvases app: the sidebar shows its Canvases section and the Settings menu
// its entry only once someone has turned the feature on. Default off.
//
// THE ONLY GATE (owner, 2026-10-22). It used to be ANDed with a second store,
// "is there an account behind it" (logged-in.ts, D358), which on a new machine
// meant turning the feature on showed nothing until a sign-in had happened
// somewhere. The section now appears with the switch; its "+ Canvas" row
// opens the catalog, which explains a CLI-missing / signed-out state itself
// and is where sign-in happens. The account store is gone with its last
// reader.
//
// A SEPARATE MODULE FROM index.ts (the reason glyph.tsx is split out too): the
// barrel re-exports Canvases/CanvasWorkspace, so a sidebar that read the flag
// through it would pull the whole canvases app — workspace, embed
// host — into the shell's main bundle for one boolean. Import this file
// directly and the app itself stays lazy behind its route.
//
// ONE FETCH, NOT A POLL. This pref can only change on the Preferences page of
// this app, and that page PUBLISHES its new value, so the section appears or
// disappears the moment the checkbox settles. A hand-edited prefs.json is
// picked up on the next load, which is the same deal every other pref on that
// page offers.
//
// EVERY DOCUMENT FOLLOWS THE SWITCH: Settings is a frame of its own (settings-
// modal.ts) while the strip's + menu and the sidebar are the host's, and each
// document has its own copy of this module — a publish in the frame never
// reached the host, so "+ Canvas" stayed missing until a reload. Another
// document's PUT arrives through the prefs channel (api.ts
// `onPrefsWrittenElsewhere`) and lands here as a publish would.
import { useEffect, useState } from "react";
import { getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { publishCanvasesFlag } from "@platform/lib/canvases-flag";
import { announceBotsChanged } from "@platform/lib/botsPulse";

/** THE LAST ANSWER, REMEMBERED ACROSS A RELOAD (owner, 2026-12-03: "when I
 *  turn the flag on/off it flickers"): the read lands after the first paint,
 *  so on every reload — the workspace switch reloads the window — the sidebar
 *  drew without its Canvases section and then inserted it ~450 ms later,
 *  pushing Favourites down. The last answer is kept in localStorage and is
 *  the first render's; the read corrects it. Only the boolean is kept — the
 *  bots' doors keep theirs the same way (platform/lib/bots-available
 *  `memoRead`). */
const MEMO_KEY = "fused-render:canvases-enabled";
function memoRead(): boolean | null {
  try {
    const v = localStorage.getItem(MEMO_KEY);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null; // no storage: no first guess
  }
}
function memoWrite(v: boolean): void {
  try {
    localStorage.setItem(MEMO_KEY, v ? "1" : "0");
  } catch {
    /* no storage: nothing remembered */
  }
}

/** The last answer — this document's, else the memo's — or `null` while
 *  nobody has answered here or before. Null renders as OFF: the flag defaults
 *  off, so hiding until the answer lands never flashes an entry the reader
 *  turned off, whereas assuming on would. (A remembered ON that another
 *  window has since turned off shows until the read lands: the memo is a
 *  guess, as the bots' is.) */
let enabled: boolean | null = memoRead();
/** The in-flight read, shared — the sidebar remounts on every navigation (App
 *  keys it on the nav epoch), and a fresh GET per trip is waste when the value
 *  cannot change without this module being told. */
let reading: Promise<void> | null = null;
/** Which answer is newest: a publish bumps
 *  it, and a read that DEPARTED earlier drops its result rather than
 *  overwriting the fresher one. Nothing else can cancel an in-flight GET — a
 *  reader who lands on /preferences and flips the checkbox before that GET
 *  resolves would otherwise watch the row they just enabled vanish when the
 *  pre-toggle payload arrives. */
let generation = 0;
const listeners = new Set<(v: boolean) => void>();

function set(next: boolean) {
  // Remembered even when unchanged: an answer equal to the memo's guess is
  // already written, and a first answer with no memo is what writes it.
  if (enabled === next) {
    memoWrite(next);
    return;
  }
  enabled = next;
  memoWrite(next);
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
  reading = getPrefsShared() // single-flight across flag modules (api.ts)
    .then((p) => {
      if (generation === departed && !outdated(p)) {
        note(p);
        set(p.canvases.enabled);
      }
    })
    .catch(() => {
      // A failed read is not an answer: leave `enabled` as it was (off, the
      // default, on a first load) and let the next mount try again rather than
      // pinning "off" for the session because one GET lost a race with a
      // server restart.
      reading = null;
    })
    .then(() => {});
  return reading;
}

/** Turning Canvases on seeds the shipped experts on the server after the PUT has answered, one expert at a time.
 *  Each of these asks the experts list (and the bots pulse) again, so they appear within seconds, not on the idle
 *  30 s poll. */
export const EXPERTS_SEEDED_AFTER_MS = [2_000, 6_000, 15_000];

/**
 * Hand over a known-fresh answer — the prefs payload a PUT returned.
 *
 * Called by the Preferences page's toggle, which already has the whole updated
 * `Prefs` in hand: the sidebar is mounted beside it, so without this the reader
 * flips the checkbox and the row they just enabled does not appear until they
 * navigate.
 */
export function publishCanvasesEnabled(next: boolean) {
  // Bump FIRST: a read already in flight departed on the old generation and
  // will now drop its answer instead of writing the pre-toggle value over this
  // one. Reassigning `reading` alone would not have done it — that only stops a
  // later mount from starting another GET, and the chain already running keeps
  // its `.then`.
  generation += 1;
  reading = Promise.resolve();
  const turnedOn = next && enabled !== true;
  set(next);
  if (turnedOn) for (const ms of EXPERTS_SEEDED_AFTER_MS) setTimeout(announceBotsChanged, ms);
  // The platform-side copy (platform/lib/canvases-flag.ts) for readers that
  // may not import this app — the explorer's "S3" search group.
  publishCanvasesFlag(next);
}

if (typeof window !== "undefined") {
  // Another document's PUT (the Settings frame, another window): newer than
  // any read in flight here. The channel drops a payload older than one this
  // page has already seen.
  onPrefsWrittenElsewhere((p) => {
    if (!p?.canvases || outdated(p)) return;
    note(p);
    publishCanvasesEnabled(p.canvases.enabled);
  });
}

/** Subscribe. The first reader triggers the one read; later ones reuse it. */
export function useCanvasesFeature(): boolean {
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
