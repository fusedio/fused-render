// THE COMEBACK AFTER A USAGE LIMIT (run-controller `scheduleComeback`).
//
// A headless `claude -p` run that hits the plan limit ends its turn with the
// CLI's own sentence as `error` and `quota.status === "rejected"` beside it —
// the CLI's TUI would now wait and continue on its own; `-p` does not. So the
// controller schedules ONE message on the same session at the reset the CLI
// reported, carrying the fixed continuation prompt, and says so in the log.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { describe, expect, test } from "bun:test";

const { createChatController } = await import("./run-controller");
const { createMemoryParamsStore } = await import("../params/store");
const { CONTINUE_GRACE_S, CONTINUE_PROMPT, CONTINUE_TITLE } = await import("./quota");

import type { runAgent } from "./agent";
import type { NoteTurn } from "./controller-api";
import type { PollResponse, Quota } from "./types";

const RESET = 1789066800;
const LIMIT_TEXT = "You've hit your session limit · resets 12:30am (Asia/Calcutta)";

const rejected = (): Quota => ({
  status: "rejected",
  type: "five_hour",
  resets_at: RESET,
  utilization: null,
  windows: { five_hour: { utilization: 1, resets_at: RESET } },
});

function poll(over: Partial<PollResponse> = {}): PollResponse {
  return {
    text: "",
    done: false,
    session_id: "s1",
    error: "",
    tokens: 0,
    phase: "composing",
    message: "",
    permissions: [],
    app_state: [],
    mode: "prompt",
    skills: [],
    retry: null,
    retry_total: 0,
    retry_status: 0,
    cancelled: false,
    tasks_pending: false,
    activity: {
      tool: null,
      tools_open: 0,
      tool_input_bytes: 0,
      thinking_tokens: 0,
      hook: "",
      tasks: [],
      agent_rows: 0,
    },
    segments: [],
    ...over,
  };
}

type Handler = (fields: Record<string, unknown>, call: number) => unknown;

type Entry = {
  id: string;
  session_id: string;
  title?: string;
  message: string;
  state: string;
  created?: string;
  retry_of?: string;
  resent_from?: string;
};
function make(
  handlers: Record<string, Handler>,
  schedule?: (body: unknown) => Promise<unknown>,
  cancelSchedule?: (id: string) => Promise<unknown>,
  listSchedule?: () => Promise<{ entries: Entry[] }>,
  /** Between polls. The default never yields to the macrotask queue, so a
   *  whole run completes inside one `flush()`; pass `flush` to step it. */
  sleep: () => Promise<void> = () => Promise.resolve(),
) {
  const counts: Record<string, number> = {};
  const run = ((action: string, fields: Record<string, unknown>) => {
    const n = (counts[action] = (counts[action] || 0) + 1) - 1;
    const h = handlers[action];
    if (!h) throw new Error("no handler for " + action);
    return Promise.resolve(h(fields, n));
  }) as unknown as typeof runAgent;
  const controller = createChatController({
    file: "/proj/app.py",
    params: createMemoryParamsStore(),
    run,
    sleep,
    now: () => 1_000,
    hasPane: () => true,
    ...(schedule ? { schedule: schedule as never } : {}),
    ...(cancelSchedule ? { cancelSchedule } : {}),
    listSchedule: listSchedule ?? (() => Promise.resolve({ entries: [] })),
  });
  return controller;
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("a limit hit", () => {
  test("schedules the comeback on the session at the reset, and notes it", async () => {
    const posted: unknown[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, error: LIMIT_TEXT, quota: rejected() }),
      },
      (body) => {
        posted.push(body);
        return Promise.resolve({ entry: { id: "e1" } });
      },
    );
    await c.sendMessage("do the thing");
    await flush();
    expect(posted).toEqual([
      {
        target: "/proj/app.py",
        message: CONTINUE_PROMPT,
        due: new Date((RESET + CONTINUE_GRACE_S) * 1000).toISOString(),
        session_id: "s1",
        title: CONTINUE_TITLE,
      },
    ]);
    const state = c.getState();
    expect(state.trouble?.kind).toBe("limit");
    expect(state.trouble?.quota?.resets_at).toBe(RESET);
    expect(state.trouble?.scheduled).toBe(true);
    const roles = state.turns.map((t) => t.role);
    expect(roles).toEqual(["user", "error", "note"]);
    const note = state.turns[2] as NoteTurn;
    expect(note.glyph).toBe("◷");
    expect(note.text).toStartWith("Usage limit reached · continuing automatically at ");
    // The error row carries the window too, for a renderer that wants the time.
    expect((state.turns[1] as { quota?: Quota }).quota?.status).toBe("rejected");
  });

  test("a refused POST keeps the limit card (with its reset) and notes the refusal", async () => {
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, error: LIMIT_TEXT, quota: rejected() }),
      },
      () => Promise.reject(new Error("target: refused")),
    );
    await c.sendMessage("go");
    await flush();
    const state = c.getState();
    // ONE error row and the card still the limit's: the refusal must not
    // replace the card that carries the reset time (Bugbot #1107).
    expect(state.turns.filter((t) => t.role === "error").length).toBe(1);
    expect(state.trouble?.kind).toBe("limit");
    expect(state.trouble?.quota?.resets_at).toBe(RESET);
    expect(state.trouble?.scheduled).toBeUndefined();
    const notes = state.turns.filter((t): t is NoteTurn => t.role === "note");
    expect(notes.length).toBe(1);
    expect(notes[0]!.text).toContain("Could not schedule the follow-up");
  });

  test("a second end on the same run prints nothing and posts nothing", async () => {
    const posted: unknown[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, error: LIMIT_TEXT, quota: rejected() }),
      },
      (body) => {
        posted.push(body);
        return Promise.resolve({});
      },
    );
    await c.sendMessage("go");
    await flush();
    // Re-attach to the SAME run id: agent.py answers with the same ended poll.
    await c.resumeRun("r1");
    await flush();
    expect(posted.length).toBe(1);
    expect(c.getState().turns.filter((t) => t.role === "error").length).toBe(1);
  });

  test("a limit hit repaired off-frame gets the card and the comeback too", async () => {
    const posted: unknown[] = [];
    const c = make(
      {
        poll: () => poll({ done: true, message: "do it", error: LIMIT_TEXT, quota: rejected() }),
      },
      (body) => {
        posted.push(body);
        return Promise.resolve({});
      },
    );
    await c.resumeRun("r9");
    await flush();
    expect(posted.length).toBe(1);
    expect((posted[0] as { session_id: string }).session_id).toBe("s1");
    const state = c.getState();
    expect(state.trouble?.kind).toBe("limit");
    expect(state.trouble?.quota?.resets_at).toBe(RESET);
    // Empty transcript → the repair's own rule adds no user line (same as
    // `addError` did); the card row and the comeback note are what matter.
    expect(state.turns.map((t) => t.role)).toEqual(["error", "note"]);
  });

  test("an error without a rejected window is an ordinary failure — nothing scheduled", async () => {
    const posted: unknown[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        poll: () =>
          poll({ done: true, error: "API Error: 529 Overloaded", quota: { ...rejected(), status: "allowed" } }),
      },
      (body) => {
        posted.push(body);
        return Promise.resolve({});
      },
    );
    await c.sendMessage("go");
    await flush();
    expect(posted).toEqual([]);
    expect(c.getState().trouble?.quota).toBeUndefined();
  });
});

