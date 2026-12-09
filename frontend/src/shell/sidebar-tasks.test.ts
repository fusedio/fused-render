// What the sidebar's Tasks entry says about the page behind it, and how it stops
// saying it.
//
// The DERIVATION (tasks-lib.tasksPulse and the dismissal it is gated on — pure,
// so it is exercised directly) and which dot the rail draws.
import { describe, expect, it } from "bun:test";
import type { Task, TaskPulseTask } from "@platform/lib/api";
import {
  EMPTY_TASKS_PULSE,
  isDoneUnread,
  isUnseenCompletion,
  parseTasksSeen,
  attentionLabel,
  inFlight,
  pulseTitle,
  statusColumn,
  runningLabel,
  sameSeen,
  samePulse,
  seenAfterVisit,
  tasksPulse,
} from "./tasks-lib";
import type { TasksSeen } from "./tasks-lib";
import { tasksRailDot } from "./sidebar-rail-lib";

/** A pulse with nothing to say, for the Tasks icon's dot (sidebar-rail-lib
 *  `tasksRailDot`, what GlobalSidebar draws). */
const QUIET = { attention: 0, blocked: 0, running: 0, unseen: 0 };

function task(over: Partial<Task> = {}): Task {
  return {
    key: "sess-1",
    task_id: "TASK-001",
    project: "/Users/x/proj",
    target: "/Users/x/proj",
    session_id: "sess-1",
    title: "pull the news",
    title_source: "user",
    description: "",
    status: "done",
    failed: false,
    live: false,
    unread: 0,
    last_active: 1_000,
    message_count: 1,
    messages: [],
    ...over,
  } as Task;
}

