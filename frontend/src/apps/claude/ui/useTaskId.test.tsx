// TWO MOUNTS, ONE READ, BOTH ANSWERED. A card and its own TaskPeek are two
// mounts on the same session, and the dedupe that keeps `/api/tasks` to one
// read must not cost the second mount its answer — it used to sit on the
// session hash until something unrelated re-rendered it.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { Kebab, useTaskId, forgetTaskCaches, knownTaskId, ASK_AGAIN_MS } = await import("./Kebab");
const { TASKS_CHANGED_EVENT } = await import("@platform/lib/tasksChanged");
const { listingFeedLive, resetListingFeedForTests, subscribeListing } = await import(
  "@shell/tasksPulse"
);

/** A listing feed for the tests that need one live (another surface on the
 *  page following the rows). Its listing read is the real `GET /api/tasks`
 *  through the `fetch` stub below, so `calls` counts it; its long-poll answers
 *  the handshake once and then parks, never counted, never a real socket. */
function followTheListing(): () => void {
  let polls = 0;
  return subscribeListing(() => {}, {
    fetch: () =>
      polls++ === 0
        ? Promise.resolve({ ok: true, status: 200, json: async () => ({ generation: 1 }) })
        : new Promise(() => {}),
    hidden: () => false,
    whenVisible: () => ({ promise: new Promise<void>(() => {}), cancel: () => {} }),
    sleep: () => new Promise<void>(() => {}),
    every: () => () => {},
  });
}

const SESSION = "abcdef0123456789";
let calls = 0;
let answer: () => Promise<unknown> = async () => ({
  tasks: [{ key: SESSION, task_id: 42, status: "done" }],
});
const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = 0;
  // `calls` counts TASK reads. Kebab also asks `/api/agent-backends` once per
  // process (a memo), so counting every fetch made the first number depend on
  // whether an earlier file had already filled that memo. Anything else is
  // refused and not counted.
  (globalThis as { fetch: unknown }).fetch = async (u: unknown) => {
    if (!String(u).startsWith("/api/tasks")) throw new Error("not a task read: " + String(u));
    calls += 1;
    const body = await answer();
    return { ok: true, json: async () => body } as unknown as Response;
  };
});
/** The shim's `window` is a no-op for events (platform/lib/testDomShim), and
 *  the reactive half of R2-9 IS an event listener — so this suite gives the
 *  global window a real, tiny registry for the length of a test. Not a change
 *  to the shim: a chat's menu is the wrong reason to give every test in the
 *  repo a live event bus. */
function liveWindowEvents(): () => void {
  const w = globalThis.window as unknown as {
    addEventListener: unknown;
    removeEventListener: unknown;
    dispatchEvent: unknown;
  };
  const was = {
    add: w.addEventListener,
    remove: w.removeEventListener,
    fire: w.dispatchEvent,
  };
  const bus = new Map<string, Set<(ev: Event) => void>>();
  w.addEventListener = (type: string, fn: (ev: Event) => void) => {
    const set = bus.get(type) ?? new Set();
    set.add(fn);
    bus.set(type, set);
  };
  w.removeEventListener = (type: string, fn: (ev: Event) => void) => {
    bus.get(type)?.delete(fn);
  };
  w.dispatchEvent = (ev: Event) => {
    for (const fn of [...(bus.get(ev.type) ?? [])]) fn(ev);
    return true;
  };
  return () => {
    w.addEventListener = was.add;
    w.removeEventListener = was.remove;
    w.dispatchEvent = was.fire;
  };
}

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  resetListingFeedForTests();
  forgetTaskCaches(SESSION);
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

function Probe({ onLabel }: { onLabel: (label: string) => void }) {
  onLabel(useTaskId(SESSION));
  return null;
}
/** Mount a probe and return every label it has been handed, in order. */
function probe() {
  const labels: string[] = [];
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<Probe onLabel={(l) => labels.push(l)} />);
  });
  mounted.push(r);
  return labels;
}
const settle = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 0));
  });

test("a second mount on the same session gets the number too, off ONE read", async () => {
  const first = probe();
  const second = probe(); // the card and its peek, same session, same tick
  expect(first[0]).toBe("abcdef01"); // the hash paints first
  await settle();
  expect(calls).toBe(1); // still one `/api/tasks` read for the pair
  // No feed on this page, and a one-off read does not start one: it would
  // leave its long-poll running for the life of the document.
  expect(listingFeedLive()).toBe(false);
  expect(first[first.length - 1]).toBe("42");
  expect(second[second.length - 1]).toBe("42"); // …and NOT the hash
});