describe("after the limit", () => {
  test("a reply that lands retires the limit row, its card, and every booked comeback", async () => {
    // Turn 1 dies on the limit; turn 2 (the reader signed into another account
    // and retried) completes. The red row above a reply that plainly arrived
    // is a scar, not a report — it goes, the card goes, and every pending
    // "Your usage limit has reset…" the SERVER holds for this session is
    // cancelled — including one booked by an earlier frame (a reload) — rather
    // than fired into a chat that has already moved on. Other sessions' rows,
    // other messages and rows already sent are left alone.
    let turn = 0;
    const cancelled: string[] = [];
    const entries: Entry[] = [
      { id: "old", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
      { id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
      { id: "sent", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "sent" },
      { id: "other", session_id: "s2", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
      { id: "mine", session_id: "s1", message: "ship it at 5", state: "pending" },
      // A person's own message under the comeback's title, and the prompt
      // with no title: one mark alone is not the comeback.
      { id: "titled", session_id: "s1", title: CONTINUE_TITLE, message: "carry on", state: "pending" },
      { id: "untitled", session_id: "s1", message: CONTINUE_PROMPT, state: "pending" },
      // `created` is the server's clock and says nothing here: an entry the
      // browser's clock would call "newer" is still cancelled (CodeRabbit #1738).
      {
        id: "skewed",
        session_id: "s1",
        title: CONTINUE_TITLE,
        message: CONTINUE_PROMPT,
        state: "pending",
        created: new Date(Date.now() + 60_000).toISOString(),
      },
      { id: "older", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending", created: new Date(0).toISOString() },
    ];
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: LIMIT_TEXT, quota: rejected() })
            : poll({ done: true, text: "None found." }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () => Promise.resolve({ entries }),
    );
    await c.sendMessage("any regressions?");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "error", "note"]);
    await c.sendMessage("any regressions?");
    await flush();
    const state = c.getState();
    expect(state.trouble).toBeNull();
    // The limit's booking note (`retire: "limit"`) goes with its row (D1707).
    expect(state.turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(cancelled.sort()).toEqual(["e1", "old", "older", "skewed"]);
  });

  test("a comeback booked AFTER the retire, while the list was in flight, stays", async () => {
    // Turn 2's reply retires the limit and asks the server for its list; before
    // the list answers, turn 3 hits the limit again and books a fresh comeback.
    // That one is for a chat that is stuck again: it is the one entry on the
    // list that must survive — read off this frame's own booking, not off
    // `created` against the browser's clock (CodeRabbit #1738).
    let turn = 0;
    let posts = 0;
    const cancelled: string[] = [];
    let resolveList: (v: { entries: Entry[] }) => void = () => {};
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 2
            ? poll({ done: true, text: "None found." })
            : poll({ done: true, error: LIMIT_TEXT, quota: rejected() }),
      },
      () => Promise.resolve({ entry: { id: ++posts === 1 ? "e1" : "newer" } }),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () => new Promise((r) => (resolveList = r)),
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    expect(posts).toBe(2);
    resolveList({
      entries: [
        { id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending", created: new Date(0).toISOString() },
        { id: "newer", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending", created: new Date(0).toISOString() },
      ],
    });
    await flush();
    await flush();
    expect(cancelled).toEqual(["e1"]);
  });

  test("a comeback whose POST settles after the reply is cancelled on arrival", async () => {
    // The reader retried before the schedule POST came back: the row it then
    // makes is stale the moment it exists. No note, no "scheduled" card.
    let turn = 0;
    const cancelled: string[] = [];
    let resolvePost: (v: unknown) => void = () => {};
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: LIMIT_TEXT, quota: rejected() })
            : poll({ done: true, text: "None found." }),
      },
      () => new Promise((r) => (resolvePost = r)),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () => Promise.resolve({ entries: [] }),
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    resolvePost({ entry: { id: "late" } });
    await flush();
    expect(cancelled).toEqual(["late"]);
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(c.getState().trouble).toBeNull();
  });

  test("an empty end after the limit cancels nothing, though the send took the row down", async () => {
    // No text, no error: nothing proves the limit lifted, so the comeback
    // stays booked. The row and its note went with the send (D1715): a
    // warning lives only at the tail.
    let turn = 0;
    const cancelled: string[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1 ? poll({ done: true, error: LIMIT_TEXT, quota: rejected() }) : poll({ done: true }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () => Promise.resolve({ entries: [{ id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" }] }),
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user"]);
    expect(cancelled).toEqual([]);
  });

  test("a Claude rate-limit break (not the plan window) is retired without touching the schedule", async () => {
    // The trouble classifier files any Claude "rate limit" sentence as `limit`
    // too; only the PLAN's window books a comeback, so only the plan's window
    // has one to cancel — a 429 row goes like any resolved failure, and the
    // schedule is never fetched for it.
    let turn = 0;
    let listed = 0;
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: "Claude API rate limit exceeded (429)" })
            : poll({ done: true, text: "Second attempt worked." }),
      },
      undefined,
      undefined,
      () => {
        listed++;
        return Promise.resolve({ entries: [] });
      },
    );
    await c.sendMessage("go");
    await flush();
    expect((c.getState().turns[1] as { kind?: string }).kind).toBe("limit");
    await c.sendMessage("go");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(listed).toBe(0);
  });

  test("a reply after an ordinary failure retires the failure's row and card too", async () => {
    // "The same for other error cards": the overload is resolved by the reply
    // that followed it, and a red row above that reply would read as still wrong.
    let turn = 0;
    const c = make({
      start: () => ({ run_id: "r" + ++turn }),
      poll: () =>
        turn === 1
          ? poll({ done: true, error: "API Error: overloaded" })
          : poll({ done: true, text: "Second attempt worked." }),
    });
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.kind).toBeDefined();
    await c.sendMessage("go");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(c.getState().trouble).toBeNull();
  });

  test("a failure with a retry below it goes; the retry's own failure is the tail (D1715)", async () => {
    let turn = 0;
    const c = make({
      start: () => ({ run_id: "r" + ++turn }),
      poll: () =>
        poll({ done: true, error: turn === 1 ? "API Error: overloaded" : "API Error: Can't reach the API server" }),
    });
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "error"]);
    expect(c.getState().trouble?.message).toContain("reach the API");
  });
});