describe("the sidebar's tasks pulse", () => {
  it("counts what is running and what finished unread, and nothing else", () => {
    const tasks = [
      task({ key: "a", status: "in_progress" }),
      task({ key: "b", status: "done", unread: 2 }),
      // Read: the completion has been dealt with, so there is nothing waiting.
      task({ key: "c", status: "done", unread: 0 }),
      // Not a completion at all.
      task({ key: "d", status: "upcoming" }),
      task({ key: "e", status: "archived", unread: 3 }),
    ];
    expect(tasksPulse(tasks, {}))
      .toEqual({ running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 });
    expect(tasksPulse([], {})).toEqual(EMPTY_TASKS_PULSE);
  });

  it("counts a done row holding a live background job as running, not unread", () => {
    const held = { count: 1, run_id: "r-1", jobs: [{ id: "bash_1", title: "" }] };
    const running = { running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 0, unseen: 0 };
    const unread = { running: 0, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 };
    expect(tasksPulse([task({ status: "done", unread: 1, background_jobs: held })], {}))
      .toEqual(running);
    // No jobs held (null, or an empty list) is an ordinary finished row.
    expect(tasksPulse([task({ status: "done", unread: 1, background_jobs: null })], {}))
      .toEqual(unread);
    expect(tasksPulse([task({
      status: "done", unread: 1,
      background_jobs: { count: 0, run_id: "r-1", jobs: [] },
    })], {})).toEqual(unread);
  });

  it("counts a BLOCKED run as blocked, never green or running", () => {
    // Blocked is a status of its own (taskColumn): not "done" (so no green) and
    // not in flight (so not running), but it is in the sidebar's "N blocked".
    const broke = [task({ key: "f", status: "blocked", unread: 1 })];
    expect(tasksPulse(broke, {}))
      .toEqual({ running: 0, attention: 0, blocked: 1, queued: 0, doneUnread: 0, unseen: 0 });
    expect(pulseTitle(tasksPulse(broke, {}))).toBe("1 blocked");
    const both = [...broke, task({ key: "p", status: "needs_attention" })];
    expect(pulseTitle(tasksPulse(both, {}))).toBe("2 blocked · 1 running");
  });

  it("counts a WAITING task as running, and again as waiting", () => {
    // Both are true of it and neither replaces the other: its turn is in flight
    // (so the rail's yellow is honest), and it is the one kind of in-flight that
    // will never end by itself — which is the number the sidebar exists to put
    // in front of somebody. One row, two facts, never two rows.
    const parked = [
      task({ key: "p", status: "needs_attention" }),
      task({ key: "a", status: "in_progress" }),
    ];
    expect(tasksPulse(parked, {}))
      .toEqual({ running: 2, attention: 1, blocked: 0, queued: 0, doneUnread: 0, unseen: 0 });
    // And it is what the tooltip leads with: the one line in it that asks the
    // reader for something goes first. Singular at one, because one is the
    // common case and "1 tasks" reads as a broken string.
    expect(pulseTitle(tasksPulse(parked, {})))
      .toBe("1 blocked · 2 running");
    expect(attentionLabel(2)).toBe("2 blocked");
  });

  it("says it in WORDS and in RED, and still nothing that moves", () => {
    // Akshil, 2026-09-03: "show the red dot on tasks sidebar and change that
    // color to red as well". A waiting task is counted in `running` too, so
    // until this it wore the plain yellow and the waiting was said in words
    // alone — which is invisible at rail width, where there are no words. The
    // HUE says it at both widths; the pulsing dot tried first stays out, because
    // the rail is the one place on screen a reader cannot look away from and
    // nothing there may blink.
    expect(tasksRailDot({ ...QUIET, attention: 1 }, false)).toBe("is-attention");
    expect(tasksRailDot({ ...QUIET, blocked: 1 }, false)).toBe("is-attention");
    // Red OUTRANKS yellow, which outranks green: still ONE dot, and the state
    // that will not resolve on its own is the one it shows.
    expect(tasksRailDot({ ...QUIET, blocked: 1, running: 2, unseen: 1 }, false)).toBe("is-attention");
  });

  it("keeps the COUNT through a visit and drops only the dot", () => {
    // The two are different kinds of statement (Akshil, 2026-08-18). The dot is
    // an interruption and the visit answers it; the count is a standing fact
    // about unread work, and glancing at the list does not make it untrue.
    const finished = task({ key: "b", status: "done", unread: 1, last_active: 500 });
    const before = [task({ key: "a", status: "in_progress" }), finished];
    expect(tasksPulse(before, {}))
      .toEqual({ running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 });

    const seen = seenAfterVisit(before);
    const after = tasksPulse(before, seen);
    expect(after.unseen).toBe(0);
    expect(after.doneUnread).toBe(1);
    // The count falls when the work is READ — the server's own `unread`, nothing
    // this module stores.
    const read = [task({ key: "b", status: "done", unread: 0, last_active: 500 })];
    expect(tasksPulse(read, seen).doneUnread).toBe(0);
    expect(isDoneUnread(finished)).toBe(true);
    expect(isDoneUnread(read[0])).toBe(false);
  });

  it("brings the dot back for a completion the visit never showed", () => {
    const finished = task({ key: "b", status: "done", unread: 1, last_active: 500 });
    const before = [task({ key: "a", status: "in_progress" }), finished];
    // Landing on /tasks stamps every DONE task with the completion on screen.
    const seen = seenAfterVisit(before);
    expect(seen).toEqual({ b: 500 });
    expect(tasksPulse(before, seen).unseen).toBe(0);
    // Still nothing after a poll that changes nothing — the whole point of
    // persisting the stamp rather than a "dismissed" flag on the session.
    expect(tasksPulse([...before], seen).unseen).toBe(0);

    // The RUNNING task completing is a new completion: it was never stamped,
    // because its completion had not happened when the reader was there.
    const settled = [task({ key: "a", status: "done", unread: 1 }), finished];
    expect(tasksPulse(settled, seen).unseen).toBe(1);

    // And so is the SAME task running again and finishing again: `last_active`
    // moves, so the stamp no longer describes what is on screen. A bare set of
    // dismissed keys would have swallowed this one forever.
    const again = [task({ key: "b", status: "done", unread: 1, last_active: 900 })];
    expect(tasksPulse(again, seen).unseen).toBe(1);
    expect(isUnseenCompletion(again[0], seen)).toBe(true);
    expect(isUnseenCompletion(finished, seen)).toBe(false);
  });

  it("prunes the dismissal to the tasks in the answer", () => {
    // The map is written to the server on every visit, so it must not grow by
    // one key per task the machine has ever had.
    const seen = seenAfterVisit([task({ key: "b", status: "done" })]);
    expect(Object.keys(seenAfterVisit([task({ key: "z", status: "done" })]))).toEqual(["z"]);
    expect(seen).not.toHaveProperty("z");
    // A running task is deliberately NOT pre-stamped: stamping a completion that
    // has not happened is how the one mark this feature exists for is never drawn.
    expect(seenAfterVisit([task({ key: "a", status: "in_progress" })])).toEqual({});
  });

  it("merges a visit's stamps over the ones already held", () => {
    // BUGBOT, 2026-08-18: rebuilding the map out of the DONE rows alone dropped
    // the stamp of any task that was momentarily something else. A finished task
    // that has just been re-run reads `in_progress` for the length of that run,
    // so the old rule threw its stamp away mid-run and the PREVIOUS completion
    // popped back as unseen the moment the new one landed.
    const prev: TasksSeen = { a: 100, b: 200 };
    const rerunning = task({ key: "a", status: "in_progress", last_active: 400 });
    const finished = task({ key: "b", status: "done", unread: 1, last_active: 250 });
    const next = seenAfterVisit([rerunning, finished], prev);
    expect(next).toEqual({ a: 100, b: 250 });
    // The prune is the ANSWER'S OWN membership: a task that has left the list
    // takes its stamp with it, so the row cannot grow without bound.
    expect(seenAfterVisit([finished], prev)).toEqual({ b: 250 });
    // With nothing held, a merge is the plain stamping it always was.
    expect(seenAfterVisit([finished])).toEqual({ b: 250 });
  });

  it("reads a hand-edited or ancient pre-D1386 row as 'nothing dismissed'", () => {
    // The import-only parser: one extra dot is the failure mode; a throw is not.
    for (const raw of [null, "", "not json", "[]", '"x"', "7"]) {
      expect(parseTasksSeen(raw)).toEqual({});
    }
    // Unusable VALUES are dropped one by one rather than costing the whole row.
    expect(parseTasksSeen('{"a": 5, "b": "no", "c": null}')).toEqual({ a: 5 });
  });

  it("compares pulses and dismissals by value", () => {
    // The store publishes only on a CHANGED triple, and the sidebar's own
    // mark-seen effect runs on every published pulse — value equality is what
    // keeps that from looping. `unseen` is in the comparison: it is the field the
    // dismissal moves, and a publish that skipped it would leave the dot up.
    const p = { running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 };
    expect(samePulse(p, { running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 })).toBe(true);
    expect(samePulse(p, { running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 0 })).toBe(false);
    expect(samePulse(p, { running: 1, attention: 0, blocked: 0, queued: 0, doneUnread: 2, unseen: 1 })).toBe(false);
    expect(samePulse(p, { running: 0, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 })).toBe(false);
    // ...and `attention` is in the comparison too: it is the field that decides
    // which dot the rail draws, so a publish that skipped it would leave a
    // waiting task wearing the plain running mark until something else moved.
    expect(samePulse(p, { running: 1, attention: 1, blocked: 0, queued: 0, doneUnread: 1, unseen: 1 })).toBe(false);
    const a: TasksSeen = { x: 1, y: 2 };
    expect(sameSeen(a, { y: 2, x: 1 })).toBe(true);
    expect(sameSeen(a, { x: 1 })).toBe(false);
    expect(sameSeen(a, { x: 1, y: 3 })).toBe(false);
  });

  it("says the same sentence wherever it is drawn", () => {
    // The tooltip names the STATE, not the dismissal, so a dot and a chip on the
    // same entry cannot quote different numbers.
    expect(runningLabel(1)).toBe("1 running");
    expect(pulseTitle({ running: 2, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 0 }))
      .toBe("2 running \u00b7 1 finished, not read");
    expect(pulseTitle({ running: 0, attention: 0, blocked: 0, queued: 0, doneUnread: 3, unseen: 1 }))
      .toBe("3 finished, not read");
    expect(pulseTitle(EMPTY_TASKS_PULSE)).toBe("");
  });
});

