// ATTACHED RAIL WINDOWS (owner, 2026-11-30) — the `rail_attach_enabled`
// preference (shell/prefs.py), default OFF. On, the open task's rail ring
// joins its window: the ring fills with the chat's background and the window
// sits flush against the rail. The answer is also mirrored onto <html> as
// `data-rail-attach` (at load from the memo, then on every change) so CSS can
// key on it.
//
// A prefs GET of its own, a departure-order guard so a publish beats a slower
// in-flight read, `null` meaning "not asked yet" (rendered as off), and the
// last answer remembered across a reload so nothing jumps after first paint.
import { useEffect, useState } from "react";
import { getPrefs, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";

const MEMO_KEY = "fused-render:rail-attach";
function memoRead(): boolean | null {
  try {
    const v = localStorage.getItem(MEMO_KEY);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null;
  }
}
function memoWrite(v: boolean): void {
  try {
    localStorage.setItem(MEMO_KEY, v ? "1" : "0");
  } catch {
    /* no storage: nothing remembered */
  }
}

function mirror(on: boolean): void {
  try {
    if (typeof document !== "undefined") {
      document.documentElement.toggleAttribute("data-rail-attach", on);
    }
  } catch {
    /* no document */
  }
}

let answer: boolean | null = memoRead();
mirror(answer === true);
let reading: Promise<void> | null = null;
/** A failed read is retried while a reader is mounted. */
const RETRY_MS = 15_000;
let retry: ReturnType<typeof setTimeout> | null = null;
// THE NEWEST ASK WINS, whatever order the answers land in (CodeRabbit, PR
// #2560): every read takes a number as it departs, and an answer is applied
// only if no later-departed one has been. A publish is a departure answered
// at once.
let departures = 0;
let applied = 0;
const listeners = new Set<(v: boolean | null) => void>();

/** The prefs payload's sub-object, read the server's way: only `true` is on. */
function fromPrefs(p: Prefs["rail_attach"]): boolean {
  return p?.enabled === true;
}

function set(next: boolean) {
  memoWrite(next);
  if (answer === next) return;
  answer = next;
  mirror(next);
  for (const listener of [...listeners]) listener(next);
}

function read(): Promise<void> {
  if (reading) return reading;
  const mine = ++departures;
  reading = getPrefs()
    .then((p) => {
      if (mine < applied) return;
      applied = mine;
      set(fromPrefs(p.rail_attach));
    })
    .catch(() => {
      reading = null;
      if (listeners.size > 0 && !retry) {
        retry = setTimeout(() => {
          retry = null;
          if (listeners.size > 0) void read();
        }, RETRY_MS);
      }
    })
    .then(() => {});
  return reading;
}

/** A known-fresh answer (the prefs payload a Settings control's PUT returned). */
export function publishRailAttach(next: Prefs["rail_attach"]) {
  applied = ++departures;
  reading = Promise.resolve();
  set(fromPrefs(next));
}

// Another tab's PUT: the prefs channel carries every written payload. A
// payload without the field is not an answer about it.
onPrefsWrittenElsewhere((p) => {
  if (p.rail_attach !== undefined) publishRailAttach(p.rail_attach);
});

// ANOTHER WINDOW FLIPPED THE SWITCH AND THIS ONE CAME BACK (platform/lib
// prefs-reread): with no BroadcastChannel the write above never arrives, and
// a window would keep the answer it loaded with. The shared re-read on focus
// brings the answer here, under the same departure-order guard; a failed read
// changes nothing. Followed from the first hook on, not at import: a store
// that only imports this module must not make a document re-read prefs.
let following = false;
function onReread(p: Promise<Prefs>): void {
  const mine = ++departures;
  p.then((prefs) => {
    if (mine < applied) return;
    applied = mine;
    set(fromPrefs(prefs.rail_attach));
  }).catch(() => {});
}

/** The switch as it is KNOWN: on, off, or `null` — not answered yet (no
 *  remembered answer and the read still out). The first reader triggers the
 *  one read; later ones reuse it. */
export function useRailAttachAnswer(): boolean | null {
  const [current, setCurrent] = useState<boolean | null>(answer);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(answer);
    if (!following) {
      following = true;
      onPrefsReread(onReread);
    }
    void read();
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return current;
}

/** The switch is on (not answered yet reads as off, the flag's default). */
export function useRailAttach(): boolean {
  return useRailAttachAnswer() === true;
}

/** The current answer, for non-hook readers (stores, a press's handler). */
export function railAttachNow(): boolean {
  return answer === true;
}

/** Test seams: forget the answer; or say it outright (no fetch). */
export function resetRailAttachFlagForTests() {
  reading = null;
  if (retry) clearTimeout(retry);
  retry = null;
  applied = ++departures;
  answer = null;
  mirror(false);
  try {
    localStorage.removeItem(MEMO_KEY);
  } catch {
    /* no storage */
  }
  for (const listener of [...listeners]) listener(null);
}
export function setRailAttachForTests(on: boolean) {
  publishRailAttach({ enabled: on });
}