describe("a tool-only reply", () => {
  const toolSeg = { kind: "tool", id: "t1", name: "Read", detail: "/x", status: "done" } as never;

  test("retires the PLAN LIMIT: the API served the retry, so the window is open", async () => {
    // The reset came, the reader hit "try again", and the retry went straight
    // into a tool call: that call is the API answering. The limit row, its
    // card and its booked comeback go — words or no words (Akshil, 2026-10-18).
    let turn = 0;
    const cancelled: string[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: LIMIT_TEXT, quota: rejected() })
            : poll({ done: true, segments: [toolSeg] }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () => Promise.resolve({ entries: [{ id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" }] }),
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("try again");
    await flush();
    // The limit's booking note (`retire: "limit"`) goes with its row (D1707).
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(c.getState().trouble).toBeNull();
    expect(cancelled).toEqual(["e1"]);
  });

  test("retires the limit the moment the retry's reply OPENS, not at the end of the turn", async () => {
    // The screenshot: a long retry mid-run on a Bash call, the red card still
    // above it. The first bubble is enough.
    let turn = 0;
    let polls = 0;
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () => {
          if (turn === 1) return poll({ done: true, error: LIMIT_TEXT, quota: rejected() });
          polls++;
          return poll({ done: polls > 3, segments: [{ ...(toolSeg as object), status: polls > 3 ? "done" : "running" } as never] });
        },
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      undefined,
      () => Promise.resolve({ entries: [] }),
      flush, // one poll per flush, so the run can be caught mid-way
    );
    await c.sendMessage("go");
    await flush();
    const send = c.sendMessage("try again");
    for (let i = 0; i < 50 && !c.getState().turns.some((t) => t.role === "assistant"); i++) await flush();
    // The limit's booking note (`retire: "limit"`) goes with its row (D1707).
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(polls).toBeLessThan(4); // the done poll has not happened: this is mid-run
    expect(c.getState().trouble).toBeNull();
    await send;
    await flush();
  });

  test("a retired limit card goes, and the older failure of another kind with it", async () => {
    // overload → limit → "try again" → tool call. Every warning above the
    // newest line goes (D1715), and the card at the tail was the limit's.
    let turn = 0;
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: "API Error: overloaded" })
            : turn === 2
              ? poll({ done: true, error: LIMIT_TEXT, quota: rejected() })
              : poll({ done: true, segments: [toolSeg] }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      undefined,
      () => Promise.resolve({ entries: [] }),
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("try again");
    await flush();
    const state = c.getState();
    // The limit's booking note (`retire: "limit"`) goes with its row (D1707).
    expect(state.turns.map((t) => t.role)).toEqual(["user", "user", "user", "assistant"]);
    expect(state.trouble).toBeNull();
  });

  test("a bare 429 with a rejected window is the plan limit too, and retires the same way", async () => {
    // The text classifies as an ordinary failure (no "usage limit" words), the
    // quota says otherwise — agent.py `_is_limit_turn` agrees (Bugbot #1738).
    let turn = 0;
    const cancelled: string[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: "API Error: 429", quota: rejected() })
            : poll({ done: true, segments: [toolSeg] }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () => Promise.resolve({ entries: [{ id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" }] }),
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("try again");
    await flush();
    // The limit's booking note (`retire: "limit"`) goes with its row (D1707).
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "user", "assistant"]);
    expect(c.getState().trouble).toBeNull();
    expect(cancelled).toEqual(["e1"]);
  });

  test("an ordinary failure goes with the next send, and its reply fetches no schedule", async () => {
    let turn = 0;
    let listed = 0;
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1
            ? poll({ done: true, error: "API Error: overloaded" })
            : poll({ done: true, segments: [toolSeg] }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      undefined,
      () => {
        listed++;
        return Promise.resolve({ entries: [] });
      },
    );
    await c.sendMessage("go");
    await flush();
    await c.sendMessage("go");
    await flush();
    expect(c.getState().turns.filter((t) => t.role === "error").length).toBe(0);
    expect(listed).toBe(0);
  });
});

// THE FIVE-HOUR GATE (Akshil, 2026-12-07: a monthly usage-credit limit booked
// a comeback for Dec 31 and a Done session read "in 24d").
describe("a limit that resets five hours or more away", () => {
  const NOW_MS = RESET * 1000;
  const far = (seconds: number, type = "overage"): Quota => ({
    ...rejected(),
    type,
    resets_at: RESET + seconds,
  });
  function controllerAt(quota: Quota, posted: unknown[]) {
    return createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "start"
            ? { run_id: "r1" }
            : poll({ done: true, error: LIMIT_TEXT, quota }),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      wallClock: () => NOW_MS,
      hasPane: () => true,
      schedule: ((body: unknown) => {
        posted.push(body);
        return Promise.resolve({ entry: { id: "e1" } });
      }) as never,
      listSchedule: () => Promise.resolve({ entries: [] }),
    });
  }

  for (const [label, quota] of [
    ["the monthly usage-credit cap (24 days)", far(24 * 86400)],
    ["the weekly window", far(4 * 86400, "seven_day")],
    ["exactly five hours", far(5 * 3600, "five_hour")],
  ] as const) {
    test(`${label}: the card with its reset, and nothing booked`, async () => {
      const posted: unknown[] = [];
      const c = controllerAt(quota, posted);
      await c.sendMessage("go");
      await flush();
      expect(posted).toEqual([]);
      const state = c.getState();
      expect(state.trouble?.kind).toBe("limit");
      expect(state.trouble?.quota?.resets_at).toBe(quota.resets_at);
      expect(state.trouble?.scheduled).toBeUndefined();
      // One error row, no "continuing automatically" note.
      expect(state.turns.map((t) => t.role)).toEqual(["user", "error"]);
    });
  }

  test("under five hours still books the comeback", async () => {
    const posted: unknown[] = [];
    const c = controllerAt(far(5 * 3600 - 60, "five_hour"), posted);
    await c.sendMessage("go");
    await flush();
    expect(posted.length).toBe(1);
    expect(c.getState().trouble?.scheduled).toBe(true);
  });
});

// THE WARNING CLEARS ONCE CLAUDE RESUMES (Akshil, 2026-12-07).
describe("a reply with a comeback the schedule still lists", () => {
  test("cancels every pending comeback on the session even with no limit row left to retire", async () => {
    // A reload already dropped the resolved limit rows, so the reply finds no
    // error row — and the old early return left every comeback booked, the
    // "Paused on your usage limit" banner with it.
    const cancelled: string[] = [];
    const entries: Entry[] = [
      { id: "a", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
      { id: "b", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
      { id: "other", session_id: "s2", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
      // A queued Retry now and an "Ask again" copy carry the same prompt but
      // are a person's press waiting its turn: never swept.
      { id: "retry", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending", retry_of: "a" },
      { id: "again", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending", resent_from: "b" },
    ];
    const BOOKED = 5_000_000;
    let booked = BOOKED;
    // The reply's OWN clock (the server's stamp of the turn's opening, ms
    // here) — never the page's receipt time, `clock`.
    let opened = BOOKED + 60_000;
    let clock = BOOKED + 60_000;
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "start"
            ? { run_id: "r1" }
            : poll({ done: true, text: "Picked it up.", turn_started_at: opened / 1000 }),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
      wallClock: () => clock,
      comebackBookedAt: () => booked,
      cancelSchedule: (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      listSchedule: () => Promise.resolve({ entries }),
    });
    await c.sendMessage("continue");
    await flush();
    await flush();
    expect(cancelled.sort()).toEqual(["a", "b"]);

    // Nothing is fetched when the schedule lists none…
    booked = 0;
    cancelled.length = 0;
    await c.sendMessage("and again");
    await flush();
    expect(cancelled).toEqual([]);
    // …nor for a reply OLDER than the booking (a reload's run before the limit).
    booked = BOOKED;
    opened = BOOKED - 1;
    await c.sendMessage("once more");
    await flush();
    expect(cancelled).toEqual([]);
    // …HOWEVER LATE IT IS RECEIVED (CodeRabbit #2749): a delayed poll carrying
    // pre-limit output lands after another window's booking; dated by receipt
    // it cancelled that booking.
    clock = BOOKED + 3_600_000;
    await c.sendMessage("delayed");
    await flush();
    expect(cancelled).toEqual([]);
    // …and a reply with no clock of its own cancels nothing on time alone.
    opened = 0;
    await c.sendMessage("unstamped");
    await flush();
    expect(cancelled).toEqual([]);
    // Its segments' own row times count as its clock too.
    opened = 0;
    clock = BOOKED - 10_000;
    const stamped = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "start"
            ? { run_id: "r2" }
            : poll({
                done: true,
                text: "Back.",
                segments: [{ kind: "text", text: "Back.", ts: (BOOKED + 30_000) / 1000 }],
              }),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
      wallClock: () => clock,
      comebackBookedAt: () => BOOKED,
      cancelSchedule: (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      listSchedule: () => Promise.resolve({ entries }),
    });
    await stamped.sendMessage("go on");
    await flush();
    await flush();
    expect(cancelled.sort()).toEqual(["a", "b"]);
  });

  test("a reload's probe of the run before the limit cancels nothing, and leaves this window's booking alone", async () => {
    // The URL's `run` is the pre-limit run: the probe repairs its reply, which
    // is old news — it must neither sweep the listed comeback nor bump the
    // retire generation that would cancel a booking still in flight.
    const cancelled: string[] = [];
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "history"
            ? { turns: [], transcript: null }
            : poll({ done: true, message: "do it", text: "Earlier reply.", segments: [] }),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      wallClock: () => 9_000_000,
      hasPane: () => true,
      comebackBookedAt: () => 5_000_000,
      cancelSchedule: (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      listSchedule: () =>
        Promise.resolve({ entries: [{ id: "cb", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" }] }),
    });
    await c.resumeRun("r-old");
    await flush();
    await flush();
    expect(cancelled).toEqual([]);
  });
});

describe("the far-comeback answer from an older server rule", () => {
  test("a 200 that says `skipped` is no booking: no note, no scheduled line", async () => {
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, error: LIMIT_TEXT, quota: rejected() }),
      },
      () => Promise.resolve({ ok: true, skipped: true, entry: null }),
    );
    await c.sendMessage("go");
    await flush();
    const state = c.getState();
    expect(state.trouble?.kind).toBe("limit");
    expect(state.trouble?.scheduled).toBeUndefined();
    expect(state.turns.map((t) => t.role)).toEqual(["user", "error"]);
  });
});

describe("a reload onto a chat paused on a far limit", () => {
  test("brings the limit card back — reset time and Retry now — not only the red row", async () => {
    const quota: Quota = { ...rejected(), type: "overage", resets_at: Math.floor(Date.now() / 1000) + 24 * 86400 };
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "history"
            ? {
                turns: [
                  { role: "user" as const, text: "go", uuid: "u1" },
                  { role: "error" as const, text: LIMIT_TEXT, quota },
                ],
                transcript: { path: "/p", mtime: 1, size: 1 },
                live_run: "",
              }
            : { run_id: "" },
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
    });
    await c.openSession("s1");
    await flush();
    const state = c.getState();
    expect(state.trouble?.kind).toBe("limit");
    expect(state.trouble?.quota?.resets_at).toBe(quota.resets_at);
    // Days away: nothing was booked, so the card claims no follow-up.
    expect(state.trouble?.scheduled).toBe(false);
  });

  test("a conversation that does not end on the limit gets no card", async () => {
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "history"
            ? {
                turns: [
                  { role: "user" as const, text: "go", uuid: "u1" },
                  { role: "assistant" as const, text: "done" },
                ],
                transcript: { path: "/p", mtime: 1, size: 1 },
                live_run: "",
              }
            : { run_id: "" },
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
    });
    await c.openSession("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
  });
});

const LIMIT_AT = 1_000;

describe("a history refresh after the limit", () => {
  function rig(history: () => unknown) {
    const cancelled: string[] = [];
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "start"
            ? { run_id: "r1" }
            : action === "history"
              ? history()
              : poll({ done: true, error: LIMIT_TEXT, quota: rejected() }),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      // The live limit card is stamped at 1 000 s: a reply opened after it
      // resumed the chat, one opened before it did not.
      wallClock: () => LIMIT_AT * 1000,
      hasPane: () => true,
      schedule: (() => Promise.resolve({ entry: { id: "e1" } })) as never,
      cancelSchedule: (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      listSchedule: () =>
        Promise.resolve({
          entries: [
            { id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
            { id: "dup", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" },
          ],
        }),
    });
    return { c, cancelled };
  }

  test("that shows a reply resumed elsewhere drops the limit card and every comeback", async () => {
    // The turn went on in another window (or the terminal, or a comeback
    // this frame never adopted): the transcript's rows replace the log, the
    // server has dropped the resolved limit row — and the card used to stay
    // at the tail, Retry now and all, under the reply.
    let resumed = false;
    let n = 0;
    const { c, cancelled } = rig(() =>
      resumed
        ? {
            turns: [
              { role: "user" as const, text: "go", uuid: "u1" },
              { role: "user" as const, text: CONTINUE_PROMPT, uuid: "u2" },
              { role: "assistant" as const, text: "Picked it up.", at: LIMIT_AT + 60 },
            ],
            transcript: { path: "/p", mtime: ++n, size: 1 },
          }
        : { turns: [], transcript: null },
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(cancelled.sort()).toEqual(["dup", "e1"]);
  });

  test("past the reset but NOT resumed (a mid-turn limit, its row dropped by the clock) keeps the card and the comeback", async () => {
    // agent.py drops a limit row once its reset is behind us — a minute before
    // the comeback is due. A limit hit mid-turn leaves the turn's earlier
    // reply at the tail; that is not the conversation going on.
    let n = 0;
    let past = false;
    let resumed = false;
    const cancelled: string[] = [];
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "start"
            ? { run_id: "r1" }
            : action === "history"
              ? past
                ? {
                    turns: [
                      { role: "user" as const, text: "go", uuid: "u1" },
                      { role: "assistant" as const, text: "Working on it…", at: LIMIT_AT - 30 },
                      ...(resumed
                        ? [
                            { role: "user" as const, text: CONTINUE_PROMPT, uuid: "u2" },
                            { role: "assistant" as const, text: "Picked it up.", at: LIMIT_AT + 60 },
                          ]
                        : []),
                    ],
                    transcript: { path: "/p", mtime: ++n, size: 1 },
                  }
                : { turns: [], transcript: null }
              : poll({ done: true, text: "Working on it…", error: LIMIT_TEXT, quota: rejected() }),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      wallClock: () => LIMIT_AT * 1000,
      hasPane: () => true,
      schedule: (() => Promise.resolve({ entry: { id: "e1" } })) as never,
      cancelSchedule: (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      listSchedule: () =>
        Promise.resolve({ entries: [{ id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" }] }),
    });
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    past = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    expect(cancelled).toEqual([]);
    // A LATER refresh that shows the chat resumed still places the limit by
    // its (now dropped) row's instant: the card goes, the comeback with it.
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(cancelled).toEqual(["e1"]);
  });

  test("past the reset, the transcript holding MORE user lines than the screen, keeps the card and the comeback", async () => {
    // The regression the row count had: the transcript carries an earlier
    // exchange the live screen never drew, the server has dropped the limit
    // row by the clock, and the pre-limit reply is the tail. Counting user
    // lines placed the limit one exchange early and read that reply as the
    // chat resuming — clearing the card and cancelling a comeback still due.
    let n = 0;
    let resumed = false;
    const { c, cancelled } = rig(() => ({
      turns: [
        { role: "user" as const, text: "earlier", uuid: "u0" },
        { role: "assistant" as const, text: "Earlier answer.", at: LIMIT_AT - 600 },
        { role: "user" as const, text: "go", uuid: "u1" },
        { role: "assistant" as const, text: "Working on it…", at: LIMIT_AT - 30 },
        ...(resumed ? [{ role: "assistant" as const, text: "Back.", at: LIMIT_AT + 3600 }] : []),
      ],
      transcript: { path: "/p", mtime: ++n, size: 1 },
    }));
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    expect(cancelled).toEqual([]);
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(cancelled.sort()).toEqual(["dup", "e1"]);
  });

  test("the limit row's own transcript stamp places it, over this window's stamp", async () => {
    // The refreshed transcript still shows the limit row WITH its stamp
    // (later than this window's): a reply opened between the two is before
    // the limit, not a resume.
    let n = 0;
    let stage = 0;
    const { c, cancelled } = rig(() => ({
      turns: [
        { role: "user" as const, text: "go", uuid: "u1" },
        { role: "assistant" as const, text: "Working on it…", at: LIMIT_AT + 5 },
        ...(stage === 0 ? [{ role: "error" as const, text: LIMIT_TEXT, quota: rejected(), at: LIMIT_AT + 10 }] : []),
        ...(stage === 2 ? [{ role: "assistant" as const, text: "Back.", at: LIMIT_AT + 20 }] : []),
      ],
      transcript: { path: "/p", mtime: ++n, size: 1 },
    }));
    await c.sendMessage("go");
    await flush();
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    stage = 1; // the reset passed: the row is dropped, the anchor kept
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    expect(cancelled).toEqual([]);
    stage = 2;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
  });

  test("that still ends on the limit keeps the card and the comeback", async () => {
    let n = 0;
    const { c, cancelled } = rig(() => ({
      turns: [
        { role: "user" as const, text: "go", uuid: "u1" },
        { role: "error" as const, text: LIMIT_TEXT, quota: rejected() },
      ],
      transcript: { path: "/p", mtime: ++n, size: 1 },
    }));
    await c.sendMessage("go");
    await flush();
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    expect(cancelled).toEqual([]);
  });
});

describe("a reply with no new user line after the limit", () => {
  // A background task's wake (or the CLI carrying on by itself) answers with no
  // user bubble, so the limit row sits AFTER the last user line. It used to
  // stay over the resumed reply until that turn ended; the reply opening is
  // proof the window is open, so it goes then.
  function rig(errorText: string, reply: Partial<PollResponse>) {
    let polls = 0;
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "history"
            ? {
                turns: [
                  { role: "user" as const, text: "go", uuid: "u1" },
                  { role: "error" as const, text: errorText },
                ],
                transcript: { path: "/p", mtime: 1, size: 1 },
                live_run: "wake-1",
              }
            : action === "live_run"
              ? { run_id: "wake-1" }
              : action === "poll"
                ? poll({ ...reply, done: ++polls > 2 })
                : {},
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
    });
    return c;
  }

  test("the limit row goes once the wake's reply opens", async () => {
    const c = rig(LIMIT_TEXT, { done: true, text: "Picked it back up.", message: "" });
    await c.openSession("s1");
    await flush();
    const roles = c.getState().turns.map((t) => t.role);
    expect(roles).toContain("assistant");
    expect(roles).not.toContain("error");
  });

  test("an ordinary failure with no reply words after it stays", async () => {
    const c = rig("API Error: 529 Overloaded", { done: true, text: "", message: "" });
    await c.openSession("s1");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toContain("error");
  });
});

describe("a run-ending failure Claude went on past", () => {
  // A later run replies with no new user line (a background task's wake), so
  // a failure that ENDED a run is over: its row goes, and so does its card.
  const wakeReply = (polls: { n: number }) =>
    poll({ text: "Back on it.", message: "", done: ++polls.n > 2 });

  test("one the page caught up with (the probe road) goes too", async () => {
    // Filed without `runEnd`, a failure repaired off-frame stayed over the
    // resumed turn (Bugbot #2818).
    let live = "";
    const polls = { n: 0 };
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string, fields: Record<string, unknown>) =>
        Promise.resolve(
          action === "history"
            ? { turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: 1, size: 1 }, live_run: "" }
            : action === "live_run"
              ? { run_id: live }
              : action === "poll"
                ? fields.run_id === "r1"
                  ? poll({ done: true, error: "API Error: 500 boom", message: "go" })
                  : wakeReply(polls)
                : {},
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
    });
    await c.openSession("s1");
    await flush();
    live = "r1";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "error"]);
    live = "r2";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(c.getState().trouble).toBeNull();
  });

  test("its card goes with it, and the mid-run refusal beside it too (D1715)", async () => {
    // A failed Stop ("Could not stop the run") and the run-ending failure sit
    // together at the tail; the wake's reply lands below both, and both go.
    let stopFailed = false;
    const polls = { n: 0 };
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        cancel: () => {
          stopFailed = true;
          throw new Error("backend unreachable");
        },
        poll: (fields) =>
          fields.run_id === "r1"
            ? stopFailed
              ? poll({ done: true, error: "API Error: 500 boom" })
              : poll({ text: "working", segments: [] })
            : wakeReply(polls),
        live_run: () => ({ run_id: "r2" }),
        history: () => ({ turns: [], transcript: null }),
      },
      undefined,
      undefined,
      undefined,
      flush,
    );
    const sent = c.sendMessage("go");
    for (let i = 0; i < 5; i++) await flush();
    await c.stopRun();
    await sent;
    for (let i = 0; i < 5; i++) await flush();
    expect(c.getState().turns.filter((t) => t.role === "error").map((t) => t.text)).toEqual([
      expect.stringContaining("Could not stop the run"),
      "API Error: 500 boom",
    ]);
    expect(c.getState().trouble?.message).toContain("500");
    await c.adoptLiveRun("s1", { laps: 1, quiet: true });
    for (let i = 0; i < 5; i++) await flush();
    const state = c.getState();
    expect(state.turns.filter((t) => t.role === "error")).toEqual([]);
    expect(state.trouble).toBeNull();
  });
});

