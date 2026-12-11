// What the sidebar's Tasks entry knows about the Tasks page, shared by the two
// readers of it: the entry itself (GlobalSidebar) and the page (Scheduled).
//
// ONE POLL, TWO READERS — the shape aiRuntime.ts established for the AI Models
// dot, for the same reason. The sidebar needs two numbers and the page needs
// every row; polling twice would ask the same endpoint twice a minute for one
// answer, and worse, the two would disagree for a beat after anything changed.
// So the poll lives here, the sidebar subscribes, and the PAGE publishes what
// its own poll returned (publishTasks) — which resets the timer below, so while
// the page is open this module never calls the server at all.
//
// The cadence follows the state, not the clock: while something is running the
// dot's colour can change on any tick, and while nothing is running the only
// thing that can move is a completion nobody is waiting on this second. An idle
// machine costs one compact `GET /api/tasks/pulse` every 30 seconds. Only the
// Tasks page itself asks for titles, paths, descriptions, and message previews.
//
// WHAT IS NOT HERE: the route. "The reader has landed on /tasks" is the
// sidebar's fact, not this module's — it calls markTasksSeen() — because a store
// that reads location.pathname is a store that has to be told when the pathname
// changes.
//
// AND THE FULL LISTING TOO, since 2026-09-15 — see "THE LISTING FEED" at the
// foot of this file. Same argument one width over: every surface that wants
// `/api/tasks` rows live was opening its own long-poll, and a wall of twelve
// chat cards opened twelve.
import { useEffect, useState } from "react";
import { queueEnabled } from "@apps/claude/feature-flag";
import { getTasks, getTasksPulse, putTasksSeen } from "@platform/lib/api";
import { sharedLongPollFetch } from "@platform/lib/sharedLongPoll";
import type { Task, TaskPulseTask } from "@platform/lib/api";
import {
  EMPTY_TASKS_PULSE,
  mergeTaskChanges,
  parseTasksSeen,
  sameSeen,
  samePulse,
  seenAfterVisit,
  tasksPulse,
} from "./tasks-lib";
import type { TasksPulse, TasksSeen } from "./tasks-lib";
import { CHAT_ACTIVITY_KEY, TASKS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { requestTasksChanges } from "@platform/lib/tasksChangesSocket";
import type { TasksChangesParams } from "@platform/lib/tasksChangesSocket";

/** While something is running. Faster than the page's own 20s poll on purpose:
 *  this is the interval a "it finished" mark waits out. */
const ACTIVE_MS = 10_000;
const IDLE_MS = 30_000;

let tasks: TaskPulseTask[] = [];
/** The "done and unread" dismissals, `task key -> last_active` — the SERVER's
 *  map (`read.json`'s `__seen_done__`, D1386), mirrored here. See "THE SEEN
 *  MAP" below. */
let seen: TasksSeen = {};
let pulse: TasksPulse = EMPTY_TASKS_PULSE;
let timer: number | null = null;
let inFlight = false;
/** Which answer is newest. Every publish bumps it; a self-poll captures it on
 *  departure and publishes only if nothing fresher landed while it was in
 *  flight (bugbot, 2026-08-18: a stale self-poll resolving after the page's
 *  own publish must lose, not overwrite). */
let generation = 0;
/** Has a real answer landed? `tasks` is `[]` both before the first read and on a
 *  machine with no tasks, and those two must not be treated alike — see
 *  markTasksSeen, where mistaking one for the other throws away the reader's
 *  dismissals. */
let loaded = false;
/** How many owners are feeding this store from their OWN poll (the Tasks page).
 *  While there is one, this module does not poll at all — see schedule. */
let feeders = 0;
const listeners = new Set<(p: TasksPulse) => void>();
/** Readers of the ROWS rather than the summary (the sidebar's Current apps
 *  section). Fired on every publish, not only on a changed summary: two
 *  answers with the same running/unseen counts can still name different
 *  projects. Counted with `listeners` for the poll's start/stop, so a rows
 *  reader alone keeps the poll alive too. */
const rowListeners = new Set<(rows: TaskPulseTask[]) => void>();

// ---- THE SEEN MAP --------------------------------------------------------
//
// Which completions the reader has been shown lives on the server since D1386:
// `POST /api/tasks/seen` writes it (whole map, the client computes the next
// one) and every `GET /api/tasks/pulse` answer carries it back. It used to be a
// localStorage row, and localStorage is per ORIGIN — the desktop app walks
// ports 1777..1787 then an ephemeral one, each a new origin with empty storage,
// so a relaunch on another port lit the dot for every finished task the reader
// had already looked at.
//
// The pulse's map is the truth, adopted on every answer that carries one —
// EXCEPT while this window's own write is in flight or newer than the request:
// that answer left before the server heard the write, so adopting it would
// put the dot back for a beat (and, off /tasks, until the next stamp). The
// write's own answer is adopted instead. A failed write keeps the local map
// for the session; it simply does not survive a relaunch.

/** Writes sent and not yet answered. */
let seenWritesInFlight = 0;
/** Bumped by every local write, so a pulse that departed before it is known
 *  to be older than the map this window holds. */
let seenEpoch = 0;
/** Has the server's map landed at least once (see `ensureSeen`)? */
let seenFromServer = false;
let seenSeeding = false;
/** A visit `markTasksSeen` had to hold back because the server's map was not
 *  in yet — run once it lands (see `markTasksSeen`). */
let visitPending = false;

function adoptServerSeen(next: TasksSeen | undefined, departedEpoch: number) {
  if (!next || typeof next !== "object") return; // an older server: keep ours
  if (seenWritesInFlight > 0 || departedEpoch !== seenEpoch) return;
  seenFromServer = true;
  if (!sameSeen(seen, next)) {
    seen = next;
    recompute();
  }
  if (visitPending) {
    visitPending = false;
    markTasksSeen();
  }
}

function writeSeen(next: TasksSeen) {
  if (sameSeen(seen, next)) return;
  seen = next;
  seenEpoch += 1;
  recompute();
  sendSeen(next);
}

function sendSeen(next: TasksSeen) {
  seenWritesInFlight += 1;
  putTasksSeen(next).then(
    (r) => {
      seenWritesInFlight -= 1;
      // Newest write wins: an earlier write's answer must not undo a later one.
      if (seenWritesInFlight === 0 && sameSeen(seen, next)) adoptServerSeen(r.seen, seenEpoch);
    },
    () => {
      seenWritesInFlight -= 1;
    },
  );
}

/** A reader subscribed while somebody ELSE is the poller (the Tasks page, a
 *  chat's listing feed): those answers are `/api/tasks` rows, which carry no
 *  seen map, so the first pulse this module would have asked for never comes.
 *  Ask once for the map alone. */
function ensureSeen() {
  if (seenFromServer || seenSeeding) return;
  seenSeeding = true;
  const departed = seenEpoch;
  getTasksPulse().then(
    (r) => {
      seenSeeding = false;
      adoptServerSeen(r.seen, departed);
    },
    () => {
      seenSeeding = false;
    },
  );
}

// The one-shot import (D1386): the old localStorage row is read ONCE on the
// first load of this build, merged over the server's map (later stamp wins per
// key), written back through the normal write path, and removed. No
// server-side "already imported" marker — a second window racing this one
// re-pushes the same stamps, harmless. A failed write leaves the key so the
// next load retries; the session shows the imported map either way.
const LEGACY_TASKS_SEEN_KEY = "fused-render:tasks-seen";

function importLegacySeen() {
  let legacy: TasksSeen;
  try {
    const raw = localStorage.getItem(LEGACY_TASKS_SEEN_KEY);
    if (raw === null) return;
    legacy = parseTasksSeen(raw);
    if (!Object.keys(legacy).length) {
      localStorage.removeItem(LEGACY_TASKS_SEEN_KEY);
      return;
    }
  } catch {
    return; // No store: nothing was ever saved here.
  }
  seen = legacy;
  seenEpoch += 1;
  seenWritesInFlight += 1;
  const done = () => {
    seenWritesInFlight -= 1;
  };
  getTasksPulse()
    .then((r) => {
      const merged: TasksSeen = { ...(r.seen ?? {}) };
      for (const [key, at] of Object.entries(legacy)) {
        if (!(merged[key] >= at)) merged[key] = at;
      }
      return putTasksSeen(merged);
    })
    .then(
      (r) => {
        done();
        try {
          localStorage.removeItem(LEGACY_TASKS_SEEN_KEY);
        } catch {
          /* removal failed: the next load re-pushes the same stamps */
        }
        adoptServerSeen(r.seen, seenEpoch);
      },
      done,
    );
}

if (typeof window !== "undefined") importLegacySeen();

/** Publish only on a CHANGED pair. Every poll and every page publish lands here,
 *  and the sidebar re-rendering four times a minute over two identical numbers
 *  is the sort of cost that is invisible until it is not. It is also what stops
 *  the sidebar's own "mark seen while on /tasks" effect from looping. */
function recompute() {
  const next = tasksPulse(tasks, seen);
  if (samePulse(pulse, next)) return;
  pulse = next;
  for (const listener of listeners) listener(next);
}

async function poll() {
  if (inFlight) return;
  inFlight = true;
  const departed = generation;
  try {
    const departedSeen = seenEpoch;
    const r = await getTasksPulse();
    const answer = r.tasks ?? [];
    // The seen map first, and whatever happened to the rows: it is its own
    // fact (THE SEEN MAP above), and adopting it AFTER the publish would draw
    // every done-unread dot for one tick on boot.
    adoptServerSeen(r.seen, departedSeen);
    // A feeder or the listing feed took over, or a fresher publish landed, while
    // this request was in the air: this answer is already history. Drop it.
    if (!fedElsewhere() && generation === departed) publishTasks(answer);
  } catch {
    // A failed read is not news: the sidebar keeps the last answer it had rather
    // than dropping a dot because one poll lost a race with a restart.
  } finally {
    inFlight = false;
    schedule();
  }
}

/**
 * IS SOMEBODY ELSE THE POLLER?
 *
 * Two owners can say yes, and every guard in this module has to ask BOTH
 * (bugbot, 2026-09-15). The Tasks page's `useTasksFeeder` was the first, and
 * `schedule`/`pokeTasks` learned about the listing feed when it landed — but
 * `poll` and the two subscribe hooks were still asking only about feeders, so a
 * sidebar remounting while a CHAT held the listing (no Tasks page anywhere)
 * fired `/api/tasks/pulse` and published its thinner answer over the full rows
 * the feed had just handed us: two reads, two sources, and a dot that disagreed
 * with the rows under it until the next tick.
 *
 * One predicate so the next owner cannot be added to three of four places.
 */
function fedElsewhere(): boolean {
  return feeders > 0 || listingSubs.size > 0;
}

/**
 * Arm the next self-poll — or, deliberately, do not.
 *
 * NOTHING IS POLLED WHILE SOMEONE ELSE IS FEEDING US (bugbot, 2026-08-18).
 * Restarting the timer on every publish was not enough: the page polls every 20s
 * and this module re-armed at 10s whenever anything was running, so the busiest
 * case — the Tasks page open with work in flight — fired an EXTRA request between
 * the page's own, which is exactly the double-poll the shared store exists to
 * prevent. A feeder is not a hint about timing, it is a statement that this
 * module is not the poller, so the timer simply does not run.
 */
function schedule() {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  // A LISTING FEED IS A FEEDER TOO (2026-09-15). It publishes every row of
  // every answer through publishTasks, so a pulse poll beside it is the same
  // double-poll the feeder rule exists to prevent — just spent on the smaller
  // endpoint.
  // THE FAST LANE FOLLOWS THE SAME RULE AS THE TIMER, and is started and
  // stopped from the same place so the two can never disagree about who is
  // polling (see `syncFeedLane`).
  syncFeedLane();
  if (listeners.size + rowListeners.size === 0 || fedElsewhere()) return;
  timer = window.setTimeout(poll, pulse.running > 0 ? ACTIVE_MS : IDLE_MS);
}

// ---- the fast lane -----------------------------------------------------------
//
// "1 running" IN THE RAIL SHOULD BE INSTANT, and on the two intervals above it
// was not: a run that started the moment after a poll went unmentioned for ten
// seconds, and one that started on an idle machine for thirty (Akshil,
// 2026-09-12: "should be instant… everywhere in UI"). The number itself is
// cheap to fetch; what was slow was WAITING to ask.
//
// So while this module is the poller — a pulse reader mounted and NOBODY
// feeding it — it follows the document's own listing feed (`subscribeListing`,
// below), which long-polls `/api/tasks/changes` against the server's change
// watcher and answers the moment a session starts, resumes, takes a prompt,
// grows, or any queue verb rings it. The feed publishes every answer through
// `publishTasks`, so the rail moves on the same tick the Tasks page would; the
// intervals above stay exactly as they were, as the floor under a watcher that
// missed something.
//
// ONE POLLER, STILL. The feed counts as a feeder (`fedElsewhere`), so the pulse
// timer stands down the moment the lane opens — one socket, one listing, and
// the sidebar comes along without a second connection. A page that runs the
// feed itself (Tasks, a chat) is the same subscription refcounted, not a second
// one; `useTasksFeeder` stands the whole module down, this lane included, and
// starting it back up is the same `schedule()` call that re-arms the timer.

/** This module's own subscription to the listing feed, or null while the lane
 *  is closed. */
let feedLane: (() => void) | null = null;

function syncFeedLane() {
  const wanted =
    listeners.size + rowListeners.size > 0 &&
    feeders === 0 &&
    typeof document !== "undefined" &&
    typeof window !== "undefined";
  if (!wanted) {
    if (feedLane) {
      const stop = feedLane;
      feedLane = null;
      stop();
    }
    return;
  }
  if (feedLane) return;
  // CLAIM THE SLOT BEFORE SUBSCRIBING. `subscribeListing` calls `schedule()`
  // synchronously when it is the first subscriber, and `schedule()` comes back
  // here — so with the slot still empty the nested call subscribed a SECOND
  // no-op reader whose disposer was then dropped, `listingSubs` could never
  // return to zero, and the long-poll outlived every reader for the life of
  // the document (merge audit, 2026-09-16). The rows arrive through
  // `publishTasks` inside the feed; nothing to do with the event itself.
  feedLane = () => {};
  feedLane = subscribeListing(() => {});
}

/** The window event a poke sends when a feeder page owns the poll: the store
 *  may not fetch over a feeder (that is the double-poll again), so it asks THE
 *  PAGE to run its own reload now. Scheduled.tsx listens for exactly this and
 *  publishes back through publishTasks, the same round trip as its timer. */
export const TASKS_POKE_EVENT = "fused-render:tasks-poke";

/**
 * "Something just changed — re-read NOW rather than on the next tick."
 *
 * Called by the surfaces that learn a scheduled run ended long before any timer
 * here would: the queue card's job snapshot (about a second behind the turn —
 * ActivityDock) and the schedule's own done/failed events (App wiring
 * useScheduleEvents). Without this the sidebar and the Tasks page sat out
 * their 10–30s cadences while the status bar already said finished —
 * the same run, two answers, for most of a minute (Akshil, 2026-08-19: "if
 * finished in one, finished in the other").
 *
 * The feeder contract is honoured, not bypassed: while the Tasks page is
 * feeding this store the store must not fetch (that is the double-poll the
 * feeder exists to prevent), so the poke is forwarded to the page as a window
 * event and the page's OWN reload answers. Unfed, the store polls itself
 * immediately — poll() already carries the in-flight and generation guards, so
 * a poke can never land a stale answer over a fresher one.
 */
export function pokeTasks() {
  // The listing feed answers for the rows — one read for the document, whoever
  // is watching them — and the page event below still answers for the schedule
  // and the queue, which are its own two feeds and not this module's.
  if (listingSubs.size > 0) refreshListing();
  if (feeders > 0) {
    window.dispatchEvent(new Event(TASKS_POKE_EVENT));
    return;
  }
  if (listingSubs.size > 0) return;
  // Nobody reading and nobody feeding: nothing on screen to update, and a
  // fetch for an unmounted sidebar is the waste schedule() already refuses.
  if (listeners.size + rowListeners.size === 0) return;
  void poll();
}

/** The localStorage key the chat (apps/claude ClaudeChat `stampChatActivity`)
 *  stamps when an interactive turn starts or ends — a SIGNAL, not state (D1386
 *  keeps those in storage). Interactive turns create no sys:schedule job and no
 *  schedule event — neither producer above fires for them — so a follow-up
 *  typed into a chat left every tasks surface stale until its next slow poll
 *  (Akshil, 2026-08-19: "the task's unread status does not update"). Every
 *  same-origin document EXCEPT the writer receives a `storage` event for the
 *  stamp, so a Tasks page open in another window hears the turn for free, with
 *  no postMessage and no new endpoint. The literal has one home,
 *  platform/lib/tasksChanged; re-exported here for the shell's readers. */
export { CHAT_ACTIVITY_KEY };

/** The storage half of that poke: App forwards every storage event's key here,
 *  and only the chat's stamp is news about /api/tasks — the other rows this
 *  origin writes (list memory, other signals) are the readers' own business. */
export function pokeOnChatActivity(key: string | null) {
  if (key === CHAT_ACTIVITY_KEY) pokeTasks();
}

/**
 * The rows as they stand RIGHT NOW, read synchronously.
 *
 * For a first render, not for a subscription — useTasksPulseRows is still the
 * way to follow the rows over time. The Tasks page seeds its own state from
 * this so it can paint before /api/tasks answers (which is 2.9s on a cold
 * process): the sidebar's poll has usually already put every task's key,
 * status, project and title in here, and a row drawn from those is the same row
 * the listing will confirm. Empty until the first answer lands, which is the
 * behaviour the page had before this existed.
 */
/** Has the pulse's first real answer landed (`loaded`)? Until then an empty
 *  list says nothing about which chats exist. */
export function tasksPulseLoaded(): boolean {
  return loaded;
}

export function readTasksRows(): TaskPulseTask[] {
  return tasks;
}

/**
 * The last FULL /api/tasks answer of this JS session — remembered here, beside
 * the pulse rows, because both are the same question asked at two widths.
 *
 * The Tasks page unmounts on every navigation (App keys it on the nav epoch),
 * so List → Home → List used to throw away a complete listing and go back to a
 * skeleton while the same 2.9s call ran again. Module scope outlives the
 * component and dies with the reload, which is the right lifetime: a listing
 * carried across a reload could be arbitrarily old, and there is nothing to
 * invalidate it against before the page's own poll answers anyway.
 */
let listing: Task[] | null = null;

export function rememberListing(next: Task[]) {
  listing = next;
}

export function readListing(): Task[] | null {
  return listing;
}

/**
 * THE 20 s FLOOR READ, WITH THE ROWS IT DID NOT CHANGE KEPT (2026-10-05, macOS
 * 14 native windows).
 *
 * A full listing is a fresh object per row, and the List's rows are memoised
 * on the row object (`ScheduleTaskViews` `TaskRow`): a fresh object for a task
 * that has not moved is a re-render of a row that has nothing to redraw —
 * seven hundred of them, every twenty seconds, which on Safari 17's engine is
 * the pause the memo exists to remove. Deltas already keep what they did not
 * touch (tasks-lib.mergeTaskChanges folds into the held rows); this gives the
 * full read the same manners. A row whose JSON reads the same as the one held
 * under its key IS the held row; anything else — new key, any changed field,
 * a different field order — is the server's fresh object, which is exactly
 * what every reader got before this.
 *
 * `JSON.stringify` of 700 rows with three messages each is single-digit
 * milliseconds, once per floor read, off the render path.
 */
export function reuseUnchangedRows(held: Task[] | null, next: Task[]): Task[] {
  if (!held || held.length === 0 || next.length === 0) return next;
  const prior = new Map<string, Task>();
  for (const t of held) prior.set(t.key, t);
  let reused = false;
  const rows = next.map((t) => {
    const was = prior.get(t.key);
    if (!was || was === t) return t;
    // THE SERVER'S DIGEST FIRST (2026-10-09, D7): a row carries `row_hash`,
    // a short digest of its own content stamped at build time, so two rows
    // compare as two short strings. The stringify below is the fallback for
    // a row from a server that does not stamp one yet.
    if (was.row_hash && t.row_hash) {
      if (was.row_hash !== t.row_hash) return t;
    } else {
      try {
        if (JSON.stringify(was) !== JSON.stringify(t)) return t;
      } catch {
        return t;
      }
    }
    reused = true;
    return was;
  });
  return reused ? rows : next;
}

/** A poll that FAILED is news about the listing too: what is remembered may
 *  describe a server that has since gone away, and a remount seeding from it
 *  would paint rows over a page that then says "Tasks could not be loaded".
 *  Forgetting makes the next mount start from the skeleton, as a first visit
 *  does (review, #1079). */
export function forgetListing() {
  listing = null;
}

/** Hand over a known-fresh answer — what the Tasks page's own poll returned. */
export function publishTasks(next: TaskPulseTask[]) {
  generation += 1;
  tasks = next;
  loaded = true;
  recompute();
  for (const listener of rowListeners) listener(next);
  schedule();
}

/**
 * "I poll this endpoint myself; take my answers and do not make your own calls."
 *
 * The Tasks page holds one of these for as long as it is mounted, which is
 * exactly as long as its own poll is running. Mount/unmount rather than a
 * timestamp heuristic: the store then knows whether it is the poller instead of
 * guessing from how recently someone published.
 */
export function useTasksFeeder() {
  useEffect(() => {
    feeders++;
    schedule();
    return () => {
      feeders--;
      schedule();
    };
  }, []);
}

/**
 * The reader is looking at the page: every completion on screen counts as shown.
 *
 * Called on landing AND on every poll while the entry is active, which is what
 * makes the mark stay gone while the page is open — a dot pointing at a row the
 * reader is looking at is noise. It comes back when a task completes after the
 * visit, because that completion was never stamped (tasks-lib.seenAfterVisit).
 *
 * A NO-OP UNTIL A REAL ANSWER HAS LANDED (bugbot, 2026-08-18). The first render
 * on /tasks runs this against an EMPTY store — the fetch has not come back yet —
 * and stamping "every done task on screen" over an empty screen wrote `{}` and
 * threw away every dismissal the reader had. Someone who opened the page and
 * left before the first poll answered lost the lot, permanently. `loaded` is the
 * difference between "no tasks" and "no answer yet", and the write MERGES over
 * the answer (tasks-lib.seenAfterVisit) rather than replacing the map, so a
 * stamp survives anything short of its task leaving the list.
 *
 * AND A NO-OP UNTIL THE SERVER'S MAP HAS LANDED (D1386). The write REPLACES the
 * server's map with one computed here, so computing it over the empty `{}` this
 * module boots with — a /tasks boot where the page's listing feed publishes
 * rows (no seen map) before `ensureSeen` answers — would drop the carried
 * stamps of every task that is momentarily not done: the same loss as above,
 * one level down. The held-back visit is REMEMBERED (`visitPending`) and run
 * the moment the map is adopted: nothing else would re-run it — the sidebar's
 * effect re-fires only on a changed route or a changed pulse — so without
 * this the done dots stayed lit until the next count change.
 */
export function markTasksSeen() {
  if (!loaded) return;
  if (!seenFromServer) {
    visitPending = true;
    return;
  }
  visitPending = false;
  writeSeen(seenAfterVisit(tasks, seen));
}

/** Subscribe to the summary. Polling starts with the first reader and stops with
 *  the last — nothing polls on behalf of a sidebar nobody has mounted. */
export function useTasksPulse(): TasksPulse {
  const [current, setCurrent] = useState<TasksPulse>(pulse);
  useEffect(() => {
    listeners.add(setCurrent);
    // Read immediately rather than waiting out an interval: a sidebar that has
    // just mounted should not claim "nothing is running" for ten seconds first.
    //
    // UNLESS SOMEONE IS FEEDING US. The sidebar remounts on every navigation
    // (App keys it on the nav epoch), so an unconditional read here would fire a
    // second /api/tasks alongside the Tasks page's own on every trip to that
    // page — the same double-poll the feeder exists to prevent, just spent per
    // navigation instead of per tick. A feeder's answer is already on its way.
    //
    // AND A LISTING FEED COUNTS (`fedElsewhere`): a chat holding the feed
    // publishes the same rows through the same door, with no Tasks page in
    // sight, and this read would have landed a thinner answer over them.
    if (!fedElsewhere()) void poll();
    else {
      ensureSeen();
      schedule();
    }
    return () => {
      listeners.delete(setCurrent);
      schedule();
    };
  }, []);
  return current;
}

/** Subscribe to the compact rows themselves — `key`, `status`, `project`,
 *  `last_active` — for a reader that groups tasks rather than counts them (the
 *  sidebar's Current apps section, D487). Same store, same poll, same feeder
 *  contract as useTasksPulse: this is NOT a second /api/tasks poller.
 *
 *  `enabled: false` is a reader that does not count — no listener, so no poll
 *  and no listing feed on its behalf. A hook cannot be called conditionally,
 *  so a caller that must not subscribe in some documents (an embed pane:
 *  useTaskStatusNotify) says so here instead. */
export function useTasksPulseRows(enabled = true): TaskPulseTask[] {
  const [rows, setRows] = useState<TaskPulseTask[]>(tasks);
  useEffect(() => {
    if (!enabled) return;
    rowListeners.add(setRows);
    setRows(tasks);
    if (!fedElsewhere()) void poll();
    else {
      ensureSeen();
      schedule();
    }
    return () => {
      rowListeners.delete(setRows);
      schedule();
    };
  }, [enabled]);
  return rows;
}

// ── THE LISTING FEED ────────────────────────────────────────────────────────
//
// ONE `GET /api/tasks` AND ONE `/api/tasks/changes` LOOP PER DOCUMENT,
// however many surfaces want the rows. The loop's long-poll itself rides one
// app-wide socket (sharedLongPoll.ts): every window and same-origin iframe
// shares it, so N documents no longer hold N of the browser's six sockets.
//
// Every reader of the full listing used to run the pair itself: the Tasks page
// (its own 20s poll plus its own change loop), and `apps/claude/protocol/
// sessions.ts` ONCE PER SUBSCRIPTION — which is once per ClaudeChat mount, and
// a ClaudeChat mounts per card on the Tasks wall and per tile in Peek. Twelve
// cards therefore held twelve sockets open on a 25-second wait, against a
// browser cap of six per origin: every other request on the page — the boot
// reads, the icons, the prefs — queued behind them for minutes, and a reload
// only re-dealt the same hand. They also each re-GET the WHOLE listing on every
// bump, so one `claude` typed in a terminal cost twelve full listing reads.
//
// The store already owned "one poll, many readers" for the pulse, and the
// listing is the same question at a larger width — `readListing`/
// `rememberListing` above were already here. So the loop moves in, refcounted:
// it starts with the first subscriber and stops with the last, and a subscriber
// that arrives after the rows have landed is REPLAYED the current listing
// synchronously rather than waiting out a change that may never come.
//
// WHAT A SUBSCRIBER GETS is the whole machine's listing plus the delta that
// produced it, because the two readers narrow it differently: the Tasks page
// filters by its toolbar, the chat's list by pane (`ui/list-rows.taskInPane`),
// and the question "is this change worth repainting MY list" can only be
// answered where the scope is known. `delta === null` means a whole listing —
// the first read, a refresh, a `full` answer, or a failure — and those always
// concern everyone.

/** The long-poll's own wait, in seconds (T:18367). */
export const CHANGES_WAIT_S = 25;
/** How long a failed change-poll waits before trying again (T:18379). */
export const CHANGES_BACKOFF_MS = 3000;
/**
 * The floor under the long-poll: a full re-read every 20s, which is the Tasks
 * page's own `POLL_MS` moved in here. The watcher answers the moment anything
 * moves, so this is not the way news arrives — it is the answer to a watcher
 * that missed something (a `pending` message going `sent` on the server's own
 * 30s tick writes no transcript) and to the handshake window below.
 */
export const LISTING_FLOOR_MS = 20_000;

/** How long the watcher sits out after a `full` answer, so the catch-up listing
 *  has the field to itself. The Tasks page's own loop waited exactly this. */
export const CATCH_UP_SETTLE_MS = 1000;

/** What `/api/tasks/changes` answers (fused_render/tasks_watch.py). */
interface ChangesResponse {
  generation: number;
  rows?: Task[];
  gone?: string[];
  full?: boolean;
  drafts?: DraftsDelta;
  /** The server's seen map (`_changes`): rides every non-`full` answer so a
   *  dot dismissed in another window clears here without a pulse poll. */
  seen?: TasksSeen;
}

/**
 * THE DRAFT HALF OF ONE CHANGE (design "one record", §3; contract §3).
 *
 * The listing has always said which ROWS moved; it now says which DRAFT RECORDS
 * moved too, with the version each is at. That is what lets an open composer or
 * task card take another tab's save within a second instead of finding out on
 * its next reload — and it is what let a whole coordination layer go: a `spent`
 * set, an in-flight map, and a listener a sender had to await.
 *
 * `key` is the DRAFT key, which is the listing's key for chat drafts (a session
 * id, or `new:<file>`) and `draft:<id>` for a task draft.
 *
 * `gone` IS NOISY BY CONSTRUCTION and the contract says so in as many words: the
 * announced key set covers ordinary task activity, so most of what turns up here
 * is a key that never had a draft. A subscriber must ignore `gone` for a key it
 * holds no version for, and must never discard unsaved words on one.
 */
export interface DraftsDelta {
  changed: { key: string; version: number }[];
  gone: string[];
}

/**
 * WHAT A DRAFT SUBSCRIBER IS HANDED, and the third argument is the one worth
 * naming: WHOSE `gone` this is.
 *
 * `false` — the change FEED said so, and its `gone` is the noisy set described
 * above: ignore it for a key you hold no version for.
 *
 * `true` — THIS DOCUMENT said so (`announceDraftsGone`), after watching its own
 * DELETE land. There is no noise in that: the record named is gone, and the
 * subscriber holding it must let it go even though the delete has already
 * forgotten the version that would otherwise vouch for the key.
 */
export type DraftChangeListener = (
  changed: { key: string; version: number }[],
  gone: string[],
  certain: boolean,
) => void;

/** Only what the feed needs off `fetch`, so a bun test can hand over a
 *  three-line stub instead of the whole DOM signature. */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The browser pieces the feed reaches for — injectable for bun tests, which
 *  run every suite in ONE process and so cannot module-mock the platform api. */
export interface ListingEnv {
  fetch: FetchLike;
  /** Hidden tabs sit the long-poll out (T:18369-18372). */
  hidden(): boolean;
  /** Resolves on the next `visibilitychange`. The disposer must REMOVE the
   *  listener: a `{once:true}` listener that never fires holds the loop alive. */
  whenVisible(): { promise: Promise<void>; cancel(): void };
  sleep(ms: number): Promise<void>;
  /** The listing itself (`GET /api/tasks`). */
  tasks?: () => Promise<{ tasks?: Task[]; generation?: number }>;
  /**
   * THE PUSH SIDE, alongside the long-poll's pull side: subscribe `fn` to every
   * signal that says a chat just moved, and return the disposer. Attached ONCE
   * for the document now rather than once per subscriber — twelve cards used to
   * mean twelve listing reads per poke.
   */
  pokes?(fn: () => void): () => void;
  /**
   * The FLOOR REFRESH's clock, and deliberately not `after`/`sleep`: those are
   * a caller's own schedules (the recent list's two write-covering looks, the
   * backoff), and a test that asserts on the timers a subscription booked must
   * not find this one among them.
   */
  every?(ms: number, fn: () => void): () => void;
  /**
   * The long-poll's TRANSPORT: asks `/api/tasks/changes` over the document's
   * WebSocket (`platform/lib/tasksChangesSocket`) and falls back to `http` —
   * the GET through `fetch` above — where no socket can be had. The browser
   * env supplies it; a test env that leaves it out drives the GET it mocks,
   * exactly as before. Why a socket at all: WebKit's six-connection pool,
   * shared by every native window and filled by these long-polls alone
   * (measured 2026-10-08) — see that module's header.
   */
  changes?(
    params: TasksChangesParams,
    http: () => Promise<ChangesResponse>,
    signal: AbortSignal,
  ): Promise<ChangesResponse>;
}

/** The change answer a listing event folded in — RAW, exactly as the server
 *  sent it, because "does this concern me" is asked of `project` and `gone`
 *  and a row with no `key` still carries a project worth asking about. */
export interface ListingDelta {
  rows: Task[];
  gone: string[];
}

export interface ListingEvent {
  /** The whole machine's listing as it now stands. `[]` on a failed read. */
  rows: Task[];
  /** The last FULL read failed. The chat's list reads this as "no chats"
   *  (T:18469); the Tasks page draws its quiet "could not be loaded" line. */
  failed: boolean;
  /** `null` ⇒ a whole listing, which concerns every reader. */
  delta: ListingDelta | null;
}

const listingSubs = new Set<(ev: ListingEvent) => void>();
const goneSubs = new Set<(keys: string[]) => void>();
const draftSubs = new Set<DraftChangeListener>();
/** The newest server generation folded into `listing` — the guard that stops a
 *  full read which left BEFORE a delta from rolling the rows back when it
 *  lands after it (bugbot #892, the rule Scheduled.tsx used to keep itself). */
let listingGen = -1;
let listingFailed = false;
/** The running feed's teardown, and its loader, or null when nobody is
 *  subscribed. */
let feedStop: (() => void) | null = null;
let feedLoad: (() => void) | null = null;
/** One refresh per tick, not one per poke: `focus`, `storage` and
 *  `tasks-changed` all fire for the same turn ending, and the three used to be
 *  three listing reads. A microtask rather than a 250ms timer because the seat
 *  below already makes overlapping reads harmless — this only has to collapse
 *  the burst, not rate-limit the endpoint. */
let refreshQueued = false;
/** How many listing reads this document has started, and whether the newest
 *  one is still out — what `readListingOnce` asks before it trusts the held
 *  rows over the read on its way. */
let readsStarted = 0;
let readInFlight = false;
/** The long-poll sat a hidden spell out, so the held rows may be missing what
 *  moved meanwhile — until its first answer after waking, or a full read that
 *  started after waking (`behindUntil`: reads started by then), lands. */
let listingBehind = false;
let behindUntil = Infinity;
/** The long-poll is answering: false from the feed's start to its first
 *  answer, and through every error backoff. Held rows are not current while
 *  nothing is telling us what moved. */
let pollHealthy = false;
/** `readListingOnce` callers waiting on a read. `after` is how many reads had
 *  started when the caller asked: only a read started later answers it. */
interface ReadWaiter {
  after: number;
  resolve(rows: Task[]): void;
  reject(err: unknown): void;
}
const readWaiters = new Set<ReadWaiter>();

/** An answer's rows as every reader takes them: rows with no key dropped. */
function keyedRows(res: { tasks?: Task[] } | null | undefined): Task[] {
  return (Array.isArray(res?.tasks) ? res.tasks : []).filter((t): t is Task => !!t && !!t.key);
}

/** A read has settled (applied, dropped as older, or failed): answer every
 *  waiter it can, and if any are left that it could not — they asked for a
 *  read that started after it — start exactly ONE more for all of them, unless
 *  one is already out or queued. A waiter never supersedes a read in flight:
 *  on a listing that takes seconds, retries spaced under that would otherwise
 *  throw every read away before it landed, for this caller and for the Tasks
 *  page and the rail beside it. */
function settleReads(started: number, outcome: { rows: Task[] } | { error: unknown }) {
  for (const w of [...readWaiters]) {
    if (w.after >= started) continue;
    readWaiters.delete(w);
    if ("rows" in outcome) w.resolve(outcome.rows);
    else w.reject(outcome.error);
  }
  if (readWaiters.size > 0 && !readInFlight && !refreshQueued) refreshListing();
}

function emitDrafts(delta: DraftsDelta | undefined) {
  if (!delta) return;
  const changed = Array.isArray(delta.changed) ? delta.changed : [];
  const gone = Array.isArray(delta.gone) ? delta.gone : [];
  if (!changed.length && !gone.length) return;
  // NOT certain: this is the feed's announced key set, which is noisy by
  // construction (contract §3) — see `DraftChangeListener`.
  for (const sub of draftSubs) sub(changed, gone, false);
}

function emitListing(ev: ListingEvent) {
  for (const sub of listingSubs) sub(ev);
  const gone = ev.delta?.gone;
  if (gone && gone.length) for (const sub of goneSubs) sub(gone);
}

function browserListingEnv(): ListingEnv {
  return {
    // The long-poll is shared across every document of this origin, see sharedLongPoll.ts.
    fetch: (url, init) => sharedLongPollFetch(url, init),
    hidden: () => document.hidden,
    whenVisible: () => {
      let fire: () => void = () => {};
      const promise = new Promise<void>((r) => {
        fire = r;
      });
      document.addEventListener("visibilitychange", fire, { once: true });
      return {
        promise,
        cancel: () => {
          document.removeEventListener("visibilitychange", fire);
          fire(); // let the awaiting loop wake and see `stopped`
        },
      };
    },
    sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    changes: (params, http, signal) => requestTasksChanges(params, http, signal),
    every: (ms, fn) => {
      const id = setInterval(fn, ms);
      return () => clearInterval(id);
    },
    pokes: (fn) => {
      const onStorage = (ev: StorageEvent) => {
        // A `null` key is a `clear()`, which may well have taken the stamp with
        // it — treat it as news rather than working out whether it was ours.
        if (!ev.key || ev.key === CHAT_ACTIVITY_KEY) fn();
      };
      window.addEventListener(TASKS_CHANGED_EVENT, fn);
      window.addEventListener("storage", onStorage);
      window.addEventListener("focus", fn);
      return () => {
        window.removeEventListener(TASKS_CHANGED_EVENT, fn);
        window.removeEventListener("storage", onStorage);
        window.removeEventListener("focus", fn);
      };
    },
  };
}

function startFeed(env: ListingEnv) {
  let stopped = false;
  let abort: AbortController | null = null;
  let waking: { cancel(): void } | null = null;
  let seat = 0;
  /** A `full` answer has asked for a whole new listing and it has not landed
   *  yet, so the rows in hand describe a server this session has stopped
   *  believing. See the `r.full` branch below. */
  let catchingUp = false;
  const read = env.tasks || getTasks;

  const load = async () => {
    const mine = ++seat;
    const started = ++readsStarted;
    readInFlight = true;
    try {
      const res = await read();
      if (stopped || seat !== mine) return;
      readInFlight = false;
      // The catch-up has landed (or this read superseded it): deltas count again.
      catchingUp = false;
      const fresh = keyedRows(res);
      // A full listing that left before a delta landed is OLDER than what is on
      // screen; applying it would roll the rows back and the generation with
      // them. The next read catches up. A caller waiting on this read gets the
      // held rows, which are newer than it.
      if (typeof res?.generation === "number") {
        if (res.generation < listingGen) {
          settleReads(started, { rows: readListing() ?? fresh });
          return;
        }
        listingGen = res.generation;
      }
      listingFailed = false;
      // A whole listing read after the tab came back covers the hidden spell.
      if (started > behindUntil) {
        listingBehind = false;
        behindUntil = Infinity;
      }
      // Same object for a row the read did not change, so the memoised rows
      // below it stand still (`reuseUnchangedRows`).
      const rows = reuseUnchangedRows(readListing(), fresh);
      rememberListing(rows);
      publishTasks(rows);
      emitListing({ rows, failed: false, delta: null });
      settleReads(started, { rows });
    } catch (err) {
      if (stopped || seat !== mine) return;
      readInFlight = false;
      // A FAILED catch-up still ends it: holding deltas for ever behind a read
      // that will never land is worse than folding them into whatever comes next,
      // and the failure below forgets the rows anyway.
      catchingUp = false;
      // A listing that cannot be read is "no rows" to the chat's list and a
      // quiet line on the Tasks page — never an error page, and never rows kept
      // over a server that has since gone away (#1079).
      listingFailed = true;
      listingGen = -1;
      forgetListing();
      emitListing({ rows: [], failed: true, delta: null });
      settleReads(started, { error: err });
    }
  };

  const watch = async () => {
    let gen = -1;
    while (!stopped) {
      if (env.hidden()) {
        listingBehind = true;
        behindUntil = Infinity;
        const wait = env.whenVisible();
        waking = wait;
        await wait.promise;
        waking = null;
        behindUntil = readsStarted;
        continue;
      }
      const ctl = new AbortController();
      abort = ctl;
      let r: ChangesResponse;
      // The seen map this answer may carry is adopted against the epoch it
      // LEFT at, exactly as a pulse answer is (`adoptServerSeen`).
      const departedSeen = seenEpoch;
      try {
        const since = gen;
        const viaGet = async () => {
          const res = await env.fetch(`/api/tasks/changes?since=${since}&wait=${CHANGES_WAIT_S}`, {
            signal: ctl.signal,
          });
          if (!res.ok) throw new Error(String(res.status));
          return (await res.json()) as ChangesResponse;
        };
        // Over the document's socket where it has one (`env.changes`), so this
        // wait stops holding one of WebKit's six per-host connections; the GET
        // otherwise. Either rejects into the same backoff below.
        r = env.changes
          ? await env.changes({ since, wait: CHANGES_WAIT_S }, viaGet, ctl.signal)
          : await viaGet();
      } catch {
        if (ctl.signal.aborted) return;
        pollHealthy = false;
        await env.sleep(CHANGES_BACKOFF_MS);
        continue;
      } finally {
        if (abort === ctl) abort = null;
      }
      if (stopped) return;
      // THE SEEN MAP FIRST, handshake included, and before any `continue`
      // below: an answer with no rows is exactly how another window's dismissal
      // arrives (`/api/tasks/seen` rings a keyless bump). While this feed runs
      // the pulse is never polled (`fedElsewhere`), so without this the map was
      // read once per document and a dot dismissed elsewhere stayed lit here.
      adoptServerSeen(r.seen, departedSeen);
      // An answer after a hidden spell names everything that moved during it,
      // and is folded below before anything else can ask for the rows.
      listingBehind = false;
      behindUntil = Infinity;
      pollHealthy = true;
      // The first call is a handshake that only learns the current generation
      // (T:18387-18389); the floor refresh covers what moved inside it.
      const handshake = gen < 0;
      gen = r.generation;
      if (handshake) continue;
      if (r.full) {
        // "Reload everything" includes a server that restarted and counts from
        // zero again: forget our generation FIRST, or the stale-listing guard in
        // `load` would refuse the very read that catches us up, forever.
        //
        // AND NOTHING IS FOLDED IN UNTIL THAT READ LANDS (bugbot, 2026-09-15).
        // The rows still held are the PRE-restart listing, and a delta arriving
        // in the window behind the catch-up GET used to be merged into them AND
        // to write `listingGen` — which then made the catch-up listing itself
        // look older than what was on screen, so it was dropped and the page
        // kept a mixture of pre-restart rows and post-restart deltas until
        // somebody reloaded. The old Tasks-page loop did not have this hole: it
        // refused to merge at all while its generation was `-1`. `catchingUp` is
        // that rule, restored.
        //
        // The pause is the old loop's too. It is not what makes this correct —
        // `catchingUp` is — but it keeps the watcher from spinning a round trip
        // against a server that is still handing out changes while it restarts.
        listingGen = -1;
        catchingUp = true;
        void load();
        await env.sleep(CATCH_UP_SETTLE_MS);
        continue;
      }
      const rows = r.rows || [];
      const gone = r.gone || [];
      // THE DRAFT DELTA IS ANNOUNCED FIRST AND UNCONDITIONALLY. It rides the
      // same answer as the rows but it is not about them: an answer whose rows
      // and `gone` are both empty can still carry a version bump for a record
      // two tabs are open on, and the fold below would `continue` past it.
      emitDrafts(r.drafts);
      if (!rows.length && !gone.length) continue;
      // A DELTA IS ABOUT ROWS WE NO LONGER TRUST. Dropped rather than queued: the
      // listing on its way is read AFTER this change was recorded, so it already
      // contains it, and the floor refresh plus every poke cover the sliver a
      // change can land in between the server's snapshot and its arrival here.
      if (catchingUp) continue;
      if (typeof r.generation === "number") listingGen = r.generation;
      const held = readListing();
      if (held === null) {
        // Nothing to fold into — the first read has not landed, or the last one
        // failed. Ask for the whole thing instead.
        void load();
        continue;
      }
      // THE FOLD IS GUARDED LIKE THE FETCH. Since `syncFeedLane` this loop is
      // the sidebar's only heartbeat too (`fedElsewhere` stands the pulse timer
      // down while the lane is open), so a subscriber that throws, or a row
      // shape the merge cannot take, must not end the loop: it would leave the
      // lane "open" with nobody polling behind it, and the timer would never
      // come back either (regression review, 2026-09-16). One bad answer costs
      // one backoff; the next long-poll and the floor refresh carry on.
      try {
        // THE QUEUE'S REKEY IS A FOLD, NOT A DELETE AND AN INSERT (tasks-lib
        // `mergeTaskChanges`, and the identity rule above it). A dispatched
        // message's `pending:<entry>` row leaves in the same payload its session
        // row arrives in, and with the flag up the merge treats the two as one
        // task so the list never shows both and never shows neither.
        const queueOn = queueEnabled();
        const merged = mergeTaskChanges(
          held, rows.filter((t) => !!t && !!t.key), gone, queueOn,
        );
        rememberListing(merged);
        publishTasks(merged);
        emitListing({ rows: merged, failed: false, delta: { rows, gone } });
        // …AND A ROW WE HELD OVER ITS OWN `gone` IS A CLAIM, not news. The merge
        // keeps a dispatched pending row painted rather than leaving a hole, and
        // the only thing that can settle it is the whole listing — asked for
        // here, so the answer is one round trip away instead of up to 20 s (and
        // so a `gone` that was really a CANCEL is corrected just as fast).
        if (queueOn && gone.some((key) => merged.some((row) => row.key === key))) {
          void load();
        }
      } catch {
        await env.sleep(CHANGES_BACKOFF_MS);
      }
    }
  };

  feedLoad = () => {
    void load();
  };
  void load();
  void watch();

  const unpoke = env.pokes?.(() => {
    if (!stopped) refreshListing();
  });
  const stopFloor = (env.every ?? ((ms, fn) => {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  }))(LISTING_FLOOR_MS, () => {
    // A hidden tab has nothing on screen to keep fresh, and `useRefreshOnReturn`
    // (plus the `focus` poke) reads on the way back.
    if (!stopped && !env.hidden()) void load();
  });

  return () => {
    stopped = true;
    feedLoad = null;
    readInFlight = false;
    listingBehind = false;
    behindUntil = Infinity;
    pollHealthy = false;
    if (abort) {
      abort.abort();
      abort = null;
    }
    // A hidden tab's `watch` is parked on a promise nothing else will resolve.
    waking?.cancel();
    waking = null;
    unpoke?.();
    stopFloor();
  };
}

/**
 * Follow the full `/api/tasks` listing. One poll for the document however many
 * callers there are; it starts with the first and stops with the last.
 *
 * A caller that subscribes while rows are already held is REPLAYED them
 * synchronously — a card mounted five minutes into the page's life must not
 * wear a skeleton until something happens to change.
 *
 * `env` is honoured only from the call that STARTS the feed (bun tests hand one
 * over; the app never does), so a second subscriber cannot swap the transport
 * out from under the first.
 */
export function subscribeListing(
  cb: (ev: ListingEvent) => void,
  env: ListingEnv = browserListingEnv(),
): () => void {
  listingSubs.add(cb);
  // THE REPLAY, AND BEFORE THE FEED STARTS RATHER THAN ONLY FOR LATE ARRIVALS:
  // the listing outlives the feed (`rememberListing`, module scope), so a page
  // that unmounted and came back has a real answer in hand and must not wear a
  // skeleton over it for the length of one more round trip. The read below
  // repaints in place when it lands.
  const held = readListing();
  if (held !== null) cb({ rows: held, failed: false, delta: null });
  else if (listingFailed) cb({ rows: [], failed: true, delta: null });
  if (listingSubs.size === 1) {
    feedStop = startFeed(env);
    // The pulse poll stands down while the feed is live, exactly as it does for
    // a feeder: the listing carries every field the pulse does.
    schedule();
  }
  return () => {
    listingSubs.delete(cb);
    if (listingSubs.size === 0) {
      feedStop?.();
      feedStop = null;
      // AND THE GENERATION GOES WITH IT (bugbot, 2026-09-15). `listingGen` is
      // the guard against a full read that left BEFORE a delta landing after
      // it — a race that only exists inside one running feed. Kept across a
      // teardown it becomes a claim about a server counter this session has
      // stopped following: a server that restarted counts from zero again, so
      // the next feed's very first listing would be "older" than the number we
      // were holding, be dropped, and leave the page on the remembered rows
      // with deltas folding into them for ever. The rows survive
      // (`rememberListing`) because they are still the best answer we have; the
      // number does not, because nothing is left to race it.
      listingGen = -1;
      // AND SO DOES THE FAILURE (bugbot, 2026-09-15). A failed read forgets the
      // rows, so `readListing()` is null and the replay at the top of
      // `subscribeListing` falls through to `{rows: [], failed: true}` — which
      // the Tasks page draws as "could not be loaded" over an empty list,
      // throwing away the provisional rows it had just seeded from the pulse
      // store. That verdict was about a server we have since stopped asking; the
      // new feed's own first read answers for the server as it is NOW, one round
      // trip from here.
      listingFailed = false;
      schedule();
    }
  };
}

/**
 * WHICH DRAFT RECORDS MOVED, and to what version (design §3).
 *
 * Subscribed by the two editors a draft can be open in — the chat composer and
 * the New task card — each for its OWN key. `gone` clears or closes; a
 * `changed` whose version is newer than the one the subscriber holds is re-read
 * and adopted, unless the reader is mid-sentence, in which case the next save's
 * own 409 settles it (`platform/lib/drafts`, `AutosaveOptions.conflict`).
 *
 * Does not start the feed on its own — a side channel on a listing somebody else
 * is already following, exactly like `onGone`.
 *
 * WHAT THIS REPLACED: `App.tsx` used to hear `onGone`, re-read the WHOLE drafts
 * store and mark keys spent — one `GET /api/drafts` per announcement, which a
 * server re-announcing one key turned into hundreds of requests a second on a
 * real machine (the incident `coalesceLatest` was written for). The server now
 * says which keys and at which versions, so there is nothing to look up and
 * nothing to coalesce.
 */
/**
 * THIS RECORD IS GONE — say so NOW, before the server has been asked.
 *
 * `dropListingKeys`' twin, for the draft channel, and it exists for the same
 * reason: the trash on a draft row has to take effect under the pointer. The
 * ROW leaves through that function; this is what reaches the EDITOR that record
 * may also be open in — the composer behind the List, the New task card on top
 * of it — which would otherwise go on showing words the reader has just thrown
 * away until the next long-poll caught up.
 *
 * Optimistic, like its twin: the server's own announcement follows and says the
 * same thing, and a DELETE that failed leaves the record on the server for the
 * next read to find.
 */
export function announceDraftsGone(keys: readonly string[]): void {
  const gone = keys.filter((key) => !!key);
  if (!gone.length) return;
  // CERTAIN, and that is the whole difference between this and the feed's own
  // `gone`. This document just deleted these records and watched the DELETE
  // land, so a subscriber must act on its key WHETHER OR NOT it is holding a
  // version for it — which is exactly the case the trash in Recent chats hits:
  // `deleteChatDraft` forgets the version as the record goes (contract §2), so
  // by the time this runs the composer's `draftVersion(key)` is already
  // `undefined` and the noisy-`gone` guard would swallow the one announcement
  // that was never noise (Akshil, 2026-09-16: trashing the row left the box
  // full, and the next keystroke wrote the record straight back at v1).
  for (const sub of draftSubs) sub([], [...gone], true);
}

/** Draft versions this document has heard the feed announce, by key; and, for
 *  a key announced gone whose held row still showed a draft, the stamp of the
 *  draft it last re-read for. Together they tell a draft that moved from the
 *  feed's noise (`draftDeltaMoved`). */
const draftsHeard = new Map<string, number>();
const draftsGoneAsked = new Map<string, number>();

/**
 * DID A DRAFT MOVE — could a re-read of the listing change a row's `draft`?
 *
 * The feed announces a draft delta with EVERY change answer, and its `gone` is
 * every key that moved and has no draft (`DraftsDelta`): a chat that is merely
 * running is named there about once a second. A reader that re-read the whole
 * listing on each announcement — the rail did, to keep the rows' `draft` join
 * current — downloaded the machine's listing again on every beat of every
 * running chat, in every window (D1612).
 *
 * `changed`: a record at a version this document has not heard for that key.
 * `gone`: a key it HAD heard a version for; or one whose held row still shows
 * a draft, asked for once per draft stamp — a row can wear a bound card's
 * draft, a different record that this key's `gone` says nothing about, and
 * that must not ring on every beat either. `certain` (this document's own
 * delete, `announceDraftsGone`): always.
 */
export function draftDeltaMoved(
  changed: readonly { key: string; version: number }[],
  gone: readonly string[],
  certain: boolean,
): boolean {
  let moved = false;
  for (const c of changed) {
    draftsGoneAsked.delete(c.key);
    if (draftsHeard.get(c.key) === c.version) continue;
    draftsHeard.set(c.key, c.version);
    moved = true;
  }
  if (!gone.length) return moved;
  if (certain) {
    for (const key of gone) draftsHeard.delete(key);
    return true;
  }
  const held = readListing();
  for (const key of gone) {
    if (draftsHeard.delete(key)) {
      moved = true;
      continue;
    }
    const draft = held?.find((t) => t.key === key)?.draft;
    if (!draft) {
      draftsGoneAsked.delete(key);
      continue;
    }
    if (draftsGoneAsked.get(key) === draft.updated_at) continue;
    draftsGoneAsked.set(key, draft.updated_at);
    moved = true;
  }
  return moved;
}

export function onDraftChange(cb: DraftChangeListener): () => void {
  draftSubs.add(cb);
  return () => {
    draftSubs.delete(cb);
  };
}

/** The keys the server said LEFT, for a reader that has something to clean up
 *  behind a task that is gone (PR C: a composer still holding a deleted
 *  draft's words). Does not start the feed on its own — it is a side channel on
 *  a listing someone else is already following. */
export function onGone(cb: (keys: string[]) => void): () => void {
  goneSubs.add(cb);
  return () => {
    goneSubs.delete(cb);
  };
}

/**
 * THESE ROWS ARE GONE — say so NOW, before the server has been asked.
 *
 * The optimistic half of a discard (PR C: the trash on a draft row). The row
 * the reader just pressed has to leave under the pointer, not after a DELETE
 * and a re-read; and it has to leave EVERYWHERE, because the same draft is a
 * row in the List, a card on the Board and a line in the chat's Recent list,
 * and three surfaces dropping it at three different moments is the flicker the
 * one feed exists to prevent.
 *
 * The held listing is the one place all three read from, so the drop happens
 * there and every subscriber hears one event. It is announced as a `gone`
 * DELTA, exactly as the long-poll would have announced it — so `onGone` fires
 * and the cleanup behind a vanished draft (a composer still holding its words)
 * runs the same way whoever pressed the button.
 *
 * NOT A SUBSTITUTE FOR THE REQUEST. The caller still deletes and still pokes;
 * this only decides what the page shows in between. If the delete fails, the
 * next read puts the row back, which is the right answer — the draft is still
 * there.
 *
 * `listingGen` is deliberately NOT bumped: this is not news from the server and
 * must not make the server's next answer look stale.
 */
export function dropListingKeys(keys: readonly string[]): void {
  const gone = keys.filter((key) => !!key);
  if (!gone.length) return;
  const held = readListing();
  if (held === null) {
    // Nothing on screen to take it off. The cleanup behind the key still has to
    // run, so the event goes out with no rows of its own.
    for (const sub of goneSubs) sub([...gone]);
    return;
  }
  // FLAG-OFF MERGE ON PURPOSE, whatever the switch says: this is the page taking
  // a row off BEFORE the server has been asked (a draft discarded, a task
  // erased), and the queue's "hold a dispatched pending row" rule would paint
  // the very row the reader just deleted as a run that had started.
  const merged = mergeTaskChanges(held, [], [...gone]);
  if (merged.length === held.length) {
    for (const sub of goneSubs) sub([...gone]);
    return;
  }
  rememberListing(merged);
  publishTasks(merged);
  emitListing({ rows: merged, failed: false, delta: { rows: [], gone: [...gone] } });
}

/**
 * …AND BACK, when the write the drop was optimistic about FAILED.
 *
 * `dropListingKeys` takes a row off the page before the server has been asked.
 * If the DELETE then does not land, the draft is still there — and leaving the
 * page saying otherwise until the next floor refresh is the page lying about
 * what the reader still has (Bugbot #1166). The rows go back into the held
 * listing through the same merge a change-poll uses, so they land in the right
 * order rather than at the end.
 *
 * `listingGen` is untouched for `dropListingKeys`' reason: neither of these is
 * news from the server, and neither may make the server's next answer look
 * stale.
 */
export function restoreListingRows(rows: readonly Task[]): void {
  const back = rows.filter((row) => !!row && !!row.key);
  if (!back.length) return;
  const held = readListing();
  // Nothing is being held, so there is nothing to put a row back INTO — the
  // next read answers with it anyway, which is the state a failed drop wanted.
  if (held === null) return;
  const merged = mergeTaskChanges(held, [...back], []);
  rememberListing(merged);
  publishTasks(merged);
  emitListing({ rows: merged, failed: false, delta: { rows: [...back], gone: [] } });
}

/** "Something just changed — re-read the listing NOW." Collapsed to one read
 *  per tick and one per DOCUMENT; a no-op when nobody is following. */
export function refreshListing() {
  if (listingSubs.size === 0 || refreshQueued) return;
  refreshQueued = true;
  queueMicrotask(() => {
    refreshQueued = false;
    feedLoad?.();
  });
}

/** Whether the feed's last whole read failed — what a reader mounting now would
 *  be told by the replay, readable before its first paint. */
export function listingReadFailed(): boolean {
  return listingFailed;
}

/** Whether the listing feed is the one polling `/api/tasks` right now. */
export function listingFeedLive(): boolean {
  return listingSubs.size > 0;
}

/**
 * THE LISTING, ONCE — for a reader that wants the rows at one moment rather
 * than following them (the Home widget, the chat's menu, its usage-limit word,
 * its queue caption, the New task card's title lookup).
 *
 * Each of those used to `GET /api/tasks` on its own: the whole machine's
 * listing, megabytes of JSON, downloaded again beside the copy this module
 * already holds and keeps fresh. Where that copy exists they read it (D1611).
 *
 * NO FEED IN THIS DOCUMENT (an embed pane, which runs none on purpose): one
 * plain read, exactly as before. The feed is never started for one answer —
 * it would leave its long-poll and socket open for the life of the document.
 *
 * WITH THE FEED LIVE, the held rows when they are current: no read out or
 * queued, the long-poll answering, no hidden spell it has not caught up on.
 * Otherwise the read already on its way, or one started for the purpose.
 *
 * `fresh`: only a read that STARTS after this call answers, for a caller
 * reacting to a change the held rows may not have yet (a turn just ended, an
 * archive just landed, `tasks-changed` just rang). A read in flight is never
 * thrown away for it: the caller waits it out, then one follow-up read answers
 * every caller still waiting.
 *
 * `needs`: what the caller is looking for is in these rows (this session's
 * row, its number). Held rows without it are not an answer, and the call is
 * `fresh` — a chat that has just started is not in them yet.
 *
 * Rejects with the read's error when that read fails.
 */
export function readListingOnce(
  opts: { fresh?: boolean; needs?: (rows: Task[]) => boolean } = {},
  read: () => Promise<{ tasks?: Task[] }> = getTasks,
): Promise<Task[]> {
  if (listingSubs.size === 0) return read().then(keyedRows);
  const held = readListing();
  const fresh = !!opts.fresh || (held !== null && !!opts.needs && !opts.needs(held));
  const pending = readInFlight || refreshQueued;
  if (!fresh && held !== null && !pending && pollHealthy && !listingBehind) {
    return Promise.resolve(held);
  }
  return new Promise<Task[]>((resolve, reject) => {
    // Held for the length of the wait so the feed cannot stop under it. The
    // feed is live, so this starts nothing. A closure of its own: `listingSubs`
    // is a Set.
    const off = subscribeListing(() => {});
    readWaiters.add({
      // Unforced, the read already on its way answers; forced, only a later one.
      after: fresh ? readsStarted : 0,
      resolve: (rows) => {
        off();
        resolve(rows);
      },
      reject: (err) => {
        off();
        reject(err);
      },
    });
    if (!pending) refreshListing();
  });
}

/** Test seam: the seen map this document currently holds. */
export function readTasksSeenForTests(): TasksSeen {
  return seen;
}

/** Test seam: the feed is module state that outlives a `bun test` case, and a
 *  suite that hands over its own `env` needs the next one to start clean. */
export function resetListingFeedForTests() {
  feedStop?.();
  feedStop = null;
  feedLoad = null;
  listingSubs.clear();
  goneSubs.clear();
  listingGen = -1;
  listingFailed = false;
  refreshQueued = false;
  listing = null;
  draftsHeard.clear();
  draftsGoneAsked.clear();
  readWaiters.clear();
  readsStarted = 0;
  readInFlight = false;
  listingBehind = false;
  behindUntil = Infinity;
  pollHealthy = false;
}