test("a failed read leaves both mounts on the hash and does not cache", async () => {
  answer = async () => {
    throw new Error("offline");
  };
  const first = probe();
  const second = probe();
  await settle();
  expect(first[first.length - 1]).toBe("abcdef01");
  expect(second[second.length - 1]).toBe("abcdef01");
  expect(calls).toBe(1);
  // Nothing was cached, so a later mount tries again.
  answer = async () => ({ tasks: [{ key: SESSION, task_id: 7, status: "done" }] });
  const third = probe();
  await settle();
  expect(calls).toBe(2);
  expect(third[third.length - 1]).toBe("7");
});

// ── R2-9: the number arrives without a reload ──────────────────────────────

test("a session with no task row yet is asked about AGAIN, and the number lands", async () => {
  // The bug: a chat that has just started has a session id seconds before
  // `/api/tasks` has a row for it. One read, ever, meant the header printed a
  // truncated session hash until the reader reloaded the page.
  answer = async () => ({ tasks: [] });
  const labels = probe();
  await settle();
  expect(labels[labels.length - 1]).toBe("abcdef01"); // the hash, for now
  expect(calls).toBe(1);

  // The row appears, and the retry that was already scheduled picks it up.
  answer = async () => ({ tasks: [{ key: SESSION, task_id: "TASK-042", status: "done" }] });
  await act(async () => {
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS[0] + 20));
  });
  expect(calls).toBe(2);
  expect(labels[labels.length - 1]).toBe("TASK-042");

  // …and now that it has landed, the schedule is over: nothing else is read.
  await act(async () => {
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS[1] + 20));
  });
  expect(calls).toBe(2);
});

test("a tasks-changed announcement beats the timer", async () => {
  const restore = liveWindowEvents();
  try {
  answer = async () => ({ tasks: [] });
  const labels = probe();
  await settle();
  expect(calls).toBe(1);

  answer = async () => ({ tasks: [{ key: SESSION, task_id: "TASK-007", status: "done" }] });
  // What the run controller fires the moment a turn starts — which is the same
  // moment the task row is created (protocol/run-controller.ts).
  await act(async () => {
    window.dispatchEvent(new Event(TASKS_CHANGED_EVENT));
    await new Promise((done) => setTimeout(done, 0));
  });
  expect(calls).toBe(2);
  expect(labels[labels.length - 1]).toBe("TASK-007");
  } finally {
    restore();
  }
});

test("the poke is ignored once the number is known — a number does not change", async () => {
  const restore = liveWindowEvents();
  try {
  answer = async () => ({ tasks: [{ key: SESSION, task_id: 11, status: "done" }] });
  const labels = probe();
  await settle();
  expect(labels[labels.length - 1]).toBe("11");
  await act(async () => {
    window.dispatchEvent(new Event(TASKS_CHANGED_EVENT));
    await new Promise((done) => setTimeout(done, ASK_AGAIN_MS[0] + 20));
  });
  expect(calls).toBe(1);
  } finally {
    restore();
  }
});

// ── R3-2: the menu's own state follows the task row ────────────────────────
//
// `useTaskId` stops asking the moment the NUMBER lands — which is right for a
// number that never changes, and exactly wrong for the STATUS beside it. So the
// menu keeps its own watch: `taskRunning` is cached TRUE for the whole of a
// turn, the popup reads `disabled` as it mounts its items, and a read landing
// mid-open does not lift it — so Archive and Delete stayed greyed out after the
// run had finished and only came back on a second open (owner, R3-2).
//
// The trigger is all that renders here (base-ui mounts no content without a
// real pointer event), which is fine: what is under test is the READ, and the
// read is what the items are decided from.
function kebab(running: boolean): ReactTestRenderer {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<Kebab file="/proj/app.py" sessionId={SESSION} running={running} />);
  });
  mounted.push(r);
  return r;
}