describe("a run-ending failure that is not the plan limit, over a conversation that went on", () => {
  const SUBSCRIPTION =
    "Claude Code can't use your Claude subscription, usually because your organization's payment is past due.";
  const FAILED_AT = 2_000;
  // The failed run's start, by the SERVER's clock; the browser stamps the card at FAILED_AT.
  let FAILED_RUN_AT = FAILED_AT - 60;

  function rig(over: { start?: () => unknown; poll?: () => unknown; live?: () => string }, history: () => unknown) {
    return createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "start"
            ? (over.start ? over.start() : { run_id: "r1" })
            : action === "history"
              ? history()
              : action === "live_run"
                ? { run_id: over.live ? over.live() : "" }
                : (over.poll ? over.poll() : poll({ done: true, error: SUBSCRIPTION, turn_started_at: FAILED_RUN_AT })),
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      // The live card is stamped at 2 000 s: a reply opened after it went on.
      wallClock: () => FAILED_AT * 1000,
      hasPane: () => true,
    });
  }

  const replied = (at: number) => ({
    turns: [
      { role: "user" as const, text: "go", uuid: "u1" },
      { role: "assistant" as const, text: "Picked it up.", at },
    ],
    transcript: { path: "/p", mtime: 1, size: 1 },
  });

  test("a history refresh that shows a later reply drops the card", async () => {
    let resumed = false;
    const c = rig({}, () => (resumed ? replied(FAILED_AT + 60) : { turns: [], transcript: null }));
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
  });

  test("the probe road that re-renders the retried turn drops the card with the row it strips", async () => {
    let live = "";
    const c = rig(
      {
        live: () => live,
        poll: () => (live ? poll({ done: true, message: "go", turn_started_at: FAILED_RUN_AT + 30, text: "Picked it up.", segments: [{ kind: "text" as const, text: "Picked it up." }] }) : poll({ done: true, error: SUBSCRIPTION, turn_started_at: FAILED_RUN_AT })),
      },
      () => ({ turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: 1, size: 1 }, live_run: "" }),
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    live = "r2";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(c.getState().turns.some((t) => t.role === "error")).toBe(false);
  });

  const toolOnly = (at: number) => ({
    turns: [
      { role: "user" as const, text: "go", uuid: "u1" },
      { role: "assistant" as const, text: "", segments: [{ kind: "tool", id: "t1", name: "Bash", detail: "ls", status: "done" }] as never, at },
    ],
    transcript: { path: "/p", mtime: 1, size: 1 },
  });

  test("a tool-only reply under the card drops it too (history refresh, D1715)", async () => {
    // #3058 kept the card under a reply with no words; D1715 has no such
    // exception — anything that lands below a warning takes it down.
    let resumed = false;
    const c = rig({}, () => (resumed ? toolOnly(FAILED_AT + 60) : { turns: [], transcript: null }));
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(c.getState().turns.some((t) => t.role === "error")).toBe(false);
  });

  test("a tool-only retry on the probe road drops the card too (D1715)", async () => {
    let live = "";
    const c = rig(
      {
        live: () => live,
        poll: () =>
          live
            ? poll({ done: true, message: "go", turn_started_at: FAILED_RUN_AT + 30, text: "", segments: [{ kind: "tool", id: "t1", name: "Bash", detail: "ls", status: "done" }] as never })
            : poll({ done: true, error: SUBSCRIPTION, turn_started_at: FAILED_RUN_AT }),
      },
      () => ({ turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: 1, size: 1 }, live_run: "" }),
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    live = "r2";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(c.getState().turns.some((t) => t.role === "error")).toBe(false);
  });

  test("a run that started before the failure (another window re-sending the line) drops the card once its reply streams below (D1715)", async () => {
    // #3058 asked whether the run was the retry; D1715 asks only where the
    // reply landed — below the warning, so the warning goes.
    let live = "";
    const c = rig(
      {
        live: () => live,
        poll: () =>
          live
            ? poll({ done: true, message: "go", turn_started_at: FAILED_RUN_AT - 60, text: "Picked it up.", segments: [{ kind: "text" as const, text: "Picked it up." }] })
            : poll({ done: true, error: SUBSCRIPTION, turn_started_at: FAILED_RUN_AT }),
      },
      () => ({ turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: 1, size: 1 }, live_run: "" }),
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    live = "r2";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
  });

  test("a retry is told by the server's stamps, not the browser's clock (browser ahead)", async () => {
    // The browser stamps the card at 2 000 s; the server dated the failed run
    // at 1 000 s and the retry at 1 500 s: later than the failed run, earlier
    // than the browser's stamp.
    FAILED_RUN_AT = 1_000;
    let live = "";
    const c = rig(
      {
        live: () => live,
        poll: () => (live ? poll({ done: true, message: "go", turn_started_at: 1_500, text: "Picked it up.", segments: [{ kind: "text" as const, text: "Picked it up." }] }) : poll({ done: true, error: SUBSCRIPTION, turn_started_at: FAILED_RUN_AT })),
      },
      () => ({ turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: 1, size: 1 }, live_run: "" }),
    );
    await c.sendMessage("go");
    await flush();
    live = "r2";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    FAILED_RUN_AT = FAILED_AT - 60;
  });

  test("an earlier run's reply streaming below drops the card, whatever the clocks say (D1715)", async () => {
    // The server dated the failed run at 5 000 s and the other run at 4 000 s:
    // earlier, though past the browser's 2 000 s stamp. Not the retry — but its
    // reply lands below the card on screen, and that alone takes it down.
    FAILED_RUN_AT = 5_000;
    let live = "";
    const c = rig(
      {
        live: () => live,
        poll: () => (live ? poll({ done: true, message: "go", turn_started_at: 4_000, text: "Picked it up.", segments: [{ kind: "text" as const, text: "Picked it up." }] }) : poll({ done: true, error: SUBSCRIPTION, turn_started_at: FAILED_RUN_AT })),
      },
      () => ({ turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: 1, size: 1 }, live_run: "" }),
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    live = "r2";
    await c.adoptLiveRun("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    FAILED_RUN_AT = FAILED_AT - 60;
  });

  test("the transcript's own stamp on the failure row anchors the proof, not this window's clock", async () => {
    // This window's clock runs ahead (the card was stamped at 2 000 s) while
    // the transcript dates the failure at 1 000 s and the reply at 1 500 s.
    let resumed = false;
    const c = rig(
      {},
      () =>
        resumed
          ? {
              turns: [
                { role: "user" as const, text: "go", uuid: "u1" },
                { role: "error" as const, text: SUBSCRIPTION, at: 1_000 },
                { role: "assistant" as const, text: "Picked it up.", at: 1_500 },
              ],
              transcript: { path: "/p", mtime: 1, size: 1 },
            }
          : { turns: [], transcript: null },
    );
    await c.sendMessage("go");
    await flush();
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
  });

  test("a reply the screen did not have lands below the card and drops it, whatever its stamp (D1715)", async () => {
    // The reply's stamp predates the failure, but the transcript holds no
    // failure row: the screen's tail is now that reply, so the card goes.
    let resumed = false;
    const c = rig({}, () => (resumed ? replied(FAILED_AT - 60) : { turns: [], transcript: null }));
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
  });

  test("a failure row on file at the tail, under an older reply, keeps the card (D1715)", async () => {
    // The card's own row decides alone: still in the trailing warnings, so
    // the card still describes the tail.
    let resumed = false;
    const c = rig({}, () =>
      resumed
        ? {
            turns: [
              ...replied(FAILED_AT - 60).turns,
              { role: "error" as const, text: SUBSCRIPTION, at: FAILED_AT },
            ],
            transcript: { path: "/p", mtime: 1, size: 1 },
          }
        : { turns: [], transcript: null },
    );
    await c.sendMessage("go");
    await flush();
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble?.message).toContain("subscription");
    expect(c.getState().turns.map((t) => t.role)).toEqual(["user", "assistant", "error"]);
  });

  test("a refused send's card goes once a reply lands below it (D1715)", async () => {
    // #3058 left a refused send's card up under a later reply; D1715 holds
    // every warning to the tail, the "Could not send" card included.
    let resumed = false;
    const c = rig(
      {
        start: () => {
          throw new Error("backend unreachable");
        },
      },
      () => (resumed ? replied(FAILED_AT + 60) : { turns: [], transcript: null }),
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble).not.toBeNull();
    resumed = true;
    await c.refreshHistory("s1");
    await flush();
    expect(c.getState().trouble).toBeNull();
    expect(c.getState().turns.some((t) => t.role === "error")).toBe(false);
  });
});