describe("the Tasks icon's dot", () => {
  it("is not drawn for an unseen completion while the Tasks page is on screen", () => {
    // The stamp needs a poll to land, and a dot flashing beside the open page
    // and then clearing itself is worse than no dot.
    expect(tasksRailDot({ ...QUIET, unseen: 1 }, false)).toBe("is-unread");
    expect(tasksRailDot({ ...QUIET, unseen: 1 }, true)).toBeNull();
  });

  it("draws ONE dot on the icon, yellow winning over green", () => {
    // One dot: two in a corner is not a state this can draw, and "something is
    // running" is the fact that outranks "something is ready".
    expect(tasksRailDot({ ...QUIET, running: 1, unseen: 1 }, false)).toBe("is-running");
    // Nothing at all when there is nothing to say.
    expect(tasksRailDot(QUIET, false)).toBeNull();
  });
});

describe("the sidebar's queued count", () => {
  const pulseRow = (over: Partial<TaskPulseTask>): TaskPulseTask => ({
    key: "k", status: "queued", unread: 0, last_active: 0, project: "/p",
    task_id: "TASK-1", title: "t", target: "/p", session_id: "s", ...over,
  });

  it("is NOT running, and is counted apart", () => {
    // A queued task has no turn in flight, no process and nothing to watch —
    // the rail's yellow would be a lie about it (tasksPulse / inFlight).
    const p = tasksPulse(
      [
        pulseRow({ key: "a", status: "queued" }),
        pulseRow({ key: "b", status: "queued" }),
        pulseRow({ key: "c", status: "in_progress" }),
      ],
      {},
    );
    expect(p).toMatchObject({ running: 1, queued: 2, attention: 0 });
    expect(inFlight(statusColumn("queued"))).toBe(false);
  });

  it("says so in the tooltip, after the running count — and says WAITING", () => {
    // The order is the order the two happen in: the waiting work is what runs
    // when the running work stops.
    //
    // THE WORD IS "queued" (Akshil, 2026-09-21) — the status word, the ring, the
    // filter and now the count too, so one state has one name on every surface.
    // One builder for the word (platform/lib/queue.waitingLabel) so the rail,
    // the lane header and the chat's own card cannot spell it three ways.
    expect(pulseTitle({ running: 2, attention: 0, blocked: 0, queued: 1, doneUnread: 0, unseen: 0 }))
      .toBe("2 running · 1 queued");
    expect(pulseTitle({ running: 0, attention: 0, blocked: 0, queued: 0, doneUnread: 1, unseen: 0 }))
      .not.toContain("queued");
  });

  it("is part of what makes two pulses the same", () => {
    const p = { running: 1, attention: 0, blocked: 0, queued: 1, doneUnread: 0, unseen: 0 };
    expect(samePulse(p, { ...p })).toBe(true);
    expect(samePulse(p, { ...p, queued: 2 })).toBe(false);
  });
});