test("the menu re-reads the row when the run ends, and on every announcement (R3-2)", async () => {
  const restore = liveWindowEvents();
  try {
    // A turn is live, and the listing agrees.
    answer = async () => ({
      tasks: [{ key: SESSION, task_id: 42, status: "in_progress" }],
    });
    const r = kebab(true);
    await settle();
    expect(calls).toBe(1);

    // The turn ends. `running` moving is this page's own news — it knows one
    // render before any listing does — and it must buy a fresh read.
    answer = async () => ({ tasks: [{ key: SESSION, task_id: 42, status: "done" }] });
    await act(async () => {
      r.update(
        <Kebab file="/proj/app.py" sessionId={SESSION} running={false} />,
      );
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(calls).toBe(2);

    // …and an announcement re-reads it too, which is the case `useTaskId`
    // refuses: the number has already landed, so that hook has gone quiet for
    // good, and the status is only now starting to matter.
    await act(async () => {
      window.dispatchEvent(new Event(TASKS_CHANGED_EVENT));
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(calls).toBe(3);
  } finally {
    restore();
  }
});

test("WITH THE FEED LIVE the number and the menu come off the held rows; news still buys a read", async () => {
  const restore = liveWindowEvents();
  try {
    // Something else on the page follows the listing (the chat's Recent list,
    // the sidebar): one read, held for the document.
    answer = async () => ({
      tasks: [{ key: SESSION, task_id: 42, status: "in_progress" }],
    });
    const off = followTheListing();
    try {
      await settle();
      expect(calls).toBe(1);

      // A chat mounting on that page reads the held rows: no download of its own.
      const labels = probe();
      const r = kebab(true);
      await settle();
      expect(calls).toBe(1);
      expect(String(labels[labels.length - 1])).toBe("42");

      // The turn ends: the held rows may not have heard, so the read starts now.
      answer = async () => ({ tasks: [{ key: SESSION, task_id: 42, status: "done" }] });
      await act(async () => {
        r.update(<Kebab file="/proj/app.py" sessionId={SESSION} running={false} />);
        await new Promise((done) => setTimeout(done, 0));
      });
      expect(calls).toBe(2);
    } finally {
      off();
    }
  } finally {
    restore();
  }
});

test("A CHAT TOO NEW FOR THE HELD ROWS gets its number and its menu state from a read at once", async () => {
  const restore = liveWindowEvents();
  try {
    // The page's feed holds a listing from before this chat existed.
    answer = async () => ({ tasks: [{ key: "someone-else", task_id: 1, status: "done" }] });
    const off = followTheListing();
    try {
      await settle();
      expect(calls).toBe(1);

      // The chat's first turn has just made its row.
      answer = async () => ({
        tasks: [{ key: SESSION, task_id: 7, status: "in_progress" }],
      });
      const labels = probe();
      kebab(true);
      await settle();
      // Neither waited for a retry or a push: one read, shared, right away.
      expect(calls).toBe(2);
      expect(String(labels[labels.length - 1])).toBe("7");
      // The menu's own read recorded the row too — the same read that decides
      // whether Archive and Delete are offered.
      expect(String(knownTaskId(SESSION))).toBe("7");
    } finally {
      off();
    }
  } finally {
    restore();
  }
});

test("the menu's watch goes with the mount", async () => {
  const restore = liveWindowEvents();
  try {
    answer = async () => ({ tasks: [{ key: SESSION, task_id: 42, status: "done" }] });
    const r = kebab(false);
    await settle();
    const before = calls;
    act(() => r.unmount());
    mounted.length = 0;
    await act(async () => {
      window.dispatchEvent(new Event(TASKS_CHANGED_EVENT));
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(calls).toBe(before);
  } finally {
    restore();
  }
});

test("the landing's menu has no session and reads nothing", async () => {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<Kebab file="/proj" sessionId="" running={false} landing />);
  });
  mounted.push(r);
  await settle();
  // Six of these on a cards wall would be six `/api/tasks` reads for a menu
  // whose one item needs no session at all (T:13415).
  expect(calls).toBe(0);
});

// ── A `pending:` KEY IS NOT A HASH ─────────────────────────────────────────
//
// A chat that has never run is asked about by its LEADER — `pending:<entry id>`
// — and the fail-open at the end of `useTaskId` used to truncate that key like a
// session hash. `"pending:8f2…".slice(0, 8)` is the literal word "pending:", and
// that is what the top of a queued new chat printed until the listing caught up
// (Akshil, 2026-09-12, 🔴 review).
test("answers nothing for a pending: key rather than the word `pending:`", async () => {
  const KEY = "pending:8f2c11d4-aaaa-bbbb";
  answer = async () => ({ tasks: [] });
  const labels: string[] = [];
  function PendingProbe() {
    labels.push(useTaskId(KEY));
    return null;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<PendingProbe />);
  });
  mounted.push(r);
  await settle();
  expect(labels.length).toBeGreaterThan(0);
  for (const label of labels) {
    expect(label).toBe("");
    expect(label).not.toContain("pending");
  }
  forgetTaskCaches(KEY);
});

// …and when the listing DOES know the number for that same key, it is handed
// back: the guard drops the fallback, not the answer.
test("still answers the number the listing holds for a pending: key", async () => {
  const KEY = "pending:9a1b";
  answer = async () => ({ tasks: [{ key: KEY, task_id: "TASK-077", status: "queued" }] });
  const labels: string[] = [];
  function PendingProbe() {
    labels.push(useTaskId(KEY));
    return null;
  }
  let r!: ReactTestRenderer;
  act(() => {
    r = create(<PendingProbe />);
  });
  mounted.push(r);
  await settle();
  expect(labels[0]).toBe("");
  expect(labels[labels.length - 1]).toBe("TASK-077");
  forgetTaskCaches(KEY);
});