describe("restored and repeated failures", () => {
  test("a restored failure with no stamp of its own still goes once a reply with words follows", async () => {
    // The server stamps a row only when the transcript gives it a time; the
    // row is still the CLI's own end of a run (`runEnd`).
    let polls = 0;
    const c = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(
          action === "history"
            ? {
                turns: [
                  { role: "user" as const, text: "go", uuid: "u1" },
                  { role: "error" as const, text: "API Error: 500 boom" },
                ],
                transcript: { path: "/p", mtime: 1, size: 1 },
                live_run: "wake-1",
              }
            : action === "live_run"
              ? { run_id: "wake-1" }
              : action === "poll"
                ? poll({ text: "Back on it.", message: "", done: ++polls > 2 })
                : {},
        )) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
    });
    await c.openSession("s1");
    await flush();
    const roles = c.getState().turns.map((t) => t.role);
    expect(roles).toContain("assistant");
    expect(roles).not.toContain("error");
  });

  test("the same run hitting the limit again after going on past it reports it again", async () => {
    // r1 stops on the limit; the CLI then wakes on its own under the same run
    // id, replies (the limit retires), and runs into the window once more.
    // The second stop is news: a row and a card, not the first one's silent
    // dedupe.
    let phase = 0;
    let polls = 0;
    let live = "";
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        // `turn_at` past where the page stopped streaming: the host's wake line.
        live_run: () => ({ run_id: live, turn_at: 100 }),
        history: () => ({ turns: [], transcript: null }),
        poll: () =>
          phase === 0
            ? poll({ done: true, error: LIMIT_TEXT, quota: rejected(), out_size: 100 })
            : ++polls <= 2
              ? poll({ text: "Picked it back up.", message: "", out_size: 400 })
              : poll({ text: "Picked it back up.", message: "", out_size: 500, done: true, error: LIMIT_TEXT, quota: rejected() }),
      },
      () => Promise.resolve({ entry: { id: "e" + phase } }),
      () => Promise.resolve({}),
      () => Promise.resolve({ entries: [] }),
    );
    await c.sendMessage("go");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    phase = 1;
    live = "r1";
    await c.adoptLiveRun("s1", { laps: 1, quiet: true });
    await flush();
    const state = c.getState();
    // The first stop's row went with the reply; the second stop has its own.
    // The limit's booking note (`retire: "limit"`) goes with its row (D1707).
    expect(state.turns.map((t) => t.role)).toEqual(["user", "error", "note"]);
    expect(state.trouble?.kind).toBe("limit");
  });
});

