// Whether the left bar's list under its + is an INBOX — the
// `tasks_inbox_enabled` preference (shell/prefs.py), an Experimental flag,
// default off (D1632; Akshil, 2026-12-13: "the space below + where we show
// tasks from all tabs, we are making it like an inbox"). Read by the rail
// (shell/claude-rail/ClaudeRail), and only acted on with "Tasks on the left".
//
// canvases-flag.ts's shape — one read per page load through the single-flight
// `getPrefsShared`, a generation guard so a read that left before a newer
// answer cannot land over it — plus the two ways a flip made elsewhere gets
// here: the switch lives on the Preferences page (a tab's frame, or the
// settings modal) while the rail is the host's, so the prefs channel
// (api.ts `onPrefsWrittenElsewhere`) and the window's return
// (prefs-reread.ts) are both heard.
import { useSyncExternalStore } from "react";
import { getPrefsShared, onPrefsWrittenElsewhere, type Prefs } from "@platform/lib/api";
import { onPrefsReread } from "@platform/lib/prefs-reread";

/** Off until an answer lands: the flag defaults off. */
let enabled = false;
let generation = 0;
let started = false;
const listeners = new Set<() => void>();

/** `=== true`: opt-in, so a server that predates the field reads as off. */
const answer = (p: Prefs): boolean => p.tasks_inbox_enabled === true;

function set(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  for (const fn of [...listeners]) fn();
}

/** The newest prefs `revision` taken here, from a read or from the channel:
 *  of two answers the larger is the newer, whichever arrived first
 *  (tasks-left-flag's guard; CodeRabbit and Bugbot on #2902 — a slow first
 *  read landing after a newer re-read put the old value back). */
let newest = -Infinity;
const outdated = (p: Prefs): boolean => typeof p.revision === "number" && p.revision < newest;
function take(p: Prefs): void {
  if (typeof p.revision === "number" && p.revision > newest) newest = p.revision;
  set(answer(p));
}
/** Reads already taken in: prefs-reread hands the SAME in-flight GET to every
 *  asker, and a second registration would give it a newer generation. */
const registered = new WeakSet<Promise<Prefs>>();

/** One read's answer, unless something newer was heard while it was out. A
 *  failed read is not an answer: what stands, stands. */
function read(fresh: Promise<Prefs>): void {
  if (registered.has(fresh)) return;
  registered.add(fresh);
  const departed = generation;
  fresh
    .then((p) => {
      if (generation === departed && !outdated(p)) take(p);
    })
    .catch(() => {});
}

function start(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  read(getPrefsShared());
  try {
    onPrefsReread(read);
    onPrefsWrittenElsewhere((p) => {
      if (outdated(p)) return;
      generation += 1;
      take(p);
    });
  } catch {
    /* no window events: the first read is all there is */
  }
}

function subscribe(fn: () => void): () => void {
  start();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The value now. */
export function tasksInboxNow(): boolean {
  return enabled;
}

/** React hook. Off on the server render and until the first answer. */
export function useTasksInbox(): boolean {
  return useSyncExternalStore(subscribe, tasksInboxNow, () => false);
}

/** Hand over a known-fresh answer — call after a successful PUT. */
export function publishTasksInbox(on: boolean): void {
  generation += 1;
  set(on);
}