// D1715: CHAT WARNINGS LIVE ONLY AT THE TAIL. Anything landing below a red
// row, a failure note or the card takes them down; a send or a Retry does it
// at once. Only a REPLY cancels the limit's comebacks.
describe("warnings live only at the tail (D1715)", () => {
  const roles = (c: ReturnType<typeof make>) => c.getState().turns.map((t) => t.role);
  /** A chat restored from `history()`, with nothing live. */
  const reloaded = (history: () => unknown) =>
    createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: ((action: string) =>
        Promise.resolve(action === "history" ? history() : { run_id: "" })) as unknown as typeof runAgent,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      hasPane: () => true,
    });

  test("dismissWarnings takes rows, notes and the card down; the comeback waits for a reply", async () => {
    let turn = 0;
    const cancelled: string[] = [];
    const c = make(
      {
        start: () => ({ run_id: "r" + ++turn }),
        poll: () =>
          turn === 1 ? poll({ done: true, error: LIMIT_TEXT, quota: rejected() }) : poll({ done: true, text: "Back." }),
      },
      () => Promise.resolve({ entry: { id: "e1" } }),
      (id) => {
        cancelled.push(id);
        return Promise.resolve({});
      },
      () =>
        Promise.resolve({
          entries: [{ id: "e1", session_id: "s1", title: CONTINUE_TITLE, message: CONTINUE_PROMPT, state: "pending" }],
        }),
    );
    await c.sendMessage("go");
    await flush();
    expect(roles(c)).toEqual(["user", "error", "note"]);
    c.dismissWarnings();
    expect(roles(c)).toEqual(["user"]);
    expect(c.getState().trouble).toBeNull();
    await flush();
    // A Retry is not proof the window opened: the comeback stays booked…
    expect(cancelled).toEqual([]);
    // …until a reply lands, which still cancels it with no row or card left.
    await c.sendMessage("go on");
    await flush();
    await flush();
    expect(roles(c)).toEqual(["user", "user", "assistant"]);
    expect(cancelled).toEqual(["e1"]);
  });

  test("a follow-up into a live run takes the warnings down; a stop note and a queued line do not", async () => {
    let polls = 0;
    const c = make(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ text: "working", done: ++polls > 40 }),
        send: () => ({ sent: true }),
      },
      undefined,
      undefined,
      undefined,
      flush,
    );
    const sent = c.sendMessage("go");
    for (let i = 0; i < 5; i++) await flush();
    c.reportTrouble({ kind: "generic", message: "Could not stop the run: boom" });
    c.addNote("Couldn't send that now. It stays queued and runs when the current turn ends.", "◆");
    c.addNote("Stopped.", "⏹");
    // A line waiting in the queue strip has not landed: nothing goes.
    c.postOptimisticUser("later", "queued");
    expect(c.getState().turns.filter((t) => t.role === "error").length).toBe(1);
    expect(c.getState().trouble).not.toBeNull();
    await c.sendFollowUp("and this");
    const state = c.getState();
    expect(state.trouble).toBeNull();
    expect(state.turns.filter((t) => t.role === "error")).toEqual([]);
    expect(state.turns.filter((t): t is NoteTurn => t.role === "note").map((n) => n.text)).toEqual(["Stopped."]);
    await sent;
  });

  test("a refresh keeps the card when nothing new landed, and drops it under a reply the screen lacked", async () => {
    let reply = false;
    const c = reloaded(() => ({
      turns: [
        { role: "user" as const, text: "go", uuid: "u1" },
        ...(reply ? [{ role: "assistant" as const, text: "Answer.", uuid: "a1" }] : []),
      ],
      transcript: { path: "/p", mtime: reply ? 2 : 1, size: 1 },
      live_run: "",
    }));
    await c.openSession("s1");
    await flush();
    // The network dropped the poll and its partial bubble: "send it again".
    c.reportTrouble({ kind: "network", message: "Failed to fetch" });
    await c.refreshHistory("s1");
    expect(c.getState().trouble?.message).toBe("Failed to fetch");
    // The run finished anyway; the transcript has its reply.
    reply = true;
    await c.refreshHistory("s1");
    expect(c.getState().trouble).toBeNull();
    expect(roles(c)).toEqual(["user", "assistant"]);
  });

  test("a reload ending on a per-model limit (no window) keeps its card", async () => {
    const said = "You've hit your Fable limit · resets 3pm. Switch to another model to continue.";
    const c = reloaded(() => ({
      turns: [
        { role: "user" as const, text: "go", uuid: "u1" },
        { role: "error" as const, text: said },
      ],
      transcript: { path: "/p", mtime: 1, size: 1 },
      live_run: "",
    }));
    await c.openSession("s1");
    await flush();
    expect(c.getState().trouble?.kind).toBe("limit");
    expect(c.getState().trouble?.quota).toBeUndefined();
  });

  test("the deleted-task line is a fact, not a warning: dismissWarnings leaves it", async () => {
    const c = reloaded(() => ({ turns: [], transcript: null, deleted: true }));
    await c.openSession("s1");
    await flush();
    expect(c.getState().trouble?.message).toContain("deleted");
    c.dismissWarnings();
    expect(c.getState().trouble?.message).toContain("deleted");
    expect(roles(c)).toEqual(["error"]);
  });
});
