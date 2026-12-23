// The run loop against a FAKE agent.py. Every test here is one of the rules the
// template earned the hard way: whole-turn replay, D687 slicing after a
// follow-up, ownership by the newest loop, card placement, the two poll
// refusals, and a thrown poll that keeps `?run=`.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const {
  PERM_CARD_MAX,
  POLL_MS,
  pollDelay,
  POLL_NETWORK_RETRIES,
  POLL_TIMEOUT_RETRIES,
  SEND_TIMEOUT_PROBES,
  createChatController,
  runEnding,
  stopAllowed,
  trimPermCards,
} = await import("./run-controller");
const { AgentError } = await import("./agent");
const { createMemoryParamsStore } = await import("../params/store");
const { MARKER_VIEW } = await import("./wire");
const { resetFlagsForTests, setPrefsDeadlineForTests } = await import("../feature-flag");

// THE CLAUDE FLAGS ARE PROCESS-WIDE, and this file reads them (`decide` awaits
// `queueFlagReady`). `bun test` runs every suite in one process: a chat or a
// task view mounted by an EARLIER file under a fetch stub that never answers
// leaves the shared prefs read pinned, and the first decide here then sat out
// the whole 8 s gate — "a decide writes back what LANDED on disk" timed out,
// on CI's file order only. Start from "not asked" and give the read a budget
// of one tick: nothing here answers `/api/prefs`, the defaults are what these
// tests assume. (ClaudeChat.boot.test.tsx: "Reset before, not only after".)
beforeAll(() => {
  resetFlagsForTests();
  setPrefsDeadlineForTests(1);
});
// The budget goes back; the flags stay SETTLED (not reset): a later file that
// reads them — run-controller.cards.test.ts guards itself the same way — must
// not be the one to meet an unasked flag over a pinned read.
afterAll(() => {
  setPrefsDeadlineForTests();
});

import type { runAgent } from "./agent";
import type {
  AssistantTurn,
  ChatController,
  NoteTurn,
  StrandedLine,
  UserTurn,
} from "./controller-api";
import type { HistoryResponse, PermissionRow, PollResponse, Segment } from "./types";

// ---- fake agent.py ---------------------------------------------------------

type Handler = (fields: Record<string, unknown>, call: number) => unknown | Promise<unknown>;

interface Recorded {
  action: string;
  fields: Record<string, unknown>;
}

function fakeAgent(handlers: Record<string, Handler>) {
  const calls: Recorded[] = [];
  const counts: Record<string, number> = {};
  const run = ((action: string, fields: Record<string, unknown>) => {
    calls.push({ action, fields });
    const n = (counts[action] = (counts[action] || 0) + 1) - 1;
    const h = handlers[action];
    if (!h) throw new Error("fake agent has no handler for " + action);
    return Promise.resolve(h(fields, n));
  }) as unknown as typeof runAgent;
  return { run, calls, of: (action: string) => calls.filter((c) => c.action === action) };
}

/** A steady-state poll body with only the fields a test cares about set. */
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

const text = (t: string): Segment & { text: string } => ({ kind: "text", text: t });
/** agent.py's narrow early-exit body for a run id it has never heard of. */
const unknownRunPoll = () => ({
  text: "",
  done: true,
  session_id: "",
  error: "unknown run_id",
  permissions: [],
  app_state: [],
  skills: [],
  retry: null,
  retry_total: 0,
  retry_status: 0,
  segments: [],
});
/** The text of a segment the test built, for asserting on a rendered span. */
const bodyOf = (sg: Segment): string => (sg as { text?: string }).text || "";

function makeController(
  handlers: Record<string, Handler>,
  params = createMemoryParamsStore(),
  over: {
    appStateBlock?: () => Promise<string>;
    startFileBlock?: () => string;
    terminalHint?: () => Promise<string>;
    historyCache?: {
      get(file: string, sessionId: string): HistoryResponse | undefined;
      set(file: string, sessionId: string, res: HistoryResponse): void;
    };
  } = {},
) {
  const agent = fakeAgent(handlers);
  const activity: number[] = [];
  /** The stranded TEXTS per stop (what the older assertions read)… */
  const stranded: string[][] = [];
  /** …and the full lines, ids included (Bugbot round 3). */
  const strandedLines: StrandedLine[][] = [];
  /** Every send that reported itself NOT SENT — the road the composer takes its
   *  words and its pictures back on. */
  const returned: { text: string; attachments?: unknown[]; refused?: boolean }[] = [];
  const controller = createChatController({
    ...over,
    file: "/proj/app.py",
    params,
    run: agent.run,
    sleep: () => Promise.resolve(),
    now: () => 1_000,
    // The STAMP clock, separate from the duration clock above (review #9): a
    // bubble's `ts` is a date, and dates do not come off a fake `now`.
    wallClock: () => 1_000,
    model: () => "sonnet",
    effort: () => "high",
    hasPane: () => true,
    onActivity: () => activity.push(1),
    onStranded: (lines) => {
      stranded.push(lines.map((l) => l.text));
      strandedLines.push(lines);
    },
    onSendReturned: (info) => returned.push(info),
  });
  return { controller, agent, params, activity, stranded, strandedLines, returned };
}

const assistants = (c: ChatController) =>
  c.getState().turns.filter((t): t is AssistantTurn => t.role === "assistant");
const users = (c: ChatController) => c.getState().turns.filter((t): t is UserTurn => t.role === "user");
const notes = (c: ChatController) => c.getState().turns.filter((t): t is NoteTurn => t.role === "note");

// ---- the pure rules --------------------------------------------------------

describe("runEnding (T:15871)", () => {
  test("a clean end keeps its text", () => {
    expect(runEnding({ error: "" }, false)).toEqual({ error: "", note: "", keepText: true });
  });
  test("an unasked-for error drops the partial reply and is reported", () => {
    expect(runEnding({ error: "claude exited" }, false)).toEqual({
      error: "claude exited",
      note: "",
      keepText: false,
    });
  });
  test("a stop swallows the kill's error and keeps the work — here and only here", () => {
    expect(runEnding({ error: "claude exited unexpectedly" }, true)).toEqual({
      error: "",
      note: "Stopped.",
      keepText: true,
    });
  });
  test("a stop this page did not press is still a stop (`cancelled`, Akshil 2026-08-21)", () => {
    expect(runEnding({ error: "claude exited", cancelled: true }, false).note).toBe("Stopped.");
  });
  test("the stop that did not land says so", () => {
    expect(runEnding({ error: "" }, true).note).toBe("The turn finished before the stop landed.");
  });
});

describe("stopAllowed (T:15870)", () => {
  test("needs a run, a seat, and no stop already asked for on THIS seat", () => {
    expect(stopAllowed("r1", 3, 0)).toBe(true);
    expect(stopAllowed("r1", 3, 3)).toBe(false);
    expect(stopAllowed(null, 3, 0)).toBe(false);
    expect(stopAllowed("r1", 0, 0)).toBe(false);
    // A session host makes one run_id span a whole chat: seat 4 may be stopped
    // even though seat 3 already was.
    expect(stopAllowed("r1", 4, 3)).toBe(true);
  });
});

// ---- start → poll → done ---------------------------------------------------

describe("start → poll → done", () => {
  test("the run id OUTLIVES the turn, and dies with the CONVERSATION", async () => {
    // THE ADMISSION MUST NEVER BE ANONYMOUS. "hello" → reply → "second" typed
    // straight away came back `Queued · #1 in line · behind a run in this
    // folder`: `runId` is cleared the instant the turn ends, while the host is
    // still tearing the run down and the registry still reads busy, so the
    // queue's admission named neither a run nor (in that window) a session and
    // the server queued the reader behind their own finished turn (Akshil,
    // browser QA 2026-09-12).
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, segments: [text("hello there")], text: "hello there" }),
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("hello");
    // The live id is gone — everything that DRAWS it wants that — and the
    // queue's own name for this chat's run is not.
    expect(controller.getState().runId).toBe(null);
    expect(controller.getState().lastRunId).toBe("r1");

    // …but a run belongs to the chat it ran in, so both roads that replace the
    // visible conversation take it with them.
    await controller.openSession("s-other");
    expect(controller.getState().lastRunId).toBe(null);

    const back = makeController({
      start: () => ({ run_id: "r2" }),
      poll: () => poll({ done: true, segments: [text("hi")], text: "hi" }),
    });
    await back.controller.sendMessage("hello");
    expect(back.controller.getState().lastRunId).toBe("r2");
    back.controller.newChat();
    expect(back.controller.getState().lastRunId).toBe(null);
  });

  test("the run is NAMED THE MOMENT `start` answers, not when the poll goes up", async () => {
    // The window that needs it most is the SHORTEST turn: send, Stop, type
    // again. A stop landing between `start` answering and the first poll frame
    // left `lastRunId` unwritten, so the next admit was anonymous and the
    // server queued the reader's second message behind their own finished run
    // (Akshil, 2026-09-12). The send path writes the id itself now; the poll
    // loop's own write stays, for every run this page ADOPTS rather than starts.
    let atFirstPoll: string | null | undefined;
    let rig!: ReturnType<typeof makeController>;
    rig = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => {
        atFirstPoll = rig.controller.getState().lastRunId;
        return poll({ done: true, segments: [text("hi")], text: "hi" });
      },
      cancel: () => ({ still_queued: [] }),
      history: () => ({ turns: [], transcript: null }),
    });
    await rig.controller.sendMessage("hello");
    expect(atFirstPoll).toBe("r1");
    // …and it is still the answer after a stop, which is the press this exists
    // for: the run is over, the id the admission names is not.
    await rig.controller.stopRun();
    expect(rig.controller.getState().runId).toBe(null);
    expect(rig.controller.getState().lastRunId).toBe("r1");
  });

  test("a fresh chat skips the live-host probe and streams to a finished turn", async () => {
    const { controller, agent, params, activity } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ segments: [text("hel")], text: "hel" })
          : n === 1
            ? poll({ segments: [text("hello there")], text: "hello there" })
            : poll({ done: true, segments: [text("hello there")], text: "hello there" }),
    });
    await controller.sendMessage("hi");

    // No session_id yet ⇒ no `live_host` lookup that could only answer "".
    expect(agent.of("live_host").length).toBe(0);
    const started = agent.of("start")[0].fields;
    expect(started).toMatchObject({
      file: "/proj/app.py",
      message: "hi",
      session_id: "",
      model: "sonnet",
      effort: "high",
      permission_mode: "auto",
      has_pane: "1",
      read_dirs: "[]",
    });
    // The poll rides `file` so the agent can refuse another target's run.
    // `native: "1"`: app-state reads come back as in-stream notices (agent.py `app_reads`).
    // `queue: "0"`: the page says whether the agent should answer `inbox` rows
    // (the project queue's picture of a mid-turn follow-up); off, main's payload.
    expect(agent.of("poll")[0].fields).toEqual({
      run_id: "r1",
      file: "/proj/app.py",
      native: "1",
      queue: "0",
    });

    const s = controller.getState();
    expect(users(controller).map((t) => t.text)).toEqual(["hi"]);
    expect(assistants(controller).length).toBe(1);
    expect(assistants(controller)[0].text).toBe("hello there");
    expect(assistants(controller)[0].streaming).toBe(false);
    expect(s.status).toBe("idle");
    expect(s.working).toBeNull();
    expect(s.trouble).toBeNull();
    // `session_id` from the poll, `run` cleared at the end (T:16245, 16333).
    expect(params.get("session_id")).toBe("s1");
    expect(params.get("run")).toBeUndefined();
    // One stamp at the loop's start, one at its end (T:16238, 16425).
    expect(activity.length).toBe(2);
  });

  test("the bubble a send posts is stamped with WHEN it was sent", async () => {
    // Epoch SECONDS, the same unit a restored turn carries (agent.py
    // `_row_ts`), so the hover clock reads identically before and after a
    // reload. Off the injected WALL clock — `wallClock: () => 1_000` ms — which
    // is its own dep precisely because `now` is the monotonic duration clock
    // and a stamp read off that one lands in 1970 (review #9).
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    await controller.sendMessage("hi");
    expect(users(controller).map((t) => t.ts)).toEqual([1]);
  });

  test("a reply that ends live is stamped with WHEN it ended (the Worked for line's fallback)", async () => {
    // Live delta rows carry no clock, so the page stamps the end itself, in
    // epoch seconds off the wall clock, on every bubble the run settled.
    let ms = 1_000;
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      poll: () => {
        ms = 131_000;
        return poll({ done: true, text: "ok", segments: [text("ok")] });
      },
    });
    const controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => ms,
      wallClock: () => ms,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
    });
    await controller.sendMessage("hi");
    expect(users(controller)[0]!.ts).toBe(1);
    expect(assistants(controller).map((t) => t.endedAt)).toEqual([131]);
    controller.dispose();
  });

  test("a reply a follow-up seam closed keeps its own end stamp, not the run's", async () => {
    // One shared settle stamp would date reply A at the run's end and fold B's
    // work into A's "Worked for" line.
    let ms = 1_000;
    let controller!: ChatController;
    const A = text("Reply A.");
    const B = text("Reply B.");
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("and this");
          return poll({ segments: [A], text: A.text });
        }
        if (n === 1) {
          ms = 50_000; // the poll that sees the seam
          return poll({
            segments: [A, B],
            text: A.text + B.text,
            turn_breaks: [{ segments: 1, text: A.text.length }],
          });
        }
        ms = 131_000; // the settle poll
        return poll({
          done: true,
          segments: [A, B],
          text: A.text + B.text,
          turn_breaks: [{ segments: 1, text: A.text.length }],
        });
      },
    });
    controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => ms,
      wallClock: () => ms,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
    });
    await controller.sendMessage("go");
    expect(assistants(controller).map((t) => t.endedAt)).toEqual([50, 131]);
    controller.dispose();
  });

  test("a reply the cursor stepped past with no seam keeps its own end stamp", async () => {
    // The step is seen only as the payload moving (continuity), never as a
    // seam, so the seam-side stamp never runs for reply A.
    let ms = 1_000;
    let controller!: ChatController;
    const A = text("Markdown was made by John Gruber.");
    const B = text("Done again.");
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [A], text: A.text });
        if (n === 1) {
          await controller.sendFollowUp("do it again");
          return poll({ segments: [], text: "" });
        }
        if (n === 2) {
          ms = 50_000; // the poll the cursor steps on
          return poll({ segments: [B], text: B.text });
        }
        ms = 131_000; // the settle poll
        return poll({ done: true, segments: [B], text: B.text });
      },
    });
    controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => ms,
      wallClock: () => ms,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
    });
    await controller.sendMessage("go");
    expect(assistants(controller).map((t) => t.endedAt)).toEqual([50, 131]);
    controller.dispose();
  });

  test("the stamp is WALL CLOCK — a fake duration clock cannot date a message in 1970", async () => {
    // Review #9. `now` is shared by every elapsed-time reader in the controller
    // and is free to be monotonic (`performance.now`) or fake; reading a DATE
    // off it stamped the bubble 1 Jan 1970 under exactly the injection every
    // other test in this file uses. With no `wallClock` handed in, the default
    // is `Date.now` — so the bubble is dated NOW even though `now()` says 1 s.
    const before = Date.now() / 1000;
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    const controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
    });
    await controller.sendMessage("hi");
    const ts = users(controller)[0]!.ts!;
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Date.now() / 1000 + 1);
    controller.dispose();
  });

  test("an adopted optimistic bubble keeps the time the user pressed send", async () => {
    // The annotation round photographs the pane BEFORE it can call
    // `sendMessage`; the bubble is already up. Re-stamping on adoption would
    // date the message by however long the capture took.
    let ms = 1_000;
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    const controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => ms,
      wallClock: () => ms,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
    });
    const key = controller.postOptimisticUser("hi");
    expect(users(controller).map((t) => t.ts)).toEqual([1]);
    ms = 9_000; // the capture ran
    await controller.sendMessage("hi", { optimisticKey: key });
    expect(users(controller).map((t) => t.ts)).toEqual([1]);
  });

  test("a session already live absorbs the message instead of spawning a second run", async () => {
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller, agent } = makeController(
      {
        live_host: () => ({ run_id: "live-1" }),
        send: () => ({ sent: true as const }),
        poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
        start: () => {
          throw new Error("start must not be called when the host took it");
        },
      },
      params,
    );
    await controller.sendMessage("again");
    expect(agent.of("send")[0].fields).toMatchObject({ run_id: "live-1", message: "again" });
    expect(agent.of("start").length).toBe(0);
    expect(agent.of("poll")[0].fields).toMatchObject({ run_id: "live-1" });
  });

  test("an optimistic bubble, adopted by the send, still gets its reply drawn on the poll", async () => {
    // Browser QA 2026-09-24 saw a plain "say PONG" reply arrive on disk and not
    // on screen. The controller road for it is exactly this — post the row,
    // adopt it in `sendMessage`, poll text + done — and it has to end with ONE
    // user bubble and the assistant's text in the log.
    const { controller } = makeController({
      start: () => ({ run_id: "r1", session_id: "s-pong" }),
      poll: () => poll({ done: true, text: "PONG", segments: [text("PONG")] }),
    });
    const key = controller.postOptimisticUser("say PONG only, nothing else");
    await controller.sendMessage("say PONG only, nothing else", { optimisticKey: key });
    expect(users(controller).map((t) => t.text)).toEqual(["say PONG only, nothing else"]);
    expect(users(controller)[0]!.pending).toBeUndefined();
    expect(assistants(controller).map((t) => t.text)).toEqual(["PONG"]);
    expect(controller.getState().status).toBe("idle");
  });

  test("a queued tag comes off when the real send adopts the row", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    const key = controller.postOptimisticUser("later", "queued");
    expect(users(controller)[0]!.pending).toBe("queued");
    controller.setOptimisticPending(key, "notSent");
    expect(users(controller)[0]!.pending).toBe("notSent");
    await controller.sendMessage("later", { optimisticKey: key });
    expect(users(controller).length).toBe(1);
    expect(users(controller)[0]!.pending).toBeUndefined();
  });

  test("a follow-up with `orStart` opens a fresh turn when no run is live, same bubble", async () => {
    // A line the page parked behind a send drains after that run has already
    // ended. Without the flag this road hands the words back ("no run to attach");
    // with it, the same bubble becomes the opening message of a new turn.
    const { controller, agent, stranded, returned } = makeController({
      start: () => ({ run_id: "r2", session_id: "s2" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    const key = controller.postOptimisticUser("parked line", "queued");
    // The page hears it before the `start` goes, so it can shut its send latch.
    const opened: number[] = [];
    await controller.sendFollowUp("parked line", {
      optimisticKey: key,
      orStart: true,
      onOpensTurn: () => opened.push(agent.of("start").length),
    });
    expect(opened).toEqual([0]);
    expect(agent.of("start")).toHaveLength(1);
    expect(agent.of("start")[0]!.fields).toMatchObject({ message: "parked line" });
    expect(users(controller).map((t) => t.text)).toEqual(["parked line"]);
    expect(users(controller)[0]!.pending).toBeUndefined();
    expect(controller.getState().queued).toEqual([]);
    expect(stranded).toEqual([]);
    expect(returned).toEqual([]);
    // …and without the flag, the old road: handed back, no start.
    const plain = makeController({
      start: () => ({ run_id: "r3" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    await plain.controller.sendFollowUp("alone", {});
    expect(plain.agent.of("start")).toHaveLength(0);
    expect(plain.returned.map((r) => r.text)).toEqual(["alone"]);
  });

  test("two `orStart` follow-ups with no run: the first opens the turn, the second follows it in", async () => {
    // Bugbot 4122227219: both used to take `sendMessage`; the second hit the
    // `sending` gate, was refused, and never went out — the "third message
    // swallowed" this queue exists to end. Now the second waits for the run the
    // first is opening and goes in as a follow-up, in order, one bubble each.
    let openStart!: () => void;
    const held = new Promise<void>((resolve) => {
      openStart = resolve;
    });
    const { controller, agent, returned, stranded } = makeController({
      start: async () => {
        await held;
        return { run_id: "r2", session_id: "s2" };
      },
      send: () => ({ sent: true as const }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    const kA = controller.postOptimisticUser("A", "queued");
    const kB = controller.postOptimisticUser("B", "queued");
    const a = controller.sendFollowUp("A", { optimisticKey: kA, orStart: true });
    const b = controller.sendFollowUp("B", { optimisticKey: kB, orStart: true });
    // Let A reach the held `start` and B reach its wait.
    for (let i = 0; i < 6; i++) await Promise.resolve();
    openStart();
    await Promise.all([a, b]);
    expect(agent.of("start").map((c) => c.fields.message)).toEqual(["A"]);
    expect(agent.of("send").map((c) => c.fields.message)).toEqual(["B"]);
    expect(users(controller).map((t) => t.text)).toEqual(["A", "B"]);
    expect(returned).toEqual([]);
    expect(stranded).toEqual([]);
  });

  test("an `orStart` follow-up behind a SLOW start keeps waiting, then follows it in", async () => {
    // A cold CLI spawn outlasts the old fixed 3 s (15 laps × 200 ms): the
    // second line gave up and came back "no run to attach" while the turn it
    // was waiting for was still coming up. It waits as long as the gate is held.
    let openStart!: () => void;
    const held = new Promise<void>((resolve) => {
      openStart = resolve;
    });
    let laps = 0;
    const agent = fakeAgent({
      start: async () => {
        await held;
        return { run_id: "r2", session_id: "s2" };
      },
      send: () => ({ sent: true as const }),
      // Live until B has been sent into it, so the run cannot end before the
      // waiting line sees it.
      poll: () =>
        agent.of("send").length
          ? poll({ done: true, text: "ok", segments: [text("ok")] })
          : poll({ segments: [text("ok")] }),
    });
    const controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      // Forty sleeps: both lines' first 15-lap waits (30), then ten more of B's
      // alone, past where the old road gave up. The start answers then.
      sleep: () => {
        if (++laps === 40) openStart();
        return Promise.resolve();
      },
      now: () => 1_000,
      wallClock: () => 1_000,
      hasPane: () => true,
    });
    const a = controller.sendFollowUp("A", { orStart: true });
    const b = controller.sendFollowUp("B", { orStart: true });
    await Promise.all([a, b]);
    expect(agent.of("start").map((c) => c.fields.message)).toEqual(["A"]);
    expect(agent.of("send").map((c) => c.fields.message)).toEqual(["B"]);
    expect(controller.getState().trouble).toBeNull();
  });

  test("a dead host, a refusal or a respawn all fall through to `start`", async () => {
    for (const answer of [{ error: "no host" }, { respawn: true as const }, null]) {
      const params = createMemoryParamsStore({ session_id: "s1" });
      const { controller, agent } = makeController(
        {
          live_host: () => ({ run_id: "live-1" }),
          send: () => (answer === null ? Promise.reject(new Error("network")) : answer),
          start: () => ({ run_id: "r2" }),
          poll: () => poll({ done: true }),
        },
        params,
      );
      await controller.sendMessage("again");
      expect(agent.of("start").length).toBe(1);
      expect(agent.of("poll")[0].fields).toMatchObject({ run_id: "r2" });
    }
  });

  // ---- a `send` that timed out (504) MAY STILL LAND -------------------------
  //
  // The server's budget expired but its handler thread keeps running, so the
  // message can reach the live host late. Falling through to `start` with the
  // same message (and the same queue claim) ran it twice.

  const sendTimeout = () => new AgentError({ type: "Timeout", message: "send timed out after 60s" });

  test("a send that 504s into a host STILL LIVE adopts it — no second `start`", async () => {
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller, agent } = makeController(
      {
        live_host: () => ({ run_id: "live-1" }),
        send: () => Promise.reject(sendTimeout()),
        poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
        start: () => {
          throw new Error("start must not be called after a timed-out send");
        },
      },
      params,
    );
    await controller.sendMessage("again", { queueClaim: "q-1" });
    expect(agent.of("start").length).toBe(0);
    // The first probe, then one re-probe that found the host.
    expect(agent.of("live_host").length).toBe(2);
    expect(agent.of("poll")[0].fields).toMatchObject({ run_id: "live-1" });
    expect(controller.getState().trouble).toBeNull();
    expect(users(controller).map((t) => t.text)).toEqual(["again"]);
    expect(assistants(controller).map((t) => t.text)).toEqual(["ok"]);
  });

  test("a send that 504s with NOTHING live after the probes is the Timeout — no `start`", async () => {
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller, agent, returned } = makeController(
      {
        live_host: (_f, n) => (n === 0 ? { run_id: "live-1" } : { run_id: "" }),
        send: () => Promise.reject(sendTimeout()),
        start: () => {
          throw new Error("start must not be called after a timed-out send");
        },
      },
      params,
    );
    await controller.sendMessage("again");
    expect(agent.of("start").length).toBe(0);
    expect(agent.of("live_host").length).toBe(1 + SEND_TIMEOUT_PROBES);
    expect(controller.getState().trouble?.message).toBe("send timed out after 60s");
    // The turn never launched: the bubble goes and the words come back.
    expect(users(controller)).toEqual([]);
    expect(returned).toEqual([{ text: "again", refused: true }]);
  });

  test("a send that throws anything ELSE still falls through to `start`", async () => {
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller, agent } = makeController(
      {
        live_host: () => ({ run_id: "live-1" }),
        send: () => Promise.reject(new AgentError({ type: "RuntimeError", message: "host died" })),
        start: () => ({ run_id: "r2" }),
        poll: () => poll({ done: true }),
      },
      params,
    );
    await controller.sendMessage("again");
    expect(agent.of("start").length).toBe(1);
    expect(agent.of("live_host").length).toBe(1);
    expect(agent.of("poll")[0].fields).toMatchObject({ run_id: "r2" });
  });

  test("a send the server says NEVER RAN (504 `NotRun`) falls through to `start` unprobed", async () => {
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller, agent } = makeController(
      {
        live_host: () => ({ run_id: "live-1" }),
        send: () => Promise.reject(new AgentError({ type: "NotRun", message: "cancelled while queued" })),
        start: () => ({ run_id: "r2" }),
        poll: () => poll({ done: true }),
      },
      params,
    );
    await controller.sendMessage("again", { queueClaim: "q-1" });
    expect(agent.of("live_host").length).toBe(1);
    expect(agent.of("start").length).toBe(1);
    expect(agent.of("start")[0].fields).toMatchObject({ queue_claim: "q-1" });
    expect(agent.of("poll")[0].fields).toMatchObject({ run_id: "r2" });
    expect(controller.getState().trouble).toBeNull();
  });

  // ---- a `start` that timed out (504 `Timeout`) MAY STILL SPAWN (Bugbot #1409)
  //
  // The handler ran and overran its budget, so its host may come up a moment
  // later. Handing the words back let the resend spawn a second host; instead
  // the page asks `live_run` (file alone when the start's session never came
  // back) and adopts what is live.

  const startTimeout = () => new AgentError({ type: "Timeout", message: "start timed out after 60s" });

  test("a fresh chat's start that 504s into a run STILL LIVE adopts it — one `start`", async () => {
    const { controller, agent, returned } = makeController({
      start: () => Promise.reject(startTimeout()),
      live_run: (_f, n) => (n === 0 ? { run_id: "" } : { run_id: "late-1" }),
      poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    await controller.sendMessage("hi");
    expect(agent.of("start").length).toBe(1);
    const probes = agent.of("live_run");
    expect(probes.length).toBeGreaterThanOrEqual(2);
    // No session came back, so the probe asks for the file as a whole.
    expect(probes[0].fields).toMatchObject({ session_id: "" });
    expect(agent.of("poll")[0].fields).toMatchObject({ run_id: "late-1" });
    expect(controller.getState().trouble).toBeNull();
    // The bubble stays; nothing is handed back for a resend.
    expect(users(controller).map((t) => t.text)).toEqual(["hi"]);
    expect(assistants(controller).map((t) => t.text)).toEqual(["ok"]);
    expect(returned).toEqual([]);
  });

  test("a start that 504s with NOTHING live after the probes is the Timeout — one `start`", async () => {
    const { controller, agent, returned } = makeController({
      start: () => Promise.reject(startTimeout()),
      live_run: () => ({ run_id: "" }),
    });
    await controller.sendMessage("hi");
    expect(agent.of("start").length).toBe(1);
    expect(agent.of("live_run").length).toBe(SEND_TIMEOUT_PROBES);
    expect(agent.of("poll").length).toBe(0);
    expect(controller.getState().trouble?.message).toBe("start timed out after 60s");
    expect(users(controller)).toEqual([]);
    expect(returned).toEqual([{ text: "hi", refused: true }]);
  });

  test("a start the server says NEVER RAN (504 `NotRun`) is handed back, unprobed", async () => {
    const { controller, agent, returned } = makeController({
      start: () => Promise.reject(new AgentError({ type: "NotRun", message: "cancelled while queued" })),
      live_run: () => ({ run_id: "someone-else" }),
    });
    await controller.sendMessage("hi");
    expect(agent.of("start").length).toBe(1);
    expect(agent.of("live_run").length).toBe(0);
    expect(agent.of("poll").length).toBe(0);
    expect(controller.getState().trouble?.message).toBe("cancelled while queued");
    expect(users(controller)).toEqual([]);
    expect(returned).toEqual([{ text: "hi", refused: true }]);
  });

  // ---- the draft this send spends (`draft_key`, PR #1118 round 5) ----------
  //
  // A chat with no session has been drafting — and carrying its TASK number —
  // under `new:<file>`, and the number has to follow the session this start
  // mints. Nothing here can tell afterwards WHICH session that was, so the run
  // is tagged with the key on the way out and the server reads it back off
  // `meta.json` (`routers/tasks.py::_settle_new_chats`). The tag rides exactly
  // the sends that create a session, because a run nobody could spend the draft
  // on is a claim on words somebody may still be typing.

  test("a session-less start names the draft it is spending", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("hi");
    // `platform/lib/drafts.chatDraftKey(null, file)` — the chat's own `file`,
    // verbatim and unnormalised, which is the spelling the composer drafts
    // under and the server matches on.
    expect(agent.of("start")[0].fields.draft_key).toBe("new:/proj/app.py");
  });

  test("a start that has a session to resume names no draft", async () => {
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller, agent } = makeController(
      {
        live_host: () => ({ error: "no host" }),
        start: () => ({ run_id: "r2" }),
        poll: () => poll({ done: true }),
      },
      params,
    );
    await controller.sendMessage("again");
    const started = agent.of("start")[0].fields;
    expect(started.session_id).toBe("s1");
    expect("draft_key" in started).toBe(false);
  });

  // ---- the admitted claim (`queue_claim`, Bugbot PR #1194) ------------------
  //
  // `/api/tasks/queue/admit`'s `run: true` answer carries a fresh per-send
  // claim token when the project queue admitted this send (`QueueAdmission.
  // claim`). ClaudeChat reads it off the verdict and hands it down as
  // `SendOptions.queueClaim`; the run loop's job is only to forward it
  // verbatim onto the request the server gate reads it back off.

  test("a send carrying an admitted claim forwards it as `queue_claim`", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("hi", { queueClaim: "tok-1" });
    expect(agent.of("start")[0].fields.queue_claim).toBe("tok-1");
  });

  test("a send with no admitted claim sends no `queue_claim` at all", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("hi");
    expect("queue_claim" in agent.of("start")[0].fields).toBe(false);
  });

  test("`start` refusing rolls the bubble back and reports the failure", async () => {
    const { controller, params } = makeController({
      start: () => ({ error: "(empty message)" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("hi");
    // The USER's bubble is rolled back — the agent never saw the message — and
    // what is left is the failure's own row (T:13698 `addError`).
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["error"]);
    expect(controller.getState().trouble?.message).toBe("(empty message)");
    expect(params.get("run")).toBeUndefined();
  });

  test("one turn at a time: a second send while the first is in flight is dropped", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => (n === 0 ? poll() : poll({ done: true })),
    });
    const first = controller.sendMessage("one");
    await controller.sendMessage("two");
    await first;
    expect(agent.of("start").length).toBe(1);
    expect(users(controller).map((t) => t.text)).toEqual(["one"]);
  });

  test("a wordless send with blocks still goes, and the bubble shows the marker", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true }),
    });
    const block = `<pane-shot>\ncaption\n[{"kind":"pane","view":"/p.png"}]\n</pane-shot>`;
    await controller.sendMessage("", { blocks: [block], readDirs: ["/tmp/shots"] });
    // The MARKER, sigil and all: the bubble's text IS the marker, and the sigil
    // is the only thing telling it apart from a reader who typed those two
    // words (Bugbot, PR #1064). `ui/AttachIcon` draws the word.
    expect(users(controller)[0].text).toBe(MARKER_VIEW);
    expect(users(controller)[0].text).not.toBe("pane screenshot");
    expect(users(controller)[0].raw).toBe(block);
    expect(agent.of("start")[0].fields.read_dirs).toBe('["/tmp/shots"]');
  });

  // ---- every road out of a send says whether it went (Bugbot, PR #1064) -----
  //
  // `ClaudeChat.beginSend` empties the tray and parks the pictures under the
  // `Receipt[]` it hands down here BEFORE the controller runs, and the only way
  // they ever come back is `onSendReturned`. A road that returns silently is a
  // picture the user attached deliberately — a capture of a moment that has
  // passed — gone with no chip, no error and no way to retake it.

  test("a send refused because one is already in flight hands its pictures back", async () => {
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const { controller, agent, returned } = makeController({
      start: async () => {
        await held;
        return { run_id: "r1" };
      },
      poll: () => poll({ done: true }),
    });
    const first = controller.sendMessage("one");
    const shots = [{ kind: "pane" as const, label: "attached", view: "/shots/v.png" }];
    await controller.sendMessage("two", { attachments: shots });
    // Refused, and refused OUT LOUD: the same array the caller handed down, so
    // the map it parked the Attachments under can be unlocked by identity.
    //
    // `refused` is the OTHER half of what the caller owes back. This road turned
    // the message away before `addUser` ever ran, so those words are in no
    // bubble, no queue and no composer (the box cleared on the keystroke): the
    // flag is what tells the caller to put them back rather than let them
    // vanish (Bugbot, PR #1074).
    expect(returned).toEqual([{ text: "two", attachments: shots, refused: true }]);
    release();
    await first;
    expect(agent.of("start").length).toBe(1);
    expect(users(controller).map((t) => t.text)).toEqual(["one"]);
  });

  test("a `start` that failed hands its WORDS back too (`refused`)", async () => {
    // `start` answering `{error}` drops the bubble and leaves an error row that
    // names only the failure — so unless the words go back to the box they are
    // in no bubble, no queue and no composer (Akshil, 2026-11-08: a long prompt
    // lost to `target not found`). No double message: the bubble is gone.
    const { controller, returned } = makeController({ start: () => ({ error: "no session" }) });
    await controller.sendMessage("this one failed");
    expect(returned).toEqual([{ text: "this one failed", refused: true }]);
    expect(users(controller)).toEqual([]);
  });

  test("a send into a DISPOSED controller hands its pictures back", async () => {
    const { controller, agent, returned } = makeController({ start: () => ({ run_id: "r1" }) });
    controller.dispose();
    const shots = [{ kind: "image" as const, label: "attached", view: "/shots/a.png" }];
    await controller.sendMessage("hi", { attachments: shots });
    await controller.sendFollowUp("also this", { attachments: shots });
    expect(agent.calls.length).toBe(0);
    // Both roads, because both refuse before anything is attempted — and on an
    // unmount the hand-back is what releases the blob URLs.
    expect(returned).toEqual([
      { text: "hi", attachments: shots, refused: true },
      { text: "also this", attachments: shots, refused: true },
    ]);
  });

  test("nothing to send at all is a no-op", async () => {
    const { controller, agent } = makeController({ start: () => ({ run_id: "r1" }) });
    await controller.sendMessage("");
    expect(agent.calls.length).toBe(0);
  });

  test("a run whose text arrives only on the poll that ENDS it still renders", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, text: "all at once", segments: [text("all at once")] }),
    });
    await controller.sendMessage("hi");
    expect(assistants(controller).map((t) => t.text)).toEqual(["all at once"]);
  });

  test("the legacy flat-text path survives a `done` poll that carries nothing", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      // No segments at all: the pre-segment path. The final poll's body is empty.
      poll: (_f, n) => (n === 0 ? poll({ text: "streamed" }) : poll({ done: true })),
    });
    await controller.sendMessage("hi");
    expect(assistants(controller).map((t) => t.text)).toEqual(["streamed"]);
  });
});

// ---- follow-ups and D687 slicing ------------------------------------------

describe("follow-ups (T:16024, D687)", () => {
  // QA round 3a, defect 5: the hint existed, was styled and was tested, and no
  // user ever saw it — the entry used to be dropped the instant `send` came back
  // `{sent: true}`, which is the inbox taking the bytes, not the model reading
  // them. Its lifetime is the TURN.
  test("the queued hint survives the send's ack and lives until the run ends", async () => {
    let controller!: ChatController;
    const seen: string[][] = [];
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("and then say goodnight");
          // The send has ALREADY come back `{sent: true}` at this point.
          expect(made.agent.of("send").length).toBe(1);
          seen.push(controller.getState().queued);
          return poll({ segments: [text("still working")] });
        }
        if (n === 1) {
          // …and it is still queued several polls later, because the CLI holds
          // it until the turn in flight finishes.
          seen.push(controller.getState().queued);
          return poll({ segments: [text("still working")] });
        }
        return poll({ done: true, segments: [text("still working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(seen).toEqual([["and then say goodnight"], ["and then say goodnight"]]);
    // The run is over: the CLI drained its queue as part of it.
    expect(controller.getState().queued).toEqual([]);
  });

  // THE LIVE CASE (run 20261104-130202-870854): the CLI emitted command_lifecycle
  // queued, then (after the next tool result) the isReplay user echo and
  // command_lifecycle started for the page's uuid — 3 s after Enter — and the
  // composer still said "1 follow-up is queued" 35 s later. The server reports
  // those uuids as `inbox_taken`; the entry leaves on them, keyed by uuid.
  test("a follow-up the CLI took leaves the queue at once, keyed by its uuid", async () => {
    const UUID = "00ed356b-e46f-4447-8456-58ba48aa6450";
    let controller!: ChatController;
    const seen: { queued: string[]; taken: string[] | undefined }[] = [];
    const snap = () => {
      const st = controller.getState();
      seen.push({ queued: st.queued, taken: st.taken });
    };
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("since worktree is not in main", { clientId: UUID });
          snap();
          return poll({ segments: [text("working")] });
        }
        if (n === 1) {
          // `command_lifecycle queued` only: not taken yet.
          snap();
          return poll({ segments: [text("working")] });
        }
        if (n === 2) {
          // The replay echo + `started` landed.
          return poll({ segments: [text("working")], inbox_taken: [UUID] } as never);
        }
        snap();
        return poll({ done: true, segments: [text("working")], inbox_taken: [UUID] } as never);
      },
    });
    controller = made.controller;
    // The run ends on the poll after the snapshot, so the retirement cannot be
    // the run-end clear.
    await controller.sendMessage("go");
    expect(seen.length).toBe(3);
    expect(seen[0].queued).toEqual(["since worktree is not in main"]);
    expect(seen[1].queued).toEqual(["since worktree is not in main"]);
    // Snapshotted while the run is still live (poll 3, before it answers done).
    expect(seen[2].queued).toEqual([]);
    expect(seen[2].taken).toContain(UUID);
    // The user's bubble is still drawn (it is the transcript's own row now).
    expect(users(controller).some((u) => u.text === "since worktree is not in main")).toBe(true);
  });

  test("two follow-ups are both counted, and identical text does not collapse", async () => {
    let controller!: ChatController;
    let mid: string[] = [];
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("again");
          await controller.sendFollowUp("again");
          mid = controller.getState().queued;
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(mid).toEqual(["again", "again"]);
  });

  // A follow-up `send` that 504s may still land too (`SEND_TIMEOUT_PROBES`):
  // handing the words back would have the reader say them twice.
  const followTimeout = () => new AgentError({ type: "Timeout", message: "send timed out after 60s" });

  test("a follow-up that 504s into a run STILL LIVE keeps its bubble — no hand-back", async () => {
    let controller!: ChatController;
    let mid: string[] = [];
    const made = makeController(
      {
        // The opening send's own probe finds nothing (so it starts r1); the
        // re-probe after the follow-up's 504 finds r1 alive.
        live_host: (_f, n) => (n === 0 ? { run_id: "" } : { run_id: "r1" }),
        start: () => ({ run_id: "r1" }),
        send: () => Promise.reject(followTimeout()),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("and this");
            mid = controller.getState().queued;
            return poll({ segments: [text("working")] });
          }
          return poll({ done: true, segments: [text("working")] });
        },
      },
      createMemoryParamsStore({ session_id: "s1" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("start").length).toBe(1);
    expect(made.returned).toEqual([]);
    expect(mid).toEqual(["and this"]);
    expect(users(controller).map((t) => t.text)).toEqual(["go", "and this"]);
    expect(controller.getState().trouble).toBeNull();
  });

  test("a follow-up that 504s with nothing live is handed back as the Timeout", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        live_host: () => ({ run_id: "" }),
        start: () => ({ run_id: "r1" }),
        send: () => Promise.reject(followTimeout()),
        // Sent once the reply's bubble is up: a bubble opening below the
        // failure would take it down (D1715).
        poll: async (_f, n) => {
          if (n === 1) await controller.sendFollowUp("and this");
          return poll({ done: n > 1, segments: [text("working")] });
        },
      },
      createMemoryParamsStore({ session_id: "s1" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("start").length).toBe(1);
    // The opening probe plus the follow-up's full set of re-probes.
    expect(made.agent.of("live_host").length).toBe(1 + SEND_TIMEOUT_PROBES);
    expect(made.returned).toEqual([{ text: "and this" }]);
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    expect(controller.getState().trouble?.message).toBe("send timed out after 60s");
  });

  test("a follow-up whose send throws anything else is handed back at once, unprobed", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        live_host: () => ({ run_id: "" }),
        start: () => ({ run_id: "r1" }),
        send: () => Promise.reject(new Error("Failed to fetch")),
        // Sent once the reply's bubble is up: a bubble opening below the
        // failure would take it down (D1715).
        poll: async (_f, n) => {
          if (n === 1) await controller.sendFollowUp("and this");
          return poll({ done: n > 1, segments: [text("working")] });
        },
      },
      createMemoryParamsStore({ session_id: "s1" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("live_host").length).toBe(1);
    expect(made.returned).toEqual([{ text: "and this" }]);
    expect(controller.getState().trouble?.message).toBe("Could not send: Failed to fetch");
  });

  test("a follow-up the server says NEVER RAN (`NotRun`) is handed back, unprobed", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        live_host: () => ({ run_id: "" }),
        start: () => ({ run_id: "r1" }),
        send: () => Promise.reject(new AgentError({ type: "NotRun", message: "cancelled while queued" })),
        // Sent once the reply's bubble is up: a bubble opening below the
        // failure would take it down (D1715).
        poll: async (_f, n) => {
          if (n === 1) await controller.sendFollowUp("and this");
          return poll({ done: n > 1, segments: [text("working")] });
        },
      },
      createMemoryParamsStore({ session_id: "s1" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("live_host").length).toBe(1);
    expect(made.returned).toEqual([{ text: "and this" }]);
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    expect(controller.getState().trouble?.message).toBe("Could not send: cancelled while queued");
  });

  test("a follow-up 504 with NO session is handed back — the loop running is no witness", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => Promise.reject(followTimeout()),
      // No session id ever named, so there is nothing to probe about.
      poll: async (_f, n) => {
        if (n === 1) await controller.sendFollowUp("and this");
        return poll({ session_id: "", done: n > 1, segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("live_host").length).toBe(0);
    expect(made.returned).toEqual([{ text: "and this" }]);
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    expect(controller.getState().trouble?.message).toBe("Could not send: send timed out after 60s");
  });

  test("a Stop during a follow-up's 504 re-probe owns the outcome: no Timeout card", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        // The opening send's probe, then the follow-up's re-probes — the first
        // of which is where the reader presses Stop.
        live_host: async (_f, n) => {
          if (n === 1) await controller.stopRun();
          return { run_id: "" };
        },
        start: () => ({ run_id: "r1" }),
        send: () => Promise.reject(followTimeout()),
        cancel: () => ({ cancelled: "r1", still_queued: ["and this"] }),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("and this");
            return poll({ segments: [text("working")] });
          }
          return poll({ done: true, cancelled: true, segments: [text("working")] });
        },
      },
      createMemoryParamsStore({ session_id: "s1" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("cancel").length).toBe(1);
    expect(controller.getState().trouble).toBeNull();
    // Handed back ONCE, by the Stop — not a second time by the probe's end.
    expect(made.stranded).toEqual([["and this"]]);
    expect(made.returned.filter((r) => r.text === "and this").length).toBe(1);
  });

  // QA round 3a, defect 1. Native's `start` body is pinned FIELD FOR FIELD
  // against T:16609-16640, because the permission mode reaching agent.py at all
  // is what the QA could not tell apart from the CLI auto-approving: the pill
  // read `prompt`, the URL read `permission=prompt`, and Bash still ran
  // unprompted. It runs unprompted because `PERMISSION_MODES["prompt"] is None`
  // (agent.py:266) — so agent.py passes NO `--permission-mode` and the CLI falls
  // back to the machine's own `~/.claude/settings.json`, which on the QA box is
  // `permissions.defaultMode: "auto"`. Identical on T. This test is the guard
  // that the payload is not what changes underneath that conclusion.
  test("the `start` body carries T's exact field set, permission_mode included", async () => {
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, segments: [text("hi")] }),
    });
    await made.controller.sendMessage("go");
    const started = made.agent.of("start")[0]!;
    // `draft_key` is the one field T never sent, and it is native's own: this
    // send has no session, so it is the send that CREATES one and it names the
    // `new:<file>` draft whose TASK number has to follow (PR #1118 round 5).
    // Every other field is T's, spelled T's way — bar `backend`, the agent the
    // chat runs on (docs/COPILOT_BACKEND.md D2), which every start names.
    expect(Object.keys(started.fields).sort()).toEqual([
      "backend",
      "draft_key",
      "effort",
      "file",
      "has_pane",
      "message",
      "model",
      "permission_mode",
      "read_dirs",
      "session_id",
    ]);
    // The field name and the value T sends — NOT `permission`, and not the
    // CLI's own spelling of the flag.
    // Absent param = the user's default pref, "auto" until changed.
    expect(started.fields.permission_mode).toBe("auto");
  });

  test("an absent param follows the default pref; the param beats it; junk is the strictest", async () => {
    const { publishDefaultPermission } = await import("../feature-flag");
    try {
      publishDefaultPermission("acceptEdits");
      const a = makeController({ start: () => ({ run_id: "r1" }), poll: () => poll({ done: true }) });
      await a.controller.sendMessage("go");
      expect(a.agent.of("start")[0]!.fields.permission_mode).toBe("acceptEdits");
      const b = makeController(
        { start: () => ({ run_id: "r1" }), poll: () => poll({ done: true }) },
        createMemoryParamsStore({ permission: "plan" }),
      );
      await b.controller.sendMessage("go");
      expect(b.agent.of("start")[0]!.fields.permission_mode).toBe("plan");
      const c = makeController(
        { start: () => ({ run_id: "r1" }), poll: () => poll({ done: true }) },
        createMemoryParamsStore({ permission: "yolo" }),
      );
      await c.controller.sendMessage("go");
      expect(c.agent.of("start")[0]!.fields.permission_mode).toBe("prompt");
    } finally {
      publishDefaultPermission("auto");
    }
  });

  test("changing the pill mid-turn calls set_mode on the live run, with no send", async () => {
    let controller!: ChatController;
    let modeAfter = "";
    const params = createMemoryParamsStore();
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        set_mode: (f) => ({ ok: true, mode: f.permission_mode }),
        poll: async (_f, n) => {
          if (n === 0) {
            params.set({ permission: "acceptEdits" });
            await controller.applyPermission("acceptEdits");
            modeAfter = controller.getState().permissionMode;
            return poll({ segments: [text("working")] });
          }
          return poll({ done: true, segments: [text("working")] });
        },
      },
      params,
    );
    controller = made.controller;
    await controller.sendMessage("go");
    const calls = made.agent.of("set_mode");
    expect(calls.length).toBe(1);
    expect(calls[0]!.fields).toEqual({ run_id: "r1", permission_mode: "acceptEdits" });
    expect(made.agent.of("send").length).toBe(0);
    expect(modeAfter).toBe("acceptEdits");
  });

  test("allowDenied records the grant on the chat, stamps the chip Allowed, and sends the rerun words", async () => {
    const denied = {
      kind: "tool",
      id: "t1",
      name: "Bash",
      input: { command: "git push --force" },
      status: "error",
      output: "refused",
      images: [],
      denied: { reason: "Git Destructive" },
    } as never;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      allow_denied: (f) => ({ allowed: f.tool_use_id, message: "run it again" }),
      poll: () => poll({ done: true, segments: [denied] }),
    });
    await made.controller.sendMessage("go");
    await made.controller.allowDenied("t1");
    expect(made.agent.of("allow_denied")[0]!.fields).toEqual({ session_id: "s1", tool_use_id: "t1" });
    const sent = [...made.agent.of("start"), ...made.agent.of("send")].map((c) => String(c.fields.message));
    expect(sent.some((m) => m.includes("run it again"))).toBe(true);
    const segs = made.controller.getState().turns.flatMap((t) => (t.role === "assistant" ? (t.segments ?? []) : []));
    expect(segs.some((x) => x.kind === "tool" && x.denied?.allowed === true)).toBe(true);
  });

  test("one failed poll of the denied-line risk read is not the end of it", async () => {
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true }),
      denied_risk: (_f, call) => {
        if (call === 0) throw new Error("network blip");
        return { state: "ready", severity: "high", summary: "Force-pushes." };
      },
    });
    await made.controller.sendMessage("go");
    const reads: Array<{ severity: string; failed?: boolean }> = [];
    made.controller.deniedRisk("t1", (r) => reads.push(r));
    for (let i = 0; i < 40 && !reads.some((r) => r.severity); i++) await new Promise((r) => setTimeout(r, 50));
    expect(reads.map((r) => r.failed ?? false)).not.toContain(true);
    expect(reads[reads.length - 1]!.severity).toBe("high");
  });

  test("allowDenied into a live run goes out as a follow-up, and the composer never sees the words", async () => {
    let controller!: ChatController;
    let allowed: Promise<void> | undefined;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      allow_denied: () => ({ allowed: "t1", message: "run it again" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("hi")] });
        if (n === 1) {
          allowed = controller.allowDenied("t1");
          await allowed;
        }
        return poll({ done: true, segments: [text("hi")] });
      },
    });
    controller = made.controller;
    await made.controller.sendMessage("go");
    expect(made.agent.of("send").map((c) => String(c.fields.message))).toEqual([expect.stringContaining("run it again")]);
    expect(made.agent.of("start")).toHaveLength(1);
    expect(made.returned.filter((r) => r.text.includes("run it again"))).toEqual([]);
  });

  test("allowDenied whose retry was refused throws, stamps nothing and leaves the words out of the composer", async () => {
    const denied = {
      kind: "tool", id: "t1", name: "Bash", input: {}, status: "error", output: "", images: [],
      denied: { reason: "X" },
    } as never;
    let starts = 0;
    const made = makeController({
      start: () => (++starts === 1 ? { run_id: "r1" } : { error: "no capacity" }),
      allow_denied: () => ({ allowed: "t1", message: "run it again" }),
      poll: () => poll({ done: true, segments: [denied] }),
    });
    await made.controller.sendMessage("go");
    const seg = () =>
      made.controller.getState().turns.flatMap((t) => (t.role === "assistant" ? (t.segments ?? []) : []));
    await expect(made.controller.allowDenied("t1")).rejects.toThrow("retry could not be sent");
    expect(seg().some((x) => x.kind === "tool" && x.denied?.allowed === true)).toBe(false);
    expect(made.returned.filter((r) => r.text.includes("run it again"))).toEqual([]);
  });

  test.each([
    ["the server answers {error}", () => ({ error: "session ended" })],
    ["the request fails on the network", () => Promise.reject(new Error("network"))],
  ])("allowDenied into a live run throws and stamps nothing when the follow-up fails: %s", async (_n, sendAnswer) => {
    const denied = {
      kind: "tool", id: "t1", name: "Bash", input: {}, status: "error", output: "", images: [],
      denied: { reason: "X" },
    } as never;
    let controller!: ChatController;
    let outcome: Promise<void> | undefined;
    let seen: unknown;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      allow_denied: () => ({ allowed: "t1", message: "run it again" }),
      send: sendAnswer as never,
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [denied] });
        if (n === 1) {
          outcome = controller.allowDenied("t1").then(
            () => undefined,
            (e) => void (seen = e),
          );
          await outcome;
        }
        return poll({ done: true, segments: [denied] });
      },
    });
    controller = made.controller;
    await made.controller.sendMessage("go");
    expect(String((seen as Error)?.message)).toContain("retry could not be sent");
    const segs = made.controller.getState().turns.flatMap((t) => (t.role === "assistant" ? (t.segments ?? []) : []));
    expect(segs.some((x) => x.kind === "tool" && x.denied?.allowed === true)).toBe(false);
    expect(made.returned.filter((r) => r.text.includes("run it again"))).toEqual([]);
  });

  test.each(["the conversation changes", "the controller is disposed"])(
    "allowDenied drops its result when %s while allow_denied is in flight: no send, no Allowed stamp",
    async (what) => {
      const denied = {
        kind: "tool", id: "t1", name: "Bash", input: {}, status: "error", output: "", images: [],
        denied: { reason: "X" },
      } as never;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const made = makeController({
        start: () => ({ run_id: "r1" }),
        allow_denied: async () => {
          await gate;
          return { allowed: "t1", message: "run it again" };
        },
        poll: () => poll({ done: true, segments: [denied] }),
      });
      await made.controller.sendMessage("go");
      const before = made.agent.of("start").length + made.agent.of("send").length;
      const pending = made.controller.allowDenied("t1");
      if (what === "the controller is disposed") made.controller.dispose();
      else await made.controller.openSession("s-other");
      release();
      await pending;
      expect(made.agent.of("start").length + made.agent.of("send").length).toBe(before);
      const segs = made.controller.getState().turns.flatMap((t) => (t.role === "assistant" ? (t.segments ?? []) : []));
      expect(segs.some((x) => x.kind === "tool" && x.denied?.allowed === true)).toBe(false);
    },
  );

  test("allowDenied with no session id has nowhere to allow it", async () => {
    const made = makeController({});
    await expect(made.controller.allowDenied("t1")).rejects.toThrow("No conversation");
    expect(made.agent.of("allow_denied")).toHaveLength(0);
  });

  test("allowDenied surfaces the server's refusal and sends nothing", async () => {
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      allow_denied: () => ({ error: "that call was not refused by auto mode" }),
      poll: () => poll({ done: true, segments: [text("hi")] }),
    });
    await made.controller.sendMessage("go");
    const before = made.agent.of("start").length + made.agent.of("send").length;
    await expect(made.controller.allowDenied("t9")).rejects.toThrow("not refused by auto mode");
    expect(made.agent.of("start").length + made.agent.of("send").length).toBe(before);
  });

  test("set_mode with no live run is a no-op, and a respawn reply leaves the mode alone", async () => {
    const idle = makeController({});
    await idle.controller.applyPermission("auto");
    expect(idle.agent.of("set_mode").length).toBe(0);
    let controller!: ChatController;
    let modeAfter = "";
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      set_mode: () => ({ respawn: true }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.applyPermission("acceptEdits");
          modeAfter = controller.getState().permissionMode;
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, segments: [text("working")] });
      },
    });
    controller = made.controller;
    await made.controller.sendMessage("go");
    expect(made.agent.of("set_mode").length).toBe(1);
    expect(modeAfter).not.toBe("acceptEdits");
  });

  test("the picker's mode rides every follow-up `send` too (T:16128)", async () => {
    let controller!: ChatController;
    const params = createMemoryParamsStore();
    params.set({ permission: "acceptEdits" });
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("more");
            return poll({ segments: [text("working")] });
          }
          return poll({ done: true, segments: [text("working")] });
        },
      },
      params,
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("start")[0]!.fields.permission_mode).toBe("acceptEdits");
    expect(made.agent.of("send")[0]!.fields.permission_mode).toBe("acceptEdits");
  });

  // ── the mid-stream follow-up, as agent.py actually replays it (feedback #9) ──
  //
  // The real sequence, and every step of it is a rule somewhere in agent.py:
  //
  //   1. reply A streams.
  //   2. `send` writes `pending_echo` (the byte offset of `out.jsonl`) and puts
  //      the message in the inbox. `followupSeq` bumps here.
  //   3. FOR AS LONG AS THAT FILE EXISTS `_poll` refuses to call the turn
  //      `done` — it cannot trust a trailing `result` yet. It used to blank
  //      `text`/`segments` for the whole window too, so A's remainder streamed
  //      INVISIBLY and then arrived with B in one burst (R2-1). It now blanks
  //      only when the send was made between turns, where the window's rows are
  //      a reply the page has already settled; a send made MID-REPLY keeps
  //      streaming the reply in flight (the test below this one).
  //   4. The CLI drains the inbox and echoes the follow-up. That poll's window
  //      still opens at A's own start, so it carries A COMPLETE, plus the seam:
  //      `turn_breaks: [{segments, text}]`.
  //   5. Once a `result` closed A, `_read_current_turn` advances the cursor past
  //      the echo, so from the next poll on the payload is reply B ALONE with no
  //      seam in it.
  //
  // The bug: the loop froze the bases at step 2 and guessed the seam there, so
  // A's remainder rendered under the follow-up's bubble and B sliced to nothing
  // ("the reply is cut off and it looks stuck on the queued message"). The seam
  // now comes from step 4's payload, and step 5 is absorbed by the shrink test.
  test("a reply that first shows up already sealed in the done payload still lands", async () => {
    // "say ok" on a brand-new chat: the reply finishes inside one poll lap, so
    // the FIRST payload with a body is the `done` one, and its only seam is the
    // one closing THIS reply. Taken as a reply before the send, it made the
    // whole reply the base and the turn landed empty (shown only after a reload).
    const ok = text("ok");
    const made = makeController({
      start: () => ({ run_id: "r1", session_id: "s-new" }),
      poll: async (_f, n) => {
        if (n < 3) return poll({ segments: [], text: "" });
        return poll({ done: true, segments: [ok], text: ok.text, turn_breaks: [{ segments: 1, text: ok.text.length }] });
      },
    });
    await made.controller.sendMessage("say ok");
    expect(made.controller.getState().turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(assistants(made.controller)[0]!.text).toBe("ok");
  });

  test("a done first payload still skips the replies BEFORE the send", async () => {
    // The reload road: an earlier reply A and this turn's reply B both sealed in
    // the first payload. A is the base; B is this turn's.
    const A = text("Reply A.");
    const B = text("Reply B.");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: async () =>
        poll({
          done: true,
          segments: [A, B],
          text: A.text + B.text,
          turn_breaks: [
            { segments: 1, text: A.text.length },
            { segments: 2, text: A.text.length + B.text.length },
          ],
        }),
    });
    await made.controller.sendMessage("go");
    expect(assistants(made.controller).map((t) => t.text)).toEqual([B.text]);
  });

  test("both replies land in their own bubbles, in the order a reload shows", async () => {
    let controller!: ChatController;
    const A1 = text("Reply A, first half. ");
    const A2 = text("Reply A, second half.");
    const B1 = text("Reply B.");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        // 1 — A streams.
        if (n === 0) return poll({ segments: [A1], text: A1.text });
        // 2 — the follow-up lands.
        if (n === 1) {
          await controller.sendFollowUp("and also this");
          // 3 — `pending_echo` blanks the payload. A's bubble must KEEP what it
          // already has rather than be wiped by an empty poll.
          return poll({ segments: [], text: "" });
        }
        if (n === 2) return poll({ segments: [], text: "" });
        // 4 — the echo landed: A complete, and the seam that says so.
        if (n === 3) {
          return poll({
            segments: [A1, A2],
            text: A1.text + A2.text,
            turn_breaks: [{ segments: 2, text: A1.text.length + A2.text.length }],
          });
        }
        // 5 — the cursor stepped over the seam; the payload is B alone.
        if (n === 4) return poll({ segments: [B1], text: B1.text });
        return poll({ done: true, segments: [B1], text: B1.text });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");

    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    // A is WHOLE — its remainder went into its own bubble, not the follow-up's.
    expect(reply[0]!.text).toBe(A2.text);
    expect((reply[0]!.segments || []).map((sg) => bodyOf(sg))).toEqual([
      A1.text,
      A2.text,
    ]);
    // B is B, and nothing of A leaked into it.
    expect((reply[1]!.segments || []).map((sg) => bodyOf(sg))).toEqual([
      B1.text,
    ]);
    expect(reply[1]!.text).toBe(B1.text);
    // Both settled — the older bubble must not be left with a caret on it.
    expect(reply.map((t) => !!t.streaming)).toEqual([false, false]);
    expect(controller.getState().queued).toEqual([]);
  });

  // R2-1: the same sequence with agent.py streaming THROUGH the window. Step 3
  // is no longer a hole — A's remainder arrives poll by poll, into A's own
  // bubble, and only the seam at step 4 opens B's. What this pins is that the
  // continued payload extends slot 0 instead of being read as a new reply.
  test("A's remainder streams into A's own bubble during the follow-up window", async () => {
    let controller!: ChatController;
    const A1 = text("Reply A, ");
    const A2 = text("Reply A, still going. ");
    const A3 = text("Reply A, still going. Done.");
    const B1 = text("Reply B.");
    /** The assistant bubbles as of each poll, to prove ONE grew. */
    const seen: string[][] = [];
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [A1], text: A1.text });
        if (n === 1) {
          await controller.sendFollowUp("and also this");
          // Still inside the window, and the payload is A GROWING.
          return poll({ segments: [A2], text: A2.text });
        }
        if (n === 2) {
          seen.push(assistants(controller).map((t) => bodyOf((t.segments || [])[0]!)));
          return poll({ segments: [A3], text: A3.text });
        }
        if (n === 3) {
          seen.push(assistants(controller).map((t) => bodyOf((t.segments || [])[0]!)));
          // The echo landed: A closed, so the seam appears and B starts.
          return poll({
            segments: [A3, B1],
            text: A3.text + B1.text,
            turn_breaks: [{ segments: 1, text: A3.text.length }],
          });
        }
        return poll({
          done: true,
          segments: [A3, B1],
          text: A3.text + B1.text,
          turn_breaks: [{ segments: 1, text: A3.text.length }],
        });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");

    // ONE bubble grew across the window — never a second one for the same reply.
    expect(seen).toEqual([[A2.text], [A3.text]]);
    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    expect((reply[0]!.segments || []).map(bodyOf)).toEqual([A3.text]);
    expect((reply[1]!.segments || []).map(bodyOf)).toEqual([B1.text]);
    expect(reply.map((t) => !!t.streaming)).toEqual([false, false]);
  });

  test("the seam splits the FLAT text too, for a turn with no segments at all", async () => {
    // The legacy flat path a pre-segments agent.py still replays: the seam's
    // `text` offset is a string index, and the same split has to happen there.
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ text: "first half" });
        if (n === 1) {
          await controller.sendFollowUp("and also this");
          return poll({ text: "" });
        }
        if (n === 2) {
          return poll({
            text: "first halfsecond half",
            turn_breaks: [{ segments: 0, text: "first halfsecond half".length }],
          });
        }
        if (n === 3) return poll({ text: "answer to the follow-up" });
        return poll({ done: true, text: "answer to the follow-up" });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const reply = assistants(controller);
    expect(reply.map((t) => t.text)).toEqual([
      "first halfsecond half",
      "answer to the follow-up",
    ]);
    expect(reply[1]!.segments).toBeUndefined();
  });

  test("a payload with a seam IN it renders both spans at once", async () => {
    // The other shape of step 4/5: the CLI absorbed the follow-up with no
    // `result` between, so the cursor never advances and ONE payload carries
    // both replies for the rest of the run.
    let controller!: ChatController;
    const A = text("A. ");
    const B = text("B.");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [A], text: A.text });
        if (n === 1) {
          await controller.sendFollowUp("also");
          return poll({ segments: [], text: "" });
        }
        const both = {
          segments: [A, B],
          text: A.text + B.text,
          turn_breaks: [{ segments: 1, text: A.text.length }],
        };
        return poll(n === 2 ? both : { ...both, done: true });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    expect(reply[0]!.text).toBe(A.text);
    expect(reply[1]!.text).toBe(B.text);
    expect(reply[1]!.text).not.toContain("A.");
  });

  // Bugbot PR #1061 (MED). TWO follow-ups absorbed into ONE run. The seam test
  // used to be a boolean, so the FIRST cursor step disarmed it — and the second
  // step commonly reports no seam at all (the newer reply alone in the window,
  // the echo and its `result` both landed between two polls). With the test
  // disarmed that payload read as an ordinary one and went into the PREVIOUS
  // slot, overwriting the reply before it: the middle bubble simply vanished.
  test("a second follow-up in the same run opens its OWN bubble, not the last one's", async () => {
    let controller!: ChatController;
    const A1 = text("Reply A. ");
    const B1 = text("Reply B, first half. ");
    const B2 = text("Reply B, second half.");
    const C1 = text("Reply C.");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        // A streams.
        if (n === 0) return poll({ segments: [A1], text: A1.text });
        // Follow-up 1 lands; `pending_echo` blanks the window.
        if (n === 1) {
          await controller.sendFollowUp("and also this");
          return poll({ segments: [], text: "" });
        }
        // Its echo landed: A complete, plus the seam that opens B.
        if (n === 2) {
          return poll({
            segments: [A1, B1],
            text: A1.text + B1.text,
            turn_breaks: [{ segments: 1, text: A1.text.length }],
          });
        }
        // Follow-up 2 lands while the FIRST seam is still in the window — so
        // two are outstanding at once, which is the case a flag cannot hold.
        if (n === 3) {
          await controller.sendFollowUp("and one more");
          return poll({ segments: [], text: "" });
        }
        // Step one: the cursor carried A's seam out, so the window is B alone,
        // still growing.
        if (n === 4) return poll({ segments: [B1, B2], text: B1.text + B2.text });
        // Step two, and agent.py reports NO seam for it: C alone. The only
        // signal is the shrink, and it counts only while a seam is still owed.
        if (n === 5) return poll({ segments: [C1], text: C1.text });
        return poll({ done: true, segments: [C1], text: C1.text });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");

    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    expect(reply.map((t) => (t.segments || []).map(bodyOf))).toEqual([
      [A1.text],
      [B1.text, B2.text],
      [C1.text],
    ]);
    // B survived: the last reply did not land on top of it.
    expect(reply[2]!.text).toBe(C1.text);
    expect(reply.map((t) => !!t.streaming)).toEqual([false, false, false]);
  });

  // Owner E2E R1, F6 (2026-09-10). "I queued a message, it streamed the response
  // for 1, then the response for 2, and the response for 1 vanished" — with
  // reply 2 sitting ABOVE its own user bubble. Both replies were ONE short text
  // segment, the echo and the `result` landed inside one poll gap, and
  // agent.py reported no seam: seam count 0→0, segment count 1→1, so neither
  // the lost-seam test nor the shrink test fired and reply 2 was written into
  // reply 1's slot. The text is the remaining signal: a window only grows, so
  // a payload that does not start with the last one is a window that moved.
  test("a same-size unseamed step still opens its own bubble (continuity)", async () => {
    let controller!: ChatController;
    const A = text("Markdown was made by John Gruber.");
    const B = text("Done again.");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [A], text: A.text });
        if (n === 1) {
          await controller.sendFollowUp("do it again");
          return poll({ segments: [], text: "" });
        }
        // Echo and A's `result` both landed in the gap: B alone, no seam, same
        // segment count, not shorter.
        if (n === 2) return poll({ segments: [B], text: B.text });
        return poll({ done: true, segments: [B], text: B.text });
      },
    });
    controller = made.controller;
    await controller.sendMessage("who is markdown made by");

    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    expect(reply.map((t) => (t.segments || []).map(bodyOf))).toEqual([[A.text], [B.text]]);
    expect(reply.map((t) => !!t.streaming)).toEqual([false, false]);
  });

  // Bugbot #1099. The continuity read cannot see a follow-up reply that merely
  // EXTENDS the previous one: "OK" then "OK, done" keeps the seam count, the
  // segment count and the prefix. agent.py now reports where the window starts
  // (`window`, the poll cursor); that offset moving is the step itself.
  test("a follow-up reply that extends the previous text still opens its own bubble (window)", async () => {
    let controller!: ChatController;
    const A = text("OK");
    const B = text("OK, done");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [A], text: A.text, window: 0 });
        if (n === 1) {
          await controller.sendFollowUp("do it again");
          return poll({ segments: [], text: "", window: 0 });
        }
        // Echo and A's `result` landed in the gap; the cursor stepped to B.
        if (n === 2) return poll({ segments: [B], text: B.text, window: 480 });
        return poll({ done: true, segments: [B], text: B.text, window: 480 });
      },
    });
    controller = made.controller;
    await controller.sendMessage("say OK");
    const reply = assistants(controller);
    expect(reply.map((t) => (t.segments || []).map(bodyOf))).toEqual([[A.text], [B.text]]);
    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  // ── owner feedback R4-3 ──────────────────────────────────────────────────
  //
  // "Sometimes when I reply, it re-streams the previous message's response, and
  // then shows the new response."
  //
  // THE IDLE-TIME SEND. `_read_current_turn`'s cursor only advances past a turn
  // boundary it has PROVEN, and it never trims what the poll it advances on
  // hands back — so the first non-blank payload after a send into an idle host
  // is the previous reply IN FULL with the new one growing behind it. And
  // `turn_breaks` is empty for that window: a genuine boundary is not an
  // absorbed fold-in, so `_absorbed_turn_breaks` names no seam.
  //
  // A send into a live host starts a FRESH `pollLoop` (`sendMessage`'s live-host
  // road), which has no memory of that reply having landed — so it opened a new
  // bubble, typed reply A into it a second time, and replaced it with reply B
  // when the cursor finally moved. The payload sequence below is that shape.
  test("a follow-up never re-types the turn already on screen (R4-3)", async () => {
    const A = text("Reply A, all of it.");
    const B1 = text("Reply B, first half. ");
    const B2 = text("Reply B, second half.");
    const params = createMemoryParamsStore();
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        live_host: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        poll: (_f, n) => {
          // Turn one: A streams, then ends. The window is [echo q1, A…, result]
          // and the cursor stays at q1 — there is no newer turn to prove yet.
          if (n === 0) return poll({ segments: [A], text: A.text });
          if (n === 1) return poll({ done: true, segments: [A], text: A.text });
          // The send lands while the run is idle, so `pending_echo` blanks the
          // payload for as long as the echo is outstanding.
          if (n === 2) return poll({ segments: [], text: "" });
          // The echo landed. `_read_current_turn` will advance PAST it — but
          // not until the next call: this payload is still the old window, so
          // it carries reply A in full with reply B behind it, and no seam.
          if (n === 3) return poll({ segments: [A, B1], text: A.text + B1.text });
          // The cursor has moved. B alone, still growing.
          if (n === 4) return poll({ segments: [B1, B2], text: B1.text + B2.text });
          return poll({ done: true, segments: [B1, B2], text: B1.text + B2.text });
        },
      },
      params,
    );
    const { controller } = made;
    await controller.sendMessage("go");
    expect(assistants(controller).map((t) => t.text)).toEqual([A.text]);

    // EVERY intermediate state is inspected, because the defect is transient:
    // the bubble showed A, then was replaced by B. A final-state assertion
    // cannot see it at all.
    const seen: string[][] = [];
    const off = controller.subscribe(() => {
      seen.push(assistants(controller).map((t) => (t.segments || []).map(bodyOf).join("")));
    });
    await controller.sendMessage("now say done");
    off();

    // Two replies, in order, and the second is only ever reply B.
    const reply = assistants(controller);
    expect(reply.map((t) => (t.segments || []).map(bodyOf))).toEqual([
      [A.text],
      [B1.text, B2.text],
    ]);
    // …and it never once carried reply A, at any tick.
    const restreamed = seen.filter((frame) => frame.slice(1).some((b) => b.includes(A.text)));
    expect(restreamed).toEqual([]);
    // The first bubble is left exactly as turn one settled it — not rebuilt,
    // not re-typed, not duplicated into a third one.
    expect(reply.length).toBe(2);
    expect(reply.every((t) => !t.streaming)).toBe(true);
  });

  // THE RELOAD ROAD into the same shape. A page that restored its transcript
  // from `_history` and then sends into the still-open host has every earlier
  // turn on screen and no memory of any payload — so `landedWindow` is empty
  // and the window it gets back opens on the previous reply just the same. The
  // FIRST payload's own seams answer it: a span the payload has already closed
  // off ended before this send, because this loop was started BY the send.
  test("a send into a restored session skips the turns already on screen", async () => {
    const A = text("The answer from before the reload.");
    const B = text("The new answer.");
    const params = createMemoryParamsStore({ session_id: "s1" });
    const { controller } = makeController(
      {
        // The restore itself: one user turn and its reply, already on screen.
        history: () => ({
          turns: [
            { role: "user" as const, text: "earlier question", uuid: "u1" },
            { role: "assistant" as const, text: A.text, uuid: "a1" },
          ],
        }),
        live_run: () => ({ run_id: "" }),
        live_host: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        start: () => {
          throw new Error("the live host took it");
        },
        poll: (_f, n) => {
          // `pending_echo` blanks the first lap, then the window opens on the
          // reply that is already on screen with the seam that closed it.
          if (n === 0) return poll({ segments: [], text: "" });
          if (n === 1) {
            return poll({
              segments: [A, B],
              text: A.text + B.text,
              turn_breaks: [{ segments: 1, text: A.text.length }],
            });
          }
          return poll({ done: true, segments: [B], text: B.text });
        },
      },
      params,
    );
    await controller.openSession("s1");
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    await controller.sendMessage("and now this");

    // The restored reply is untouched and unduplicated; the new one is its own
    // bubble under its own message.
    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    expect(reply[0]!.text).toBe(A.text);
    expect(reply[1]!.text).toBe(B.text);
    expect(reply[1]!.text).not.toContain("before the reload");
  });

  // VERIFIED LIVE, on :2019: a mid-stream follow-up drained AFTER the first
  // reply's `result` is a GENUINE turn boundary, not a fold-in — and agent.py
  // used to report no seam for one, on the reasoning that the cursor moves and
  // the shrink test would sort it out a lap later. Two one-segment replies (a
  // counted list, then "ALLDONE") leave `segments.length` at 1 across the
  // step, so nothing shrank, nothing was ever placed, and the answer showed up
  // only on reload. `_absorbed_turn_breaks` reports genuine boundaries now, and
  // this is the client half: the reported seam places it, and the cursor step
  // that follows (a seam LOST) keeps it in the slot it was placed in.
  test("a follow-up drained after the reply's `result` still gets its own bubble", async () => {
    let controller!: ChatController;
    const A = text("1 2 3 4 5");
    const B = text("ALLDONE");
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [A], text: A.text });
        // Typed while A was still streaming, but the CLI reads it only after
        // A's `result` — so there is a `result` between the two echoes and no
        // fold-in anywhere.
        if (n === 1) {
          await controller.sendFollowUp("now say ALLDONE");
          return poll({ segments: [A], text: A.text });
        }
        // The window now spans the boundary, and agent.py names it.
        if (n === 2) {
          return poll({
            segments: [A, B],
            text: A.text + B.text,
            turn_breaks: [{ segments: 1, text: A.text.length }],
          });
        }
        // The cursor stepped over it: B alone, and the SAME segment count as
        // the payload before it — the shrink no length test can see.
        return poll({ done: true, segments: [B], text: B.text });
      },
    });
    controller = made.controller;
    await controller.sendMessage("count to five");

    expect(controller.getState().turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const reply = assistants(controller);
    expect(reply.map((t) => (t.segments || []).map(bodyOf))).toEqual([[A.text], [B.text]]);
    // The answer sits BELOW the message it answers, not on top of the reply
    // before it, and the counted list is still intact.
    expect(reply[0]!.text).toBe(A.text);
  });

  test("an agent.py with no `turn_breaks` keeps one payload as one reply", async () => {
    // The compatibility floor: no seam reported, so nothing is split. One
    // bubble that grows, which is the pre-feedback-#9 rendering minus the
    // guess — never a bubble sliced against an offset nobody sent.
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("one")], text: "one" });
        if (n === 1) {
          await controller.sendFollowUp("also");
          return poll({ segments: [text("one two")], text: "one two" });
        }
        return poll({ done: true, segments: [text("one two")], text: "one two" });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(assistants(controller).map((t) => t.text)).toEqual(["one two"]);
  });

  // ── feedback #10: the follow-up path is `send`, and only `send` ────────────
  test("a follow-up goes out as ONE `send` on the live run — never a cancel or a restart", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("read this mid-reply");
          return poll({ segments: [text("thinking")] });
        }
        return poll({ done: true, segments: [text("thinking")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    // The whole request sequence, pinned: the opening `start`, the follow-up's
    // `send`, and polls. Anything that cancelled or restarted the run would
    // break Surya's mid-response drain — the CLI reads the queued message
    // inside the turn it is already running, which a respawn throws away.
    // The one `history` after the turn is `learnTranscriptMark` (D1715): a
    // chat born in this page asks once for its transcript path — a read, not
    // a cancel or a restart.
    expect(made.agent.calls.filter((c) => c.action !== "poll").map((c) => c.action)).toEqual([
      "start",
      "send",
      "history",
    ]);
    expect(made.agent.of("cancel")).toEqual([]);
    const sent = made.agent.of("send")[0]!.fields;
    // The same field set legacy posts (T:16138-16150), plus `backend` (D2).
    expect(Object.keys(sent).sort()).toEqual([
      "backend",
      "effort",
      "message",
      "model",
      "permission_mode",
      "read_dirs",
      "run_id",
    ]);
    expect(sent.run_id).toBe("r1");
    expect(sent.message).toBe("read this mid-reply");
  });

  test("a follow-up the inbox refused is rolled back — bubble, queue and all", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ error: "no such run" }),
      // Refused once the reply's bubble is up, so the failure is the tail:
      // the rest of the reply streams into that bubble (D1715).
      poll: async (_f, n) => {
        if (n === 1) await controller.sendFollowUp("late");
        return poll({ done: n > 1, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    expect(controller.getState().queued).toEqual([]);
    expect(controller.getState().trouble?.message).toBe(
      "Could not send: the session ended before this reached it.",
    );
    // The counter was NOT bumped, so the reply kept growing in one bubble
    // (Bugbot, PR #996).
    expect(assistants(controller).length).toBe(1);
  });

  test("a follow-up a LIVE session refused says the server's reason, not 'ended'", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ error: "stop in progress — try again in a moment" }),
      poll: async (_f, n) => {
        if (n === 1) await controller.sendFollowUp("late");
        return poll({ done: n > 1, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(controller.getState().queued).toEqual([]);
    expect(controller.getState().trouble?.message).toBe(
      "Could not send: stop in progress — try again in a moment",
    );
  });

  test("`respawn` starts a fresh run and re-points the `run` param", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: (_f, n) => ({ run_id: n === 0 ? "r1" : "r2" }),
      send: () => ({ respawn: true as const }),
      poll: async (f, n) => {
        if (f.run_id === "r1" && n === 0) {
          await controller.sendFollowUp("with a new attachment dir");
          return poll({ done: true, segments: [text("first")] });
        }
        return poll({ done: true, segments: [text("second")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("start").length).toBe(2);
    expect(made.agent.of("start")[1].fields.message).toBe("with a new attachment dir");
  });

  test("a follow-up with no run to attach to reports rather than vanishing", async () => {
    const { controller } = makeController({ send: () => ({ sent: true as const }) });
    await controller.sendFollowUp("nowhere to go");
    expect(controller.getState().trouble?.message).toBe(
      "Could not send: no run to attach this message to.",
    );
    // The failure's own row, and NOTHING else: the follow-up never got a
    // bubble, because there was no run for it to join (T:13698 `addError`
    // appends the row; the user's text is handed back, not logged).
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["error"]);
  });
});

// ---- ownership -------------------------------------------------------------

// ── the status-bar terminal hint rides as a param, never in the wire text ────
describe("terminal hint (which terminal the user means)", () => {
  const HINT = JSON.stringify({ id: "t3", title: "zsh", cwd: "/p" });

  test("start and send carry terminal_hint; the message text and bubble do not", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("and this");
            return poll({ segments: [text("ok")] });
          }
          return poll({ done: true, segments: [text("ok")] });
        },
      },
      createMemoryParamsStore(),
      { terminalHint: () => Promise.resolve(HINT) },
    );
    controller = made.controller;
    await controller.sendMessage("why did it fail");
    expect(made.agent.of("start")[0]!.fields.terminal_hint).toBe(HINT);
    expect(made.agent.of("send")[0]!.fields.terminal_hint).toBe(HINT);
    expect(String(made.agent.of("start")[0]!.fields.message)).toBe("why did it fail");
    expect(users(controller).map((t) => t.text)).toEqual(["why did it fail", "and this"]);
  });

  test("an empty or failing hint sends no terminal_hint param at all", async () => {
    for (const hint of [() => Promise.resolve(""), () => Promise.reject(new Error("down"))]) {
      const made = makeController(
        {
          start: () => ({ run_id: "r1" }),
          poll: () => poll({ done: true, segments: [text("ok")] }),
        },
        createMemoryParamsStore(),
        { terminalHint: hint },
      );
      await made.controller.sendMessage("hi");
      expect("terminal_hint" in made.agent.of("start")[0]!.fields).toBe(false);
    }
  });
});

// ── feedback #30: the app-state PUSH channel ────────────────────────────────
describe("app state rides out with every message (T:16483)", () => {
  const BLOCK = "<live-app-state>\npane: sine.html\n</live-app-state>";

  test("the block is composed into the wire and the bubble carries the receipt", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("and this");
            return poll({ segments: [text("ok")] });
          }
          return poll({ done: true, segments: [text("ok")] });
        },
      },
      createMemoryParamsStore(),
      { appStateBlock: () => Promise.resolve(BLOCK) },
    );
    controller = made.controller;
    await controller.sendMessage("look at my app");

    // OUT ON THE WIRE, on the opening turn AND on the follow-up.
    expect(String(made.agent.of("start")[0]!.fields.message)).toContain(BLOCK);
    expect(String(made.agent.of("send")[0]!.fields.message)).toContain(BLOCK);
    const posted = users(controller);
    // The bubble still shows only what the user typed…
    expect(posted.map((t) => t.text)).toEqual(["look at my app", "and this"]);
    // …with the whole wire on `raw` for "what was sent"…
    expect(posted[0]!.raw).toContain(BLOCK);
    // …and the receipt legacy draws under it.
    expect(posted.map((t) => t.appState)).toEqual([true, true]);
  });

  // A CHAT WITH NO PANE (the workspace's panel; Akshil, 2026-11-29): the
  // opening turn names the file it was opened on, so the task is filed on that
  // file (a canvas node) and not on its folder (the canvas). Never on a
  // follow-up, and never over a real pane's block.
  test("no pane: the file marker leads the opening turn only", async () => {
    const FILE_BLOCK = '<live-app-state>\nopened on\n{"entry":"/proj/app.py"}\n</live-app-state>';
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("and this");
            return poll({ segments: [text("ok")] });
          }
          return poll({ done: true, segments: [text("ok")] });
        },
      },
      createMemoryParamsStore(),
      { appStateBlock: () => Promise.resolve(""), startFileBlock: () => FILE_BLOCK },
    );
    controller = made.controller;
    await controller.sendMessage("fix this node");
    expect(String(made.agent.of("start")[0]!.fields.message).startsWith(FILE_BLOCK)).toBe(true);
    expect(String(made.agent.of("send")[0]!.fields.message)).not.toContain("live-app-state");
    expect(users(controller).map((t) => t.text)).toEqual(["fix this node", "and this"]);
  });

  test("a pane's own block wins over the file marker", async () => {
    const made = makeController(
      { start: () => ({ run_id: "r1" }), poll: () => poll({ done: true, segments: [text("ok")] }) },
      createMemoryParamsStore(),
      { appStateBlock: () => Promise.resolve(BLOCK), startFileBlock: () => "<live-app-state>x</live-app-state>" },
    );
    await made.controller.sendMessage("hi");
    const msg = String(made.agent.of("start")[0]!.fields.message);
    expect(msg).toContain(BLOCK);
    expect(msg).not.toContain("<live-app-state>x");
  });

  test("the state leads the tray's pictures on BOTH send roads (§D order)", async () => {
    // The wire is state → pane-shot → annotations → text. `[...blocks, live]`
    // appended the controller's own block AFTER the tray's `<pane-shot>`, which
    // is §D backwards and exactly what `composeBlocks` exists to decide
    // (Bugbot, PR #1064).
    const SHOTS = "<pane-shot>\n[]\n</pane-shot>";
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        send: () => ({ sent: true as const }),
        poll: async (_f, n) => {
          if (n === 0) {
            await controller.sendFollowUp("and this", { blocks: [SHOTS] });
            return poll({ segments: [text("ok")] });
          }
          return poll({ done: true, segments: [text("ok")] });
        },
      },
      createMemoryParamsStore(),
      { appStateBlock: () => Promise.resolve(BLOCK) },
    );
    controller = made.controller;
    await controller.sendMessage("look at my app", { blocks: [SHOTS] });

    const roads: [string, string][] = [
      [String(made.agent.of("start")[0]!.fields.message), "look at my app"],
      [String(made.agent.of("send")[0]!.fields.message), "and this"],
    ];
    for (const [wire, typed] of roads) {
      expect(wire).toContain(BLOCK);
      expect(wire).toContain(SHOTS);
      expect(wire.indexOf(BLOCK)).toBeLessThan(wire.indexOf(SHOTS));
      // And the typed words stay LAST, after everything the page prepended.
      expect(wire.indexOf(SHOTS)).toBeLessThan(wire.indexOf(typed));
    }
  });

  test("nothing to say ⇒ no block, no receipt, and the message is unchanged", async () => {
    // A chat with no pane, or a pane the watcher has learned nothing from:
    // `blockForSend` answers "" and this path must add neither markers nor a
    // caption claiming context the agent never got.
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, segments: [text("ok")] }),
      },
      createMemoryParamsStore(),
      { appStateBlock: () => Promise.resolve("") },
    );
    await made.controller.sendMessage("plain");
    expect(made.agent.of("start")[0]!.fields.message).toBe("plain");
    expect(users(made.controller)[0]!.appState).toBeUndefined();
  });

  test("a failed snapshot never costs the message", async () => {
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, segments: [text("ok")] }),
      },
      createMemoryParamsStore(),
      { appStateBlock: () => Promise.reject(new Error("offload failed")) },
    );
    await made.controller.sendMessage("still goes");
    expect(made.agent.of("start")[0]!.fields.message).toBe("still goes");
    expect(made.controller.getState().trouble).toBeNull();
  });
});

// ── feedback #25: cards come from the SESSION, not only from `run=` ─────────
describe("live-run adoption on openSession (T:17506)", () => {
  const permRowFor = (id: string): PermissionRow => ({
    id,
    tool: "Bash",
    input: { command: "ls" },
    created_at: 0,
    decision: "",
    scope: "",
    mode: "",
    answers: {},
  });

  test("a session opened with no `run` adopts its live turn, and its card arrives", async () => {
    // The reported shape: a folder → chat with only `session_id`, a run
    // mid-flight blocked on a permission. Nothing was polling, so the chip said
    // "waiting for approval" and no card ever came.
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: () => ({ run_id: "r9" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ permissions: [permRowFor("p1")], segments: [text("working")] })
          : poll({ done: true, permissions: [permRowFor("p1")], segments: [text("working")] }),
    });
    await made.controller.openSession("s-abc");
    // openSession does not wait on the watch, so drain it.
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.agent.of("live_run")[0]!.fields.session_id).toBe("s-abc");
    expect(made.controller.getState().permissions.map((p) => p.id)).toEqual(["p1"]);
  });

  test("a session with nothing running is left exactly as it restored", async () => {
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: () => ({ run_id: "" }),
      poll: () => poll({ done: true }),
    });
    await made.controller.openSession("s-quiet");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.agent.of("poll")).toEqual([]);
    expect(made.controller.getState().status).toBe("idle");
    // Every lap asked, and none of them invented a run param.
    expect(made.agent.of("live_run").length).toBe(8);
    expect(made.params.get("run") || "").toBe("");
  });

  // ── feedback R2-11/R2-13: the DOUBLE FLASH ────────────────────────────────
  // `historyLoading` goes false the instant the transcript lands, so a task
  // parked on a question painted its prose, scrolled to the bottom, and then
  // took the card a poll later with a second scroll. On a cards-wall tile that
  // jump is the whole tile. `adopting` is the renderer's gate: it stays up
  // across the whole restore-then-adopt window so both paint in one frame.
  test("`adopting` is up from the first frame and comes down at the first poll", async () => {
    /** state.adopting as of each step, in order. */
    const seen: boolean[] = [];
    let controller!: ChatController;
    const made = makeController({
      history: (_f, n) => {
        // The very first frame — before the transcript has even arrived. Only
        // the restore's own call: the run's end asks `history` once more to
        // learn the transcript path (D1715), long after the gate came down.
        if (n === 0) seen.push(controller.getState().adopting);
        return { turns: [], transcript: null };
      },
      live_run: () => {
        // History has landed and `historyLoading` is already false…
        seen.push(controller.getState().historyLoading);
        seen.push(controller.getState().adopting);
        return { run_id: "r9" };
      },
      poll: (_f, n) =>
        n === 0
          ? poll({ permissions: [permRowFor("p1")], segments: [text("working")] })
          : poll({ done: true, permissions: [permRowFor("p1")], segments: [text("working")] }),
    });
    controller = made.controller;
    await controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    // first frame adopting, historyLoading already false, still adopting
    expect(seen).toEqual([true, false, true]);
    // The poll that carried the card also settled the gate.
    expect(controller.getState().adopting).toBe(false);
    expect(controller.getState().permissions.map((p) => p.id)).toEqual(["p1"]);
  });

  test("`adopting` comes down on the FIRST answer with nothing live", async () => {
    // Not after the laps run out: waiting them out would hide a reopened idle
    // conversation for ~3 s. The later laps are for a run that starts after
    // the paint, which no first paint should be held for.
    let afterFirst = true;
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: (_f, n) => {
        if (n === 1) afterFirst = made.controller.getState().adopting;
        return { run_id: "" };
      },
      poll: () => poll({ done: true }),
    });
    await made.controller.openSession("s-quiet");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(afterFirst).toBe(false);
    expect(made.controller.getState().adopting).toBe(false);
  });

  test("a thrown lookup cannot leave the gate up forever", async () => {
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: () => {
        throw new Error("agent unreachable");
      },
    });
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.controller.getState().adopting).toBe(false);
  });

  test("a `run` already on the URL leaves the adoption to resumeRun", async () => {
    const params = createMemoryParamsStore();
    params.set({ run: "r-from-url" });
    const made = makeController(
      { history: () => ({ turns: [], transcript: null }) },
      params,
    );
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.agent.of("live_run")).toEqual([]);
  });

  test("a failed lookup ends the watch rather than retrying into a wiped log", async () => {
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: () => {
        throw new Error("agent unreachable");
      },
    });
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.agent.of("live_run").length).toBe(1);
    expect(made.controller.getState().trouble).toBeNull();
  });
});

describe("ownership: only the NEWEST loop owns the chrome (Bugbot PR #653)", () => {
  test("a superseded loop's own `done` clears neither the param nor the Stop chrome", async () => {
    let controller!: ChatController;
    let releaseFirstPoll: (() => void) | null = null;
    const made = makeController({
      start: (_f, n) => ({ run_id: n === 0 ? "r1" : "r2" }),
      send: () => ({ respawn: true as const }),
      poll: async (f, n) => {
        if (f.run_id === "r1" && n === 0) {
          // Trigger the respawn — which cancels r1 and starts a NEW loop on r2
          // — and only THEN let this (now superseded) poll come back `done`
          // with the kill's error.
          const held = new Promise<void>((r) => {
            releaseFirstPoll = r;
          });
          void controller.sendFollowUp("respawn me").then(() => releaseFirstPoll?.());
          await held;
          return poll({ done: true, error: "claude exited unexpectedly", cancelled: true });
        }
        // r2 stays live for one lap so the newer loop is demonstrably the owner
        // when the older one's `done` lands, then finishes.
        return poll({ done: true, segments: [text("the new turn")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");

    // r2's loop is the one that cleared the param — and it cleared it once.
    expect(made.params.get("run")).toBeUndefined();
    // The superseded loop must NOT have posted its "Stopped." note: the reply
    // on screen belongs to the newer turn.
    expect(notes(controller).length).toBe(0);
    expect(assistants(controller).map((t) => t.text)).toContain("the new turn");
  });

  test("a superseded loop's late `worktree_failed` does not withdraw the newer run's hint", async () => {
    let controller!: ChatController;
    const hint = { path: "/x/wt", branch: "feat/x", via: "bash" as const };
    const made = makeController({
      start: (_f, n) => ({ run_id: n === 0 ? "r1" : "r2" }),
      send: () => ({ respawn: true as const }),
      poll: async (f, n) => {
        if (f.run_id === "r1" && n === 0) {
          const held = new Promise<void>((r) => void controller.sendFollowUp("respawn me").then(() => r()));
          await held;
          // The newer loop has landed the hint by the time this answer arrives.
          await new Promise((r) => setTimeout(r, 20));
          return poll({ done: true, worktree_failed: ["/x/wt"] });
        }
        return poll({ done: true, worktree_hint: hint, segments: [text("new")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    await new Promise((r) => setTimeout(r, 50));
    expect(controller.getState().worktreeHint).toEqual(hint);
  });

  test("newChat retires the loop: it stops writing params and the transcript", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 0) {
          controller.newChat(); // ← the "← Chats" button, live mid-turn
          return poll({ session_id: "s-late", segments: [text("orphaned")] });
        }
        return poll({ done: true });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    // The loop broke on the generation mismatch: no session_id write, no turn.
    expect(made.params.get("session_id")).toBeUndefined();
    expect(controller.getState().turns.length).toBe(0);
    expect(made.agent.of("poll").length).toBe(1);
  });
});

// ---- stop ------------------------------------------------------------------

describe("stop (T:15901)", () => {
  test("a stop swallows the kill's error and posts the ⏹ note once", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      cancel: () => ({ cancelled: "r1", still_queued: ["never delivered"] }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.stopRun();
          return poll({ segments: [text("half a thought")] });
        }
        return poll({
          done: true,
          error: "claude exited unexpectedly",
          segments: [text("half a thought")],
        });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(notes(controller).map((n) => [n.glyph, n.text])).toEqual([["⏹", "Stopped."]]);
    // The work before the kill is real and stays.
    expect(assistants(controller)[0].text).toBe("half a thought");
    expect(controller.getState().trouble).toBeNull();
    // The CLI's own report of what it never delivered goes back to the composer.
    expect(made.stranded).toEqual([["never delivered"]]);
  });

  // R2-12: two messages queued, Stop pressed. agent.py now discards the
  // undrained inbox itself and folds those messages into `still_queued`
  // alongside whatever the CLI's own queue was holding — so BOTH come back and
  // neither is left posted as a bubble the agent never read. Landing matters:
  // these were acked by the inbox, so `!entry.landed` is not the road that
  // saves them; the backend naming them is.
  test("a stop with two messages queued hands both back and un-posts both", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: () => ({ cancelled: "r1", still_queued: ["msg1", "msg2"] }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("msg1");
          await controller.sendFollowUp("msg2");
          // Both acked by the inbox before the stop.
          expect(controller.getState().queued).toEqual(["msg1", "msg2"]);
          await controller.stopRun();
          return poll({ segments: [text("half a thought")] });
        }
        return poll({ done: true, error: "killed", segments: [text("half a thought")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.stranded).toEqual([["msg1", "msg2"]]);
    // Only the opening message is still a user bubble — the two queued rows
    // were never read, so claiming them in the transcript would be a lie.
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    expect(controller.getState().queued).toEqual([]);
  });

  // Bugbot PR #1061 (MED). `still_queued` names WIRE TEXTS, and two follow-ups
  // can carry the same one. Matched through a Set, the second identical entry
  // found its name already consumed, so it was neither handed back nor left
  // standing — its bubble was dropped with the queue and the text was gone.
  test("two IDENTICAL follow-ups the CLI dropped both come back", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: () => ({ cancelled: "r1", still_queued: ["again", "again"] }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("again");
          await controller.sendFollowUp("again");
          // Both acked by the inbox, so `!entry.landed` is not what saves
          // them — the backend naming them twice is.
          expect(controller.getState().queued).toEqual(["again", "again"]);
          await controller.stopRun();
          return poll({ segments: [text("half a thought")] });
        }
        return poll({ done: true, error: "killed", segments: [text("half a thought")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.stranded).toEqual([["again", "again"]]);
    // Neither is left posted as a bubble the agent never read.
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    expect(controller.getState().queued).toEqual([]);
  });

  // The current CLI names a still-queued message by the uuid the page stamped
  // on it, not by its words.
  const stopWithStill = async (still: string[], stillText?: Record<string, string>) => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: () => ({ cancelled: "r1", still_queued: still, ...(stillText ? { still_queued_text: stillText } : {}) }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("say hi", { clientId: "36422243-e3e0-4d9a-bd54-aad6c0de909b" });
          await controller.stopRun();
          return poll({ segments: [text("half a thought")] });
        }
        return poll({ done: true, error: "killed", segments: [text("half a thought")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    return made;
  };

  test("a still_queued uuid naming a queued follow-up hands back its typed text once", async () => {
    const made = await stopWithStill(["36422243-e3e0-4d9a-bd54-aad6c0de909b"]);
    expect(made.strandedLines.length).toBe(1);
    expect(made.strandedLines[0].map((l) => l.text)).toEqual(["say hi"]);
    expect(made.strandedLines[0][0].clientId).toBe("36422243-e3e0-4d9a-bd54-aad6c0de909b");
  });

  test("a uuid name whose words the CLI never saw verbatim still hands back one typed line", async () => {
    // The wire the CLI holds is the composed turn (terminal hint appended), so
    // the words do not match; the entry's id does.
    const id = "36422243-e3e0-4d9a-bd54-aad6c0de909b";
    const made = await stopWithStill([id, "say hi\n\n<terminal-hint>x</terminal-hint>"], { [id]: "say hi" });
    expect(made.stranded[0].filter((t) => t === "say hi")).toEqual(["say hi"]);
    expect(made.stranded[0].some((t) => t === id)).toBe(false);
  });

  test("a leftover uuid with still_queued_text is handed back as those words", async () => {
    const other = "11111111-2222-3333-4444-555555555555";
    const made = await stopWithStill(["36422243-e3e0-4d9a-bd54-aad6c0de909b", other], { [other]: "from elsewhere" });
    expect(made.stranded).toEqual([["say hi", "from elsewhere"]]);
  });

  test("a still_queued uuid with no entry here is dropped, not handed back as a line", async () => {
    const made = await stopWithStill(["36422243-e3e0-4d9a-bd54-aad6c0de909b", "11111111-2222-3333-4444-555555555555"]);
    expect(made.stranded).toEqual([["say hi"]]);
  });

  test("an unmatched plain-text still_queued name is still handed back", async () => {
    const made = await stopWithStill(["from another viewer"]);
    expect(made.stranded).toEqual([["say hi", "from another viewer"]]);
  });

  test("a stop that never reached the backend takes its claim back", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      cancel: () => Promise.reject(new Error("socket closed")),
      // Pressed once the reply's bubble is up: the rest streams into it, so
      // the failure stays the tail (D1715).
      poll: async (_f, n) => {
        if (n === 1) {
          await controller.stopRun();
          // The run is still going, so a SECOND press must be allowed through.
          await controller.stopRun();
        }
        return n < 2 ? poll({ segments: [text("working")] }) : poll({ done: true, segments: [text("finished anyway")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("cancel").length).toBe(2);
    // The real ending is not relabelled as a stop the user never got.
    expect(notes(controller).length).toBe(0);
    expect(controller.getState().trouble?.message).toContain("Could not stop the run");
  });

  test("stopRun with nothing live is a no-op", async () => {
    const { controller, agent } = makeController({ cancel: () => ({ cancelled: "" }) });
    await controller.stopRun();
    expect(agent.calls.length).toBe(0);
  });

  // Owner E2E R1, F7 (2026-09-10), reversing QA round 3a / feedback #11. The
  // CLI answers `{"still_queued": []}` for a follow-up it has drained — and was
  // then seen answering that very message AFTER the interrupt, with no poll
  // loop watching (the live watch called it "Running outside this app…"). So an
  // empty list is not "Claude read it": Stop hands EVERY queued entry back to
  // the box, drops its bubble, and tells agent.py the turn had a queue so the
  // session tree ends with the interrupt. Claude Code's own Esc does the same:
  // the queue returns to the input, editable.
  test("an empty `still_queued` still hands a queued follow-up back (Stop means stop)", async () => {
    let controller!: ChatController;
    const cancels: Record<string, unknown>[] = [];
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: (fields) => {
        cancels.push(fields);
        return { cancelled: "r1", still_queued: [] };
      },
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("working on it")] });
        if (n === 1) {
          await controller.sendFollowUp("Claude already read this");
          expect(users(controller).map((t) => t.text)).toEqual([
            "go",
            "Claude already read this",
          ]);
          expect(controller.getState().queued).toEqual(["Claude already read this"]);
          await controller.stopRun();
          return poll({ segments: [text("working on it")] });
        }
        return poll({
          done: true,
          error: "claude exited unexpectedly",
          segments: [text("working on it")],
        });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    // The words come back to the box…
    expect(made.stranded).toEqual([["Claude already read this"]]);
    // …the bubble goes with them…
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
    // …agent.py was told the turn had a queue…
    expect(cancels[0]?.queued).toBe("1");
    // …and nothing is "queued for this turn" once the turn is over.
    expect(controller.getState().queued).toEqual([]);
    expect(notes(controller).map((n) => n.text)).toEqual(["Stopped."]);
  });

  test("a send still in flight when Stop lands DOES come back — it never landed", async () => {
    // The second road: `send` had not yet answered `{sent: true}`, so the inbox
    // never acknowledged the message and the interrupt is racing that write.
    // "It did not land" is the honest reading, and handing it back is
    // recoverable where losing it is not.
    let controller!: ChatController;
    let releaseSend: () => void = () => {};
    const held = new Promise<void>((r) => {
      releaseSend = r;
    });
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: async () => {
        await held;
        return { sent: true as const };
      },
      cancel: () => ({ cancelled: "r1", still_queued: [] }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("working")] });
        if (n === 1) {
          // Not awaited: the `send` is parked inside it.
          void controller.sendFollowUp("never acknowledged");
          // Let `sendFollowUp` get as far as the held `send`.
          await Promise.resolve();
          await Promise.resolve();
          expect(controller.getState().queued).toEqual(["never acknowledged"]);
          await controller.stopRun();
          releaseSend();
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, error: "claude exited", segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.stranded).toEqual([["never acknowledged"]]);
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
  });

  test("a stranded line names its send id and says whether its pictures already went back", async () => {
    // Bugbot round 3 (PR #1323): the page posts one "not sent" row per send id,
    // so the stop's hand-back has to carry the id — and say when `returnSend`
    // fired for the same entry in this tick — rather than leave the page to
    // match words. Two identical texts are two ids.
    let releaseSend!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      live_host: () => ({ run_id: "r1" }),
      send: async (_f, n) => {
        if (n === 0) return { sent: true as const };
        await held;
        return { sent: true as const };
      },
      cancel: () => ({ cancelled: "r1", still_queued: [] }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("working")] });
        if (n === 1) {
          // One landed ("again", id sA), one unconfirmed ("again", id sB).
          await controller.sendFollowUp("again", { sendId: "sA" });
          void controller.sendFollowUp("again", { sendId: "sB" });
          await Promise.resolve();
          await Promise.resolve();
          await controller.stopRun();
          releaseSend();
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, error: "claude exited", segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.strandedLines).toEqual([
      [
        { text: "again", sendId: "sA" },
        { text: "again", sendId: "sB", returned: true },
      ],
    ]);
    // …and only the unconfirmed one came back through `returnSend`.
    expect(made.returned.map((r) => r.text)).toEqual(["again"]);
  });

  // ── feedback #12: the run ENDS across the follow-up boundary ───────────────
  test("a stop with a queued message still flips the status to idle", async () => {
    // `_send` writes `pending_echo`, and `_poll` clears it only by SEEING the
    // echo — which an interrupt guarantees will never come, while leaving the
    // host alive so the liveness escape never fires either. agent.py's
    // `_cancel` now retires that file on a landed interrupt; this is the
    // near end of the same fix: once `done` arrives the chrome goes, whatever
    // the follow-up did.
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: () => ({ cancelled: "r1", still_queued: [] }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("A. ")], text: "A. " });
        if (n === 1) {
          await controller.sendFollowUp("also");
          await controller.stopRun();
          return poll({ segments: [], text: "" });
        }
        // The interrupt landed and the echo gate is gone, so the turn can end.
        return poll({
          done: true,
          cancelled: true,
          error: "claude exited before completing the reply",
          segments: [text("A. ")],
          text: "A. ",
        });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const state = controller.getState();
    expect(state.status).toBe("idle");
    expect(state.runId).toBeNull();
    expect(state.working).toBeNull();
    expect(state.queued).toEqual([]);
    // The stop's own note, not the kill's error.
    expect(notes(controller).map((n) => n.text)).toEqual(["Stopped."]);
    expect(state.trouble).toBeNull();
    // And no bubble left mid-stream.
    expect(assistants(controller).every((t) => !t.streaming)).toBe(true);
  });

  // Bugbot, PR #1064. `stopRun` handed back the WORDS and dropped the bubble —
  // and the pictures were parked in `ClaudeChat.beginSend`'s `inFlight` map
  // under this send's own `Receipt[]`, reachable only through
  // `onSendReturned`. So they vanished until the POST settled, and were lost
  // outright when it answered `{sent: true}`.
  test("a stop on an in-flight follow-up gives its PICTURES back too", async () => {
    const shots = [{ kind: "image" as const, label: "attached", view: "/shots/a.png" }];
    let controller!: ChatController;
    let releaseSend: () => void = () => {};
    const held = new Promise<void>((r) => {
      releaseSend = r;
    });
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: async () => {
        await held;
        // The worst case: the inbox DID take it, after the stop. The words are
        // handed back on the honest "it did not land" reading, and the pictures
        // ride with them rather than being lost to a map nobody reads.
        return { sent: true as const };
      },
      cancel: () => ({ cancelled: "r1", still_queued: [] }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("working")] });
        if (n === 1) {
          void controller.sendFollowUp("look at this", {
            blocks: ["<pane-shot>\n/shots/a.png\n</pane-shot>"],
            attachments: shots,
          });
          await Promise.resolve();
          await Promise.resolve();
          await controller.stopRun();
          releaseSend();
          // Let the parked `send` settle: `giveBack` must not hand the same
          // pictures back a second time.
          await Promise.resolve();
          await Promise.resolve();
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, error: "claude exited", segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.stranded).toEqual([["look at this"]]);
    // EXACTLY ONE hand-back, carrying the very array `beginSend` keyed by.
    expect(made.returned).toEqual([{ text: "look at this", attachments: shots }]);
    expect(made.returned[0].attachments).toBe(shots);
    // The optimistic bubble went with the strand; only the opening turn stands.
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
  });

  // The other half of the rule: a follow-up the CLI CONFIRMED and then named in
  // `still_queued` owes only its words back — its bytes are already on disk in
  // the agent's hands (`onSendReturned`'s own note).
  test("a LANDED follow-up stranded by a stop hands back words, not pictures", async () => {
    const shots = [{ kind: "image" as const, label: "attached", view: "/shots/a.png" }];
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: () => ({
        cancelled: "r1",
        still_queued: [String(made.agent.of("send")[0]?.fields.message ?? "")],
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("working")] });
        if (n === 1) {
          await controller.sendFollowUp("look at this", { attachments: shots });
          await controller.stopRun();
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, error: "claude exited", segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.stranded).toEqual([["look at this"]]);
    expect(made.returned).toEqual([]);
  });

  test("a still_queued the CLI DOES name hands back the typed text, not the wire form", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      cancel: (_f) => ({
        cancelled: "r1",
        // The wire form is what the CLI would echo back, blocks and all.
        still_queued: [String(made.agent.of("send")[0]?.fields.message ?? "")],
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("working")] });
        if (n === 1) {
          await controller.sendFollowUp("look at this", {
            blocks: ["<live-app-state>\npane: idle\n</live-app-state>"],
          });
          await controller.stopRun();
          return poll({ segments: [text("working")] });
        }
        return poll({ done: true, error: "claude exited", segments: [text("working")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    // The composer gets the words the user owns — never the composed payload,
    // whose app-state block they never typed and cannot edit sensibly.
    expect(made.stranded).toEqual([["look at this"]]);
    expect(users(controller).map((t) => t.text)).toEqual(["go"]);
  });
});

// ---- permission cards ------------------------------------------------------

const permRow = (over: Partial<PermissionRow> = {}): PermissionRow => ({
  id: "p1",
  tool: "Bash",
  input: { command: "rm -rf /" },
  created_at: 0,
  decision: "",
  scope: "",
  mode: "",
  answers: {},
  ...over,
});

describe("Stop settles the open card (D1583)", () => {
  test("a card open on the stopped run reads as stopped, even when no poll brings the deny", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      cancel: () => ({ cancelled: "r1", still_queued: [] }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ permissions: [permRow({ tool: "AskUserQuestion", input: { questions: [] } })] });
        if (n === 1) {
          await controller.stopRun();
          // The poll raced the stop: it still reports the request as open.
          return poll({ done: true, permissions: [permRow({ tool: "AskUserQuestion", input: { questions: [] } })] });
        }
        return poll({ done: true });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const row = controller.getState().permissions[0];
    expect(row.decision).toBe("deny");
    expect(row.reason).toBe("cancelled");
    expect(row.placement).toBe("parked");
    // Nothing is left open, so nothing says "waiting for your answer".
    expect(controller.getState().permissions.filter((p) => !p.decision)).toEqual([]);
    expect(made.agent.of("decide")).toEqual([]);
  });

  test("a card already answered, or another run's, is left as it was", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      cancel: () => ({ cancelled: "r1", still_queued: [] }),
      poll: async (_f, n) => {
        const rows = [permRow({ id: "a", decision: "allow", scope: "once" })];
        if (n === 0) return poll({ permissions: rows });
        if (n === 1) await controller.stopRun();
        return poll({ done: true, permissions: rows });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const row = controller.getState().permissions[0];
    expect(row.decision).toBe("allow");
    expect(row.reason).toBeUndefined();
  });
});

describe("permission cards: pinned open, parked once answered (T:14665-14775)", () => {
  test("an open card is pinned LAST; a resolved one parks into the live turn", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 0) {
          return poll({ segments: [text("about to run something")], permissions: [permRow()] });
        }
        if (n === 1) {
          return poll({
            segments: [text("about to run something")],
            permissions: [permRow({ decision: "allow", scope: "once" })],
          });
        }
        return poll({
          done: true,
          segments: [text("about to run something")],
          permissions: [permRow({ decision: "allow", scope: "once" })],
        });
      },
    });
    const seen: string[] = [];
    const off = controller.subscribe(() => {
      const p = controller.getState().permissions[0];
      if (p) seen.push(String(p.placement));
    });
    await controller.sendMessage("go");
    off();
    expect(seen).toContain("open");
    const row = controller.getState().permissions[0];
    expect(row.placement).toBe("parked");
    // Filed into the turn that was streaming when it was answered.
    expect(row.parkedIn).toBe(assistants(controller)[0].key);
    expect(row.liveMode).toBe("prompt");
  });

  test("a call Ask when risky ran on its own is a note for its chip, never a card", async () => {
    const auto = permRow({
      id: "auto-1",
      tool: "Bash",
      tool_use_id: "toolu_a",
      decision: "allow",
      scope: "once",
      auto: "Auto-approved \u00b7 safe command",
    });
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => (n === 0 ? poll({ permissions: [auto] }) : poll({ done: true, permissions: [auto] })),
    });
    await controller.sendMessage("go");
    const state = controller.getState();
    expect(state.permissions).toEqual([]);
    expect(state.autoApproved).toEqual({ toolu_a: "Auto-approved \u00b7 safe command" });
  });

  test("a late risk assessment republishes the open card", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ permissions: [permRow({ risk_state: "pending", severity: "", risk_summary: "" })] })
          : n === 1
            ? poll({
                permissions: [
                  permRow({ risk_state: "ready", severity: "high", risk_summary: "Deletes everything." }),
                ],
              })
            : poll({ done: true, permissions: [permRow({ decision: "allow", scope: "once" })] }),
    });
    const seen: string[] = [];
    const off = controller.subscribe(() => {
      const p = controller.getState().permissions[0];
      if (p) seen.push(String(p.risk_state));
    });
    await controller.sendMessage("go");
    off();
    expect(seen).toContain("pending");
    expect(seen).toContain("ready");
  });

  test("open cards sort after parked ones, in request order", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () =>
        poll({
          done: true,
          permissions: [
            permRow({ id: "a", decision: "allow" }),
            permRow({ id: "b" }),
            permRow({ id: "c", decision: "deny" }),
            permRow({ id: "d" }),
          ],
        }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().permissions.map((p) => p.id)).toEqual(["a", "c", "b", "d"]);
  });

  test("the CLI's tool_use_id is stamped through as `toolUseId` (#18)", async () => {
    // What files a resolved card back against the exact chip it answered
    // rather than the newest chip of the same tool name.
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () =>
        poll({
          done: true,
          permissions: [{ ...permRow(), tool_use_id: "toolu_42" }],
          segments: [text("done")],
        }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().permissions[0]!.toolUseId).toBe("toolu_42");
  });

  test("a request with no tool_use_id leaves the annotation off entirely", async () => {
    // The name-and-order fallback in the transcript reads the ABSENCE, so an
    // empty string must not be stamped as if it were an id.
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () =>
        poll({ done: true, permissions: [permRow()], segments: [text("done")] }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().permissions[0]!.toolUseId).toBeUndefined();
  });

  test("the replay is idempotent: the same list twice changes nothing", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n < 2 ? poll({ permissions: [permRow()] }) : poll({ done: true, permissions: [permRow()] }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().permissions.length).toBe(1);
  });

  test("a decide writes back what LANDED on disk, and the picker follows", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({
        decided: "p1",
        decision: "allow" as const,
        scope: "once" as const,
        mode: "auto" as const,
        answers: {},
      }),
      poll: async (_f, n) => {
        if (n === 0) {
          const p = poll({ permissions: [permRow()] });
          return p;
        }
        if (n === 1) {
          await controller.decidePermission("p1", "allow", "once", "auto");
          return poll({ permissions: [permRow({ decision: "allow", mode: "auto" })] });
        }
        return poll({ done: true, permissions: [permRow({ decision: "allow", mode: "auto" })] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("decide")[0].fields).toEqual({
      run_id: "r1",
      request_id: "p1",
      decision: "allow",
      scope: "once",
      mode: "auto",
    });
    // "let Claude decide from here" moves the session's permission mode.
    expect(made.params.get("permission")).toBe("auto");
    expect(controller.getState().permissions[0].placement).toBe("parked");
  });

  test("a question's answers go as one string per question, plus `custom`", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({
        decided: "q1",
        decision: "allow" as const,
        scope: "once" as const,
        mode: "" as const,
        answers: { "Which one?": "Blue, Other" },
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ permissions: [permRow({ id: "q1", tool: "AskUserQuestion" })] });
        if (n === 1) {
          await controller.answerQuestion(
            "q1",
            { "Which one?": ["Blue", "teal, actually"] },
            { "Which one?": "teal, actually" },
          );
          return poll({ permissions: [permRow({ id: "q1", decision: "allow" })] });
        }
        return poll({ done: true, permissions: [permRow({ id: "q1", decision: "allow" })] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("decide")[0].fields).toEqual({
      run_id: "r1",
      request_id: "q1",
      decision: "allow",
      scope: "once",
      answers: JSON.stringify({ "Which one?": "Blue, teal, actually" }),
      custom: JSON.stringify({ "Which one?": "teal, actually" }),
    });
  });

  test("approving a plan always moves the picker off \"plan\" (T:14548)", async () => {
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        decide: () => ({
          decided: "pl1",
          decision: "allow" as const,
          scope: "once" as const,
          mode: "" as const,
          answers: {},
        }),
        poll: async (_f, n) => {
          if (n === 0) return poll({ permissions: [permRow({ id: "pl1", tool: "ExitPlanMode" })] });
          await controller.decidePlan("pl1", "allow");
          return poll({ done: true, permissions: [permRow({ id: "pl1", decision: "allow" })] });
        },
      },
      createMemoryParamsStore({ permission: "plan" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.params.get("permission")).toBe("prompt");
    expect(made.agent.of("decide")[0].fields).toMatchObject({ note: "", mode: "" });
  });

  test("\"Keep planning\" carries the note", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({ error: "" }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ permissions: [permRow({ id: "pl1", tool: "ExitPlanMode" })] });
        await controller.decidePlan("pl1", "deny", undefined, "use sqlite instead");
        return poll({ done: true });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("decide")[0].fields).toMatchObject({
      decision: "deny",
      note: "use sqlite instead",
    });
  });

  test("a failed decide brings the card back with the reason on it", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({ error: "request already settled" }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ permissions: [permRow()] });
        await controller.decidePermission("p1", "allow");
        return poll({ done: true, permissions: [permRow()] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const row = controller.getState().permissions[0];
    expect(row.placement).toBe("open");
    expect(row.sendError).toBe("Could not send that: request already settled");
  });

  test("open cards are pinned LAST, as one contiguous block (T:14680)", async () => {
    // Two requests open at once (a sub-agent's card beside the main one), with
    // a third already answered: the answered one keeps its place and the two
    // open ones end the list, in request order.
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        poll({
          done: n > 0,
          permissions: [
            permRow({ id: "p1", decision: "allow" }),
            permRow({ id: "p2" }),
            permRow({ id: "p3" }),
          ],
        }),
    });
    await made.controller.sendMessage("go");
    const rows = made.controller.getState().permissions;
    expect(rows.map((r) => r.id)).toEqual(["p1", "p2", "p3"]);
    expect(rows.map((r) => r.placement)).toEqual(["parked", "open", "open"]);
  });

  test("a card is parked into the turn it was answered in, ONCE, and stays there", async () => {
    // T:14728 `parkResolvedCard`: filed at the live turn's tail, and never
    // dragged to the tail again — "a receipt filed after everything it came
    // before" is the bug the parking exists to fix.
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({
        decided: "p1",
        decision: "allow" as const,
        scope: "once" as const,
        mode: "" as const,
        answers: {},
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("first turn")], permissions: [permRow()] });
        if (n === 1) {
          await controller.decidePermission("p1", "allow");
          return poll({
            segments: [text("first turn")],
            permissions: [permRow({ decision: "allow" })],
          });
        }
        return poll({
          done: true,
          segments: [text("first turn")],
          permissions: [permRow({ decision: "allow" })],
        });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const parkedIn = controller.getState().permissions[0].parkedIn;
    expect(parkedIn).toBeTruthy();
    // A SECOND turn streams, replaying the same resolved request every poll.
    await controller.sendMessage("again");
    expect(controller.getState().permissions[0].parkedIn).toBe(parkedIn);
    // …and the turn it names is still in the transcript, so the card renders in
    // chronological order instead of sliding into whatever is streaming now.
    expect(controller.getState().turns.some((t) => t.key === parkedIn)).toBe(true);
  });

  test("a parked card SURVIVES the run ending (T:14742)", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({
        decided: "p1",
        decision: "deny" as const,
        scope: "once" as const,
        mode: "" as const,
        answers: {},
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ segments: [text("body")], permissions: [permRow()] });
        await controller.decidePermission("p1", "deny");
        return poll({
          done: true,
          segments: [text("body")],
          permissions: [permRow({ decision: "deny" })],
        });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    const state = controller.getState();
    const row = state.permissions[0];
    expect(row).toMatchObject({ decision: "deny", placement: "parked" });
    // The turn it is filed into is no longer STREAMING — which is exactly the
    // state that used to unmount the card and lose the receipt.
    const turn = state.turns.find((t) => t.key === row.parkedIn) as AssistantTurn | undefined;
    expect(turn).toBeDefined();
    expect(turn?.streaming).toBeFalsy();
  });

  test("dismiss DENIES and keeps the card — the receipt is what T leaves behind", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({
        decided: "p1",
        decision: "deny" as const,
        scope: "once" as const,
        mode: "" as const,
        answers: {},
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ permissions: [permRow()] });
        controller.dismissCard("p1");
        await Promise.resolve();
        return poll({ done: true, permissions: [permRow()] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    // The decide first AWAITS the queue flag's read (`queueFlagReady`), which is
    // a rejected fetch and its retry in this harness — a tick, not a poll lap.
    await new Promise((r) => setTimeout(r, 0));
    // T:14118's `dismiss` is a real `deny` POST that RESOLVES the card
    // (T:14126-14140): the tool call was blocked, so "✗ Not answered" is the
    // record of how it was unblocked. Filtering the row out instead lost that,
    // and left a FAILED dismiss with a blocked run and nothing on screen.
    const rows = controller.getState().permissions;
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ id: "p1", decision: "deny", placement: "parked" });
    expect(made.agent.of("decide")[0].fields).toMatchObject({ decision: "deny", scope: "once" });
  });
});

// ---- skills and app_state --------------------------------------------------

describe("skills and app_state rows (T:15771-15837)", () => {
  test("a replayed skill call makes exactly one skills entry and no transcript note", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n < 2
          ? poll({ skills: [{ id: "s-1", skill: "fused-render-authoring" }] })
          : poll({ done: true, skills: [{ id: "s-1", skill: "fused-render-authoring" }] }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().skills).toEqual([{ id: "s-1", skill: "fused-render-authoring" }]);
    // The `◆ skill · name` note turn was removed (chat redesign).
    expect(notes(controller)).toEqual([]);
  });

  test("an unanswered request is surfaced with its poll count, then answered once", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      app_state: () => ({ answered: "a1" }),
      poll: async (_f, n) => {
        const req = [{ id: "a1", reason: "check the console", created_at: 0 }];
        if (n === 0) return poll({ app_state: req });
        if (n === 1) {
          const row = controller.getState().appState[0];
          expect(row.pollsSeen).toBe(1);
          expect(row.waitedOut).toBe(false);
          await controller.answerAppState("a1", '{"url":"/x"}');
          // The claim is on disk now, so the replay must not re-surface it.
          return poll({ app_state: req });
        }
        return poll({ done: true, app_state: [] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("app_state").length).toBe(1);
    expect(made.agent.of("app_state")[0].fields).toEqual({
      run_id: "r1",
      request_id: "a1",
      state: '{"url":"/x"}',
    });
    expect(controller.getState().appState).toEqual([]);
    // The page writes NO line of its own any more: agent.py puts the read in
    // the stream as a notice segment, where it happened (owner E2E R1).
    expect(notes(controller).map((n) => n.text)).toEqual([]);
  });

  test("`waitedOut` flips once the pane has had ~2 s (5 polls) to answer", async () => {
    let seen = false;
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        const req = [{ id: "a1", reason: "", created_at: 0 }];
        if (n > 0 && controller.getState().appState[0]?.waitedOut) seen = true;
        return n < 6 ? poll({ app_state: req }) : poll({ done: true, app_state: [] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(seen).toBe(true);
    expect(made.agent.of("poll").length).toBe(7);
  });

  test("a failed app_state write un-claims the id so the next poll retries", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      app_state: (_f, n) => (n === 0 ? { error: "write failed", retry: true } : { answered: "a1" }),
      poll: async (_f, n) => {
        const req = [{ id: "a1", reason: "", created_at: 0 }];
        if (n === 0) {
          await controller.answerAppState("a1", "{}");
          return poll({ app_state: req });
        }
        if (n === 1) {
          await controller.answerAppState("a1", "{}");
          return poll({ app_state: req });
        }
        return poll({ done: true, app_state: [] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("app_state").length).toBe(2);
    // …and no note from the page, however many attempts it took: the read is
    // agent.py's notice segment now, once, where it happened.
    expect(notes(controller).map((n) => n.text)).toEqual([]);
  });
});

// ---- refusals and throws ---------------------------------------------------

describe("poll refusals and throws", () => {
  test("an unknown run is a trouble card and the stale param goes", async () => {
    const params = createMemoryParamsStore({ run: "r-old" });
    const { controller } = makeController(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => ({
          text: "",
          done: true,
          session_id: "",
          error: "unknown run_id",
          permissions: [],
          app_state: [],
          skills: [],
          retry: null,
          retry_total: 0,
          retry_status: 0,
          segments: [],
        }),
      },
      params,
    );
    await controller.sendMessage("go");
    expect(controller.getState().trouble).toEqual({ kind: "unknown-run", message: "unknown run_id" });
    expect(params.get("run")).toBeUndefined();
    expect(assistants(controller).length).toBe(0);
  });

  test("a run for another target is refused the same way", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => ({
        text: "",
        done: true,
        session_id: "",
        error: "run is for another target",
        permissions: [],
        app_state: [],
        skills: [],
        retry: null,
        retry_total: 0,
        retry_status: 0,
        segments: [],
      }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().trouble?.kind).toBe("unknown-run");
  });

  test("a THROWN poll drops the partial bubble but KEEPS `?run=` (T:16378)", async () => {
    const { controller, params } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ segments: [text("half a sen")] })
          : Promise.reject(new Error("Failed to fetch")),
    });
    await controller.sendMessage("go");
    expect(assistants(controller).length).toBe(0);
    expect(params.get("run")).toBe("r1");
    expect(controller.getState().trouble).toMatchObject({ kind: "network" });
    expect(controller.getState().status).toBe("idle");
  });

  // ---- transient poll failures (504 / network) ------------------------------

  const timeout = () => new AgentError({ type: "Timeout", message: "poll timed out after 20s" });

  test("a 504 poll is ridden out: the next good poll carries the turn on", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ segments: [text("half")], text: "half" })
          : n === 1
            ? Promise.reject(timeout())
            : poll({ done: true, segments: [text("half and whole")], text: "half and whole" }),
    });
    await controller.sendMessage("go");
    expect(agent.of("poll").length).toBe(3);
    expect(controller.getState().trouble).toBeNull();
    expect(assistants(controller).map((t) => t.text)).toEqual(["half and whole"]);
    expect(controller.getState().status).toBe("idle");
  });

  test("a network blip is ridden out the same way, and a good poll resets the count", async () => {
    // Two bursts, each exactly the budget, split by a good poll: the count is
    // CONSECUTIVE failures, so neither burst reaches the card.
    const burst = POLL_NETWORK_RETRIES;
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n >= 1 && n <= burst) return Promise.reject(new Error("Failed to fetch"));
        if (n === burst + 1) return poll({ segments: [text("mid")], text: "mid" });
        if (n >= burst + 2 && n <= 2 * burst + 1) return Promise.reject(new TypeError("Load failed"));
        if (n > 2 * burst + 1) return poll({ done: true, segments: [text("done")], text: "done" });
        return poll({ segments: [text("start")], text: "start" });
      },
    });
    await controller.sendMessage("go");
    expect(controller.getState().trouble).toBeNull();
    expect(assistants(controller).map((t) => t.text)).toEqual(["done"]);
  });

  test("consecutive 504s past the budget surface the trouble card", async () => {
    const { controller, agent, params } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => (n === 0 ? poll({ segments: [text("half")] }) : Promise.reject(timeout())),
    });
    await controller.sendMessage("go");
    // One good poll, the budget's worth of retries, and the one that gives up —
    // then the re-attach keeps asking for the run on its own backoff (D1715),
    // and every one of those fails too.
    expect(agent.of("poll").length).toBeGreaterThanOrEqual(1 + POLL_TIMEOUT_RETRIES + 1);
    expect(controller.getState().trouble?.message).toBe("poll timed out after 20s");
    expect(assistants(controller).length).toBe(0);
    // Same as any thrown poll: `?run=` stays so a reload re-attaches.
    expect(params.get("run")).toBe("r1");
    expect(controller.getState().status).toBe("idle");
  });

  test("a network blip past the budget re-attaches to the SAME run; its reply takes the card down (D1715)", async () => {
    const burst = POLL_NETWORK_RETRIES;
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 0) return poll({ segments: [text("half")], text: "half" });
        if (n <= burst + 1) return Promise.reject(new Error("Failed to fetch"));
        // The network is back: the re-attach's probe, then the run's own end.
        if (n === burst + 2) return poll({ segments: [text("half and")], text: "half and" });
        return poll({ done: true, segments: [text("half and whole")], text: "half and whole" });
      },
    });
    await controller.sendMessage("go");
    expect(controller.getState().trouble).toMatchObject({ kind: "network" });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect(agent.of("poll").every((c) => c.fields.run_id === "r1")).toBe(true);
    expect(controller.getState().trouble).toBeNull();
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(assistants(controller).map((t) => t.text)).toEqual(["half and whole"]);
  });

  test("a run the server no longer knows after the blip keeps the card (D1715)", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 0) return poll({ segments: [text("half")], text: "half" });
        if (n <= POLL_NETWORK_RETRIES + 1) return Promise.reject(new Error("Failed to fetch"));
        return unknownRunPoll();
      },
    });
    await controller.sendMessage("go");
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect(controller.getState().trouble).toMatchObject({ kind: "network" });
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "error"]);
  });

  test("a non-transient throw still draws the card on the first failure", async () => {
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ segments: [text("half")] })
          : Promise.reject(new AgentError({ type: "RuntimeError", message: "agent.py raised" })),
    });
    await controller.sendMessage("go");
    expect(agent.of("poll").length).toBe(2);
    expect(controller.getState().trouble?.message).toBe("agent.py raised");
  });

  test("a SUPERSEDED loop that then fails leaves quietly: no card in the landing", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 0) {
          // The reader goes Back while this poll is in flight, and it fails.
          controller.newChat();
          return Promise.reject(new AgentError({ type: "RuntimeError", message: "agent.py raised" }));
        }
        return poll({ done: true });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("poll").length).toBe(1);
    expect(controller.getState().trouble).toBeNull();
    expect(controller.getState().turns).toEqual([]);
  });

  test("dispose during the retry wait exits cleanly: no card, no further poll", async () => {
    let release!: () => void;
    let waiting!: () => void;
    const parked = new Promise<void>((r) => (waiting = r));
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => (n === 0 ? poll({ segments: [text("half")] }) : Promise.reject(timeout())),
    });
    let sleeps = 0;
    const controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      // The first sleep is the steady lap after poll 0; the second is the
      // retry wait after the 504 — park there until the test disposes.
      sleep: () => {
        if (++sleeps < 2) return Promise.resolve();
        waiting();
        return new Promise<void>((r) => (release = r));
      },
      now: () => 1_000,
      wallClock: () => 1_000,
      hasPane: () => true,
    });
    const sent = controller.sendMessage("go");
    await parked;
    const before = agent.of("poll").length;
    controller.dispose();
    release();
    await sent;
    expect(agent.of("poll").length).toBe(before);
    expect(controller.getState().trouble).toBeNull();
  });

  test("an error the user did not ask for drops the reply and is reported", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ segments: [text("half")] })
          : poll({ done: true, error: "claude exited unexpectedly", segments: [text("half")] }),
    });
    await controller.sendMessage("go");
    expect(assistants(controller).length).toBe(0);
    expect(controller.getState().trouble?.message).toBe("claude exited unexpectedly");
  });
});

// ---- history, resume, newChat ---------------------------------------------

describe("openSession / resumeRun / newChat", () => {
  test("openSession replaces the transcript and notes the watermark", async () => {
    const { controller, params } = makeController({
      history: () => ({
        turns: [
          { role: "user" as const, text: "make it blue", uuid: "u1" },
          { role: "assistant" as const, text: "done", stopped: true as const },
        ],
        transcript: { path: "/t.jsonl", mtime: 5, size: 9 },
      }),
    });
    await controller.openSession("s-42");
    expect(params.get("session_id")).toBe("s-42");
    expect(controller.getState().historyLoading).toBe(false);
    expect(controller.getState().transcript).toEqual({ path: "/t.jsonl", mtime: 5, size: 9 });
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect((controller.getState().turns[1] as AssistantTurn).stopped).toBe(true);
  });

  test("openSession to ANOTHER chat detaches from the live run; the same chat keeps it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { controller, agent } = makeController({
      start: () => ({ run_id: "rB2", session_id: "sB" }),
      history: () => ({ turns: [], transcript: { path: "/t.jsonl", mtime: 1, size: 1 } }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ message: "go", segments: [text("x")], text: "x", session_id: "sA" });
        await gate;
        return poll({ done: true, text: "ok", segments: [text("ok")] });
      },
    });
    const attached = controller.resumeRun("rA");
    for (let i = 0; i < 50 && controller.getState().status !== "running"; i++) await new Promise((r) => setTimeout(r, 0));
    expect(controller.getState().status).toBe("running");
    // Same session: the live run stays attached.
    await controller.openSession("sA");
    expect(controller.getState().status).toBe("running");
    expect(controller.getState().runId).toBe("rA");
    // Another session: detached, so a typed line starts a message, not a send into rA.
    await controller.openSession("sB");
    expect(controller.getState().status).toBe("idle");
    expect(controller.getState().runId).toBeNull();
    release();
    await controller.sendFollowUp("for B", { orStart: true });
    expect(agent.of("send")).toHaveLength(0);
    expect(agent.of("start")).toHaveLength(1);
    await attached;
    controller.dispose();
  });

  test("attaching to a scheduler-started run draws the opener with its inbox uuid and wire text", async () => {
    const wire = '<pane-shot>[{"kind":"image","label":"pic","view":"/shots/p.png"}]</pane-shot>\n\nhello';
    const { controller } = makeController({
      history: () => ({ turns: [], transcript: null }),
      poll: async (_f, n) =>
        n === 0
          ? poll({
              message: wire,
              segments: [text("x")],
              text: "x",
              inbox: [{ id: "i0", text: wire, uuid: "u1" }],
            })
          : poll({ done: true, text: "ok", segments: [text("ok")] }),
    });
    await controller.resumeRun("rA");
    const users = controller.getState().turns.filter((t): t is UserTurn => t.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]!.text).toBe("hello");
    expect(users[0]!.clientId).toBe("u1");
    expect(users[0]!.raw).toBe(wire);
    controller.dispose();
  });

  test("a failed restore leaves an empty log and no trouble card", async () => {
    const { controller } = makeController({ history: () => ({ error: "no such session" }) });
    await controller.openSession("s-42");
    expect(controller.getState().turns).toEqual([]);
    expect(controller.getState().trouble).toBeNull();
    expect(controller.getState().historyLoading).toBe(false);
  });

  test("resumeRun retries a run dir that is not visible yet, then streams it", async () => {
    const { controller, agent } = makeController({
      poll: (_f, n) => {
        if (n < 3) {
          return {
            text: "",
            done: true,
            session_id: "",
            error: "unknown run_id",
            permissions: [],
            app_state: [],
            skills: [],
            retry: null,
            retry_total: 0,
            retry_status: 0,
            segments: [],
          };
        }
        // A `message` is not decoration here: PR4's repair renders the turn T
        // renders — the user line the run was started with, and the assistant
        // rows under it — and T draws NOTHING for a done probe that reports no
        // message at all (T:17836-17849).
        return poll({ done: true, message: "pick it back up", segments: [text("re-attached")] });
      },
    });
    await controller.resumeRun("r-embedded");
    expect(agent.of("poll").length).toBe(4);
    expect(assistants(controller).map((t) => t.text)).toEqual(["re-attached"]);
  });

  test("resumeRun writes off a genuinely stale param", async () => {
    const params = createMemoryParamsStore({ run: "r-dead" });
    const { controller } = makeController(
      {
        poll: () => ({
          text: "",
          done: true,
          session_id: "",
          error: "unknown run_id",
          permissions: [],
          app_state: [],
          skills: [],
          retry: null,
          retry_total: 0,
          retry_status: 0,
          segments: [],
        }),
      },
      params,
    );
    await controller.resumeRun("r-dead");
    expect(params.get("run")).toBeUndefined();
    expect(controller.getState().trouble?.kind).toBe("unknown-run");
  });

  // Bugbot PR #1061 (HIGH). `openSession` raises `adopting` before the first
  // frame, and with a `run` on the URL it hands the LOWERING to `resumeRun`
  // (`adoptLiveRun` is skipped for exactly that reason). Only a live
  // `pollLoop`'s first poll used to clear it — so every road out of `resumeRun`
  // that never reaches the loop left the gate up, and `Transcript` reads the
  // gate as `is-settling`: `visibility: hidden` for the life of the page. A
  // restored conversation, rendered and invisible.
  test("a stale `run=` lowers the adoption gate — the transcript is never left hidden", async () => {
    const params = createMemoryParamsStore({ run: "r-dead" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "make it blue", uuid: "u1" }] }),
        poll: () => unknownRunPoll(),
      },
      params,
    );
    await controller.openSession("s-42");
    // The gate is up and NOTHING but `resumeRun` can bring it down here.
    expect(controller.getState().adopting).toBe(true);
    await controller.resumeRun("r-dead");
    expect(controller.getState().adopting).toBe(false);
    // …and the restored history is still there under the stale-param notice.
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "error"]);
    expect(controller.getState().trouble?.kind).toBe("unknown-run");
  });

  test("a run that FINISHED while the frame was away lowers the gate too", async () => {
    const params = createMemoryParamsStore({ run: "r1" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "hi", uuid: "u1" }] }),
        poll: () => poll({ done: true, segments: [text("finished offscreen")] }),
      },
      params,
    );
    await controller.openSession("s-42");
    expect(controller.getState().adopting).toBe(true);
    await controller.resumeRun("r1");
    expect(controller.getState().adopting).toBe(false);
  });

  // Sina, 2026-11-10 (canvas page): a "Fix with Claude" run id stayed on the
  // page and was handed to every later chat mount. Opening T004 from Recent
  // chats restored T004's transcript, then boot's `resumeRun` polled the dead
  // fix run, whose session is T006's — and `noteSessionId` moved the header,
  // the composer's settings and the URL onto T006 over T004's words.
  test("boot writes off a `run=` whose session is not the one it restored (ownSession)", async () => {
    const params = createMemoryParamsStore({ run: "r-other", session_id: "s-42" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "hi", uuid: "u1" }] }),
        poll: () => poll({ done: true, session_id: "s-other", segments: [text("someone else's reply")] }),
      },
      params,
    );
    await controller.openSession("s-42");
    await controller.resumeRun("r-other", { ownSession: "s-42" });
    // The session on screen is untouched, the stale param is gone, the gate is
    // down and the other run's reply never landed in this transcript.
    expect(controller.getState().sessionId).toBe("s-42");
    expect(params.get("session_id")).toBe("s-42");
    expect(params.get("run")).toBeUndefined();
    expect(controller.getState().adopting).toBe(false);
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user"]);
    expect(controller.getState().trouble).toBeNull();
  });

  test("boot still adopts a `run=` that belongs to the restored session", async () => {
    const params = createMemoryParamsStore({ run: "r1", session_id: "s-42" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "hi", uuid: "u1" }] }),
        poll: () => poll({ done: true, session_id: "s-42", segments: [text("finished offscreen")] }),
      },
      params,
    );
    await controller.openSession("s-42");
    await controller.resumeRun("r1", { ownSession: "s-42" });
    expect(controller.getState().sessionId).toBe("s-42");
    expect(controller.getState().adopting).toBe(false);
  });

  // CodeRabbit, PR #2242. Ownership has TWO spellings: the run's own id and
  // the session it resumed. A backend that mints a new id on resume matches
  // only by the second, and must still be adopted.
  test("boot adopts a `run=` that RESUMED the restored session, whatever id it runs under", async () => {
    const params = createMemoryParamsStore({ run: "r1", session_id: "s-42" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "hi", uuid: "u1" }] }),
        poll: () => poll({ done: true, session_id: "s-new", resumed_from: "s-42", segments: [text("carried on")] }),
      },
      params,
    );
    await controller.openSession("s-42");
    await controller.resumeRun("r1", { ownSession: "s-42" });
    expect(controller.getState().sessionId).toBe("s-new");
    expect(controller.getState().trouble).toBeNull();
  });

  // …and a run that has not NAMED itself yet (a Copilot or Codex run in its
  // first seconds: no minted id) is decided at the probe all the same — it did
  // not resume this session, so it cannot turn out to be it. Waiting for the
  // name let its message into this transcript and its id onto the header.
  test("boot writes off an UNNAMED `run=` that did not resume the restored session", async () => {
    const params = createMemoryParamsStore({ run: "r-other", session_id: "s-42" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "hi", uuid: "u1" }] }),
        poll: () => poll({ session_id: "", resumed_from: "", message: "someone else's ask" }),
      },
      params,
    );
    await controller.openSession("s-42");
    await controller.resumeRun("r-other", { ownSession: "s-42" });
    expect(controller.getState().sessionId).toBe("s-42");
    expect(params.get("run")).toBeUndefined();
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user"]);
    expect(controller.getState().adopting).toBe(false);
  });

  test("an unnamed follow-up run that resumed the restored session is adopted", async () => {
    const params = createMemoryParamsStore({ run: "r1", session_id: "s-42" });
    const { controller } = makeController(
      {
        history: () => ({ turns: [{ role: "user" as const, text: "hi", uuid: "u1" }] }),
        poll: () => poll({ done: true, session_id: "", resumed_from: "s-42", segments: [text("reply")] }),
      },
      params,
    );
    await controller.openSession("s-42");
    await controller.resumeRun("r1", { ownSession: "s-42" });
    expect(controller.getState().sessionId).toBe("s-42");
    expect(params.get("run")).toBeUndefined();
    expect(controller.getState().trouble).toBeNull();
  });

  test("a resumeRun refused by the send gate lowers the gate rather than hiding forever", async () => {
    // The third road: `openSession` still holds `sending` when the boot's
    // `resumeRun` arrives, so it bails before the probe. A bail is a reason to
    // paint the restored transcript, not to hide it.
    const params = createMemoryParamsStore({ run: "r1" });
    let controller!: ChatController;
    /** `state.adopting` as of the refused `resumeRun`, recorded not asserted:
     *  the assertion is outside the closure. */
    const duringRestore: boolean[] = [];
    const made = makeController(
      {
        history: async () => {
          // Inside the gate: `openSession` set `sending` before this await.
          await controller.resumeRun("r1");
          duringRestore.push(controller.getState().adopting);
          return { turns: [] };
        },
        poll: () => poll({ done: true }),
      },
      params,
    );
    controller = made.controller;
    await controller.openSession("s-42");
    // The probe was never sent — the gate was held — and the flag came down.
    expect(made.agent.of("poll").length).toBe(0);
    expect(duringRestore).toEqual([false]);
  });

  test("resumeRun repairs a run that finished while the frame was away", async () => {
    const { controller, params } = makeController({
      poll: () =>
        poll({
          done: true,
          message: "do the thing",
          segments: [text("finished offscreen")],
          text: "finished offscreen",
        }),
    });
    await controller.resumeRun("r1");
    expect(assistants(controller).map((t) => t.text)).toEqual(["finished offscreen"]);
    expect(params.get("run")).toBeUndefined();
    expect(params.get("session_id")).toBe("s1");
  });

  test("resumeRun streams a run still in flight", async () => {
    const { controller } = makeController({
      poll: (_f, n) =>
        n === 0
          ? poll({ segments: [text("mid")] })
          : poll({ done: true, segments: [text("mid and done")] }),
    });
    await controller.resumeRun("r1");
    expect(assistants(controller).map((t) => t.text)).toEqual(["mid and done"]);
    expect(controller.getState().status).toBe("idle");
  });

  test("newChat clears the transcript and both params", () => {
    const params = createMemoryParamsStore({ session_id: "s1", run: "r1", permission: "auto" });
    const { controller } = makeController({}, params);
    controller.newChat();
    expect(params.get("session_id")).toBeUndefined();
    expect(params.get("run")).toBeUndefined();
    // Only those two: the picker is not a per-transcript record.
    expect(params.get("permission")).toBe("auto");
    expect(controller.getState()).toMatchObject({ turns: [], permissions: [], sessionId: null });
  });
});

describe("working state comes off the poll (T:14774)", () => {
  test("phase, activity, retry and the token estimate are published verbatim", async () => {
    const seen: (number | string | null)[][] = [];
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 0) {
          return poll({
            phase: "retrying",
            tokens: 0,
            // 40 chars ⇒ the estimate is 10 until usage arrives (T:16230).
            text: "x".repeat(40),
            retry: { attempt: 2, max_retries: 5, delay_ms: 100, status: 429, error: "busy" },
          });
        }
        return poll({ done: true, tokens: 999, text: "x".repeat(40) });
      },
    });
    controller = made.controller;
    const off = made.controller.subscribe(() => {
      const w = controller.getState().working;
      if (w) seen.push([w.phase, w.tokens, w.retry ? w.retry.status : null]);
    });
    await controller.sendMessage("go");
    off();
    expect(seen).toContainEqual(["retrying", 10, 429]);
    expect(controller.getState().working).toBeNull();
  });
});

// ---- the live permission mode ----------------------------------------------
//
// `permChoices` withholds "Allow, and let Claude decide from here" from a run
// already in `auto` and from a run mid-plan (T:13893). With no live mode in the
// state the card fell back to `DEFAULT_PERMISSION` and offered the escalation in
// both — a button that either does nothing or leaves plan mode by a side door.
describe("ChatState.permissionMode: the mode the RUN is in (T:13884-13886)", () => {
  test("seeded from the mode the turn was spawned in, before any poll", async () => {
    const spawned: string[] = [];
    const { controller } = makeController({
      start: (f) => {
        spawned.push(String(controller.getState().permissionMode));
        expect(f.permission_mode).toBe("plan");
        return { run_id: "r1" };
      },
      poll: () => poll({ done: true, mode: "plan", segments: [text("planning")] }),
    });
    await controller.sendMessage("go", { permission: "plan" });
    expect(spawned).toEqual(["plan"]);
    expect(controller.getState().permissionMode).toBe("plan");
  });

  test("the picker's param is the seed when the send names no mode", async () => {
    const params = createMemoryParamsStore({ permission: "acceptEdits" });
    const { controller } = makeController(
      { start: () => ({ run_id: "r1" }), poll: () => poll({ done: true, mode: "acceptEdits" }) },
      params,
    );
    await controller.sendMessage("go");
    expect(controller.getState().permissionMode).toBe("acceptEdits");
  });

  test("junk on the URL never reaches the union — it falls to the CLI default", async () => {
    const params = createMemoryParamsStore({ permission: "yolo" });
    const { controller, agent } = makeController(
      { start: () => ({ run_id: "r1" }), poll: () => poll({ done: true, mode: "prompt" }) },
      params,
    );
    await controller.sendMessage("go");
    expect(controller.getState().permissionMode).toBe("prompt");
    // …and the wire carries the SAME narrowed value, never the raw text.
    expect(agent.of("start")[0].fields.permission_mode).toBe("prompt");
  });

  test("poll's own `mode` outranks the seed: it is agent.py's `_live_mode`", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0 ? poll({ mode: "auto" }) : poll({ done: true, mode: "auto", segments: [text("ok")] }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().permissionMode).toBe("auto");
  });

  test("the escalation moves the live mode, not only the picker (T:13988-13992)", async () => {
    // Read the instant the decide resolves, not at the end of the run: what
    // matters is that the NEXT card in this turn is offered the right buttons.
    const after: string[] = [];
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      decide: () => ({
        decided: "p1",
        decision: "allow" as const,
        scope: "once" as const,
        mode: "auto" as const,
        answers: {},
      }),
      poll: async (_f, n) => {
        if (n === 0) return poll({ permissions: [permRow()] });
        await controller.decidePermission("p1", "allow", "once", "auto");
        after.push(String(controller.getState().permissionMode));
        return poll({ done: true, mode: "auto", permissions: [permRow({ decision: "allow" })] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(after).toEqual(["auto"]);
    expect(made.params.get("permission")).toBe("auto");
  });

  test("approving a plan leaves plan mode here too (T:14548-14580)", async () => {
    const after: string[] = [];
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        decide: () => ({
          decided: "pl1",
          decision: "allow" as const,
          scope: "once" as const,
          mode: "" as const,
          answers: {},
        }),
        poll: async (_f, n) => {
          if (n === 0) {
            return poll({ mode: "plan", permissions: [permRow({ id: "pl1", tool: "ExitPlanMode" })] });
          }
          await controller.decidePlan("pl1", "allow");
          // No `setMode` rode along, so the landing mode is the CLI default —
          // and the live mode has to leave "plan" or every later card in this
          // turn still thinks it is planning and withholds the escalation.
          after.push(String(controller.getState().permissionMode));
          return poll({ done: true, mode: "prompt" });
        },
      },
      createMemoryParamsStore({ permission: "plan" }),
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(after).toEqual(["prompt"]);
    expect(made.params.get("permission")).toBe("prompt");
  });
});

// ---- which param writes buy a history entry (P3-15, T:14576-14580) --------

describe("the two \"replace\" writes", () => {
  /** The memory store keeps the VALUES; this keeps the OPTIONS, which is the
   *  whole subject here — a write's history mode is invisible in the snapshot
   *  and is exactly what regressed (a default of "replace" for everything, then
   *  a "push" on the one write that must not have one). */
  function recording(initial: Record<string, string> = {}) {
    const base = createMemoryParamsStore(initial);
    const writes: { patch: Record<string, unknown>; history?: string }[] = [];
    const store = {
      ...base,
      set(patch: Parameters<typeof base.set>[0], opts?: Parameters<typeof base.set>[1]) {
        writes.push({ patch: patch as Record<string, unknown>, history: opts?.history });
        base.set(patch, opts);
      },
    };
    const historyOf = (key: string): (string | undefined)[] =>
      writes.filter((w) => key in w.patch).map((w) => w.history);
    return { store, writes, historyOf };
  }

  test("approving a plan writes the landing mode with \"replace\"", async () => {
    // T:14580's own reason: the write is a CONSEQUENCE of approving a plan, not
    // a place anyone navigated to, and it lands behind an await — so the
    // first-change push would mint an entry whose whole content is the mode the
    // session has already left, and Back would put "plan" back in the picker
    // for a session that is no longer planning (re-creating the very loop the
    // approval write exists to break).
    const rec = recording({ permission: "plan" });
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        decide: () => ({
          decided: "pl1",
          decision: "allow" as const,
          scope: "once" as const,
          mode: "" as const,
          answers: {},
        }),
        poll: async (_f, n) => {
          if (n === 0) return poll({ permissions: [permRow({ id: "pl1", tool: "ExitPlanMode" })] });
          await controller.decidePlan("pl1", "allow");
          return poll({ done: true, permissions: [permRow({ id: "pl1", decision: "allow" })] });
        },
      },
      rec.store,
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(rec.historyOf("permission")).toEqual(["replace"]);
    expect(made.params.get("permission")).toBe("prompt");
  });

  test("a card's \"let Claude decide from here\" is the same write", async () => {
    // The twin site (T:13988-13992): the session's mode moved because a
    // decision landed, so the picker follows a consequence too. The picker's own
    // dropdown still PUSHES — choosing a mode by hand is a step — which is why
    // this is per-site and not the store's default.
    const rec = recording({ permission: "prompt" });
    let controller!: ChatController;
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        decide: () => ({
          decided: "c1",
          decision: "allow" as const,
          scope: "once" as const,
          mode: "acceptEdits" as const,
          answers: {},
        }),
        poll: async (_f, n) => {
          if (n === 0) return poll({ permissions: [permRow({ id: "c1" })] });
          await controller.decidePermission("c1", "allow", "once", "acceptEdits");
          return poll({ done: true, permissions: [permRow({ id: "c1", decision: "allow" })] });
        },
      },
      rec.store,
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(rec.historyOf("permission")).toEqual(["replace"]);
    expect(made.params.get("permission")).toBe("acceptEdits");
  });

  test("and NOTHING else is \"replace\" but `run` (R:1233-1254)", async () => {
    // The default is runtime.js's own: a bare `set`, so the first change on a
    // pristine entry pushes. Making "replace" the default here stopped Back
    // returning to the landing from a chat the reader had just opened.
    const rec = recording();
    const made = makeController(
      {
        start: () => ({ run_id: "r1" }),
        poll: () => poll({ done: true, session_id: "s99" }),
      },
      rec.store,
    );
    await made.controller.sendMessage("go");
    // `run` is in-flight bookkeeping, both ways (T:13036/T:16333).
    expect(rec.historyOf("run").length).toBeGreaterThan(0);
    expect(new Set(rec.historyOf("run"))).toEqual(new Set(["replace"]));
    // The session id is a place: it pushes.
    expect(rec.historyOf("session_id")).toEqual(["push"]);
  });
});

// ---- failures in the log ---------------------------------------------------

describe("addError: the slot AND the row (T:13698)", () => {
  const errors = (c: ChatController) => c.getState().turns.filter((t) => t.role === "error");

  test("a failure lands in the transcript where it happened, and in the slot", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, error: "claude exited", segments: [text("half a reply")] }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().trouble?.message).toBe("claude exited");
    expect(errors(controller).map((t) => t.text)).toEqual(["claude exited"]);
    // The row carries the classification the card would use, so a renderer can
    // dress it the same way.
    expect(errors(controller)[0]).toMatchObject({ role: "error", kind: "generic" });
    // Chronological: after the user's bubble, not hoisted to the top or bottom.
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "error"]);
  });

  test("a SECOND failure replaces the first: the send took the first down (D1715)", async () => {
    const { controller } = makeController({
      start: (_f, n) => (n === 0 ? { error: "first thing broke" } : { error: "then another" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("one");
    expect(errors(controller).map((t) => t.text)).toEqual(["first thing broke"]);
    await controller.sendMessage("two");
    expect(errors(controller).map((t) => t.text)).toEqual(["then another"]);
    expect(controller.getState().trouble?.message).toBe("then another");
  });

  test("the next send clears the slot; its REPLY retires the row", async () => {
    // T kept the row for good (T:13698). Not any more (Akshil, 2026-10-16): a
    // failure the next turn resolved is a scar above the answer, so the row
    // goes once that answer has landed — and not before, so a send that is
    // still out keeps the record of what went wrong the last time.
    const { controller } = makeController({
      start: (_f, n) => (n === 0 ? { error: "it broke" } : { run_id: "r1" }),
      poll: () => poll({ done: true, segments: [text("fine now")] }),
    });
    await controller.sendMessage("one");
    expect(errors(controller).map((t) => t.text)).toEqual(["it broke"]);
    await controller.sendMessage("two");
    expect(controller.getState().trouble).toBeNull();
    expect(errors(controller)).toEqual([]);
    // "one" never got a bubble (a refused start hands the words back), so
    // the log is the turn that worked and nothing else.
    expect(controller.getState().turns.map((t) => t.role)).toEqual(["user", "assistant"]);
  });

  test("a send that fails again shows only the newest failure (D1715)", async () => {
    const { controller } = makeController({
      start: (_f, n) => ({ error: n === 0 ? "it broke" : "still broken" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("one");
    await controller.sendMessage("two");
    expect(errors(controller).map((t) => t.text)).toEqual(["still broken"]);
  });

  test("a recognised failure keeps its kind, so the card copy still applies", async () => {
    const { controller } = makeController({
      start: () => ({ error: "unknown run_id" }),
      poll: () => poll({ done: true }),
    });
    await controller.sendMessage("go");
    expect(errors(controller)[0]).toMatchObject({ kind: "unknown-run" });
    expect(controller.getState().trouble?.kind).toBe("unknown-run");
  });
});

describe("trimPermCards", () => {
  const cards = (n: number, settled: (i: number) => boolean) => {
    const m = new Map<string, { decision?: string | null }>();
    for (let i = 0; i < n; i++) m.set("p" + i, settled(i) ? { decision: "allow" } : {});
    return m;
  };

  test("a real conversation is never trimmed at all", () => {
    // The cap is a bound on a pathological session, not a policy: perm cards are
    // RENDERED state, and an evicted one is a receipt gone out of the transcript.
    const m = cards(40, (i) => i < 30);
    trimPermCards(m);
    expect(m.size).toBe(40);
  });

  test("over the ceiling, the OLDEST SETTLED cards go first", () => {
    const m = cards(PERM_CARD_MAX + 3, (i) => i % 2 === 0);
    trimPermCards(m);
    expect(m.size).toBe(PERM_CARD_MAX);
    // p0, p2, p4 — settled and oldest. Nothing open was touched.
    expect(m.has("p0")).toBe(false);
    expect(m.has("p2")).toBe(false);
    expect(m.has("p4")).toBe(false);
    expect(m.has("p1")).toBe(true);
    expect(m.has("p6")).toBe(true);
  });

  test("an OPEN card is never evicted — it is the only control that unblocks a run", () => {
    const m = cards(PERM_CARD_MAX + 5, () => false);
    trimPermCards(m);
    expect(m.size).toBe(PERM_CARD_MAX + 5);
  });
});

// ---- the deferred PR1 items, landed in PR3 --------------------------------

describe("status during the start round-trip (D2, QA PR #1061 — closed as legacy parity)", () => {
  test("the status stays 'idle' until the run id lands: T flips to Stop in pollLoop (T:16208), never before", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const { controller } = makeController({
      start: async () => {
        await held;
        return { run_id: "r1" };
      },
      poll: (_f, n) =>
        n === 0 ? poll({ segments: [text("hi")] }) : poll({ done: true, segments: [text("hi")] }),
    });
    controller.subscribe(() => seen.push(controller.getState().status));
    const sent = controller.sendMessage("go");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    // A Stop with no run to stop would be a lie; the composer's send door
    // (ClaudeChat `dispatchSend`, ClaudeChat.ann.test "only STARTING") is what
    // keeps a second Enter from vanishing inside this window.
    expect(controller.getState().status).toBe("idle");
    expect(seen).not.toContain("starting");
    release();
    await sent;
    expect(controller.getState().status).toBe("idle");
    expect(seen).toContain("running");
  });
});

describe("a follow-up that fails after Back stays quiet (D3, QA PR #1061)", () => {
  test("no run to attach to, and the reader left during the wait: no trouble card, no hand-back", async () => {
    const { controller, returned } = makeController({ send: () => ({ sent: true as const }) });
    const pending = controller.sendFollowUp("nowhere to go");
    // Back lands while the follow-up is still waiting for a run.
    controller.newChat();
    await pending;
    expect(controller.getState().trouble).toBeNull();
    expect(controller.getState().turns).toEqual([]);
    expect(returned.length).toBe(0);
  });

  test("the inbox refuses after Back: the new transcript is not repainted", async () => {
    let controller!: ChatController;
    let releaseSend!: () => void;
    const held = new Promise<void>((r) => (releaseSend = r));
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: async () => {
        await held;
        return { error: "no such run" };
      },
      poll: async (_f, n) => {
        if (n === 0) {
          void controller.sendFollowUp("late");
          return poll({ segments: [text("still going")] });
        }
        return poll({ done: true, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    const run = controller.sendMessage("go");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    controller.newChat(); // Back, with the follow-up's `send` still held
    releaseSend();
    await run;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(controller.getState().trouble).toBeNull();
    expect(controller.getState().turns).toEqual([]);
    expect(made.returned.length).toBe(0);
  });

  test("`send` rejects after Back: same silence", async () => {
    let controller!: ChatController;
    let releaseSend!: () => void;
    const held = new Promise<void>((r) => (releaseSend = r));
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: async () => {
        await held;
        throw new Error("network gone");
      },
      poll: async (_f, n) => {
        if (n === 0) {
          void controller.sendFollowUp("late");
          return poll({ segments: [text("still going")] });
        }
        return poll({ done: true, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    const run = controller.sendMessage("go");
    for (let i = 0; i < 20; i++) await Promise.resolve();
    controller.newChat();
    releaseSend();
    await run;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(controller.getState().trouble).toBeNull();
    expect(controller.getState().turns).toEqual([]);
    expect(made.returned.length).toBe(0);
  });
});

// A RUN'S OPENING LINE IS ON SCREEN WHEN ITS ID IS. The transcript rewrites a
// slash command from the CLI's `<command-name>`/`<command-args>` record, which
// drops the whitespace the reader typed between the command and its words, so
// `poll.message` (the words as typed) and the restored bubble differ as text
// while naming the same inbox entry.
describe("attaching to a live run whose opener is already restored", () => {
  const OPENER = "11111111-2222-4333-8444-555555555555";
  const typed = "/development:investigate \n\ncheck server logs\n\nWhat went wrong";
  const restored = "/development:investigate check server logs\n\nWhat went wrong";
  const reply = text("Checking the logs.");
  const FILE = { path: "/p/s1.jsonl", mtime: 1, size: 1 };
  const attach = (history: HistoryResponse, message: string, messageUuid?: string) =>
    makeController({
      history: () => history,
      live_run: () => ({ run_id: "r9" }),
      poll: (_f, n) =>
        poll({
          done: n > 0,
          message,
          ...(messageUuid ? { message_uuid: messageUuid } : {}),
          segments: [reply],
          text: reply.text,
        }),
    });
  const users = (c: ChatController) =>
    c.getState().turns.filter((t): t is UserTurn => t.role === "user").map((t) => t.text);
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));

  test("a slash-command opener restored by the transcript is drawn once", async () => {
    const { controller } = attach(
      {
        turns: [
          { role: "user", text: restored, uuid: OPENER },
          { role: "assistant", text: reply.text, uuid: "a1" },
        ],
        transcript: FILE,
        live_run: "r9",
      },
      typed,
      OPENER,
    );
    await controller.openSession("s1");
    await settle();
    expect(users(controller)).toEqual([restored]);
  });

  test("an ordinary opener restored by the transcript is drawn once", async () => {
    const { controller } = attach(
      {
        turns: [
          { role: "user", text: "check server logs", uuid: OPENER },
          { role: "assistant", text: reply.text, uuid: "a1" },
        ],
        transcript: FILE,
        live_run: "r9",
      },
      "check server logs",
      OPENER,
    );
    await controller.openSession("s1");
    await settle();
    expect(users(controller)).toEqual(["check server logs"]);
  });

  test("an opener the transcript does not hold yet is drawn from the run", async () => {
    const { controller } = attach({ turns: [], transcript: FILE, live_run: "r9" }, typed, OPENER);
    await controller.openSession("s1");
    await settle();
    expect(users(controller)).toEqual([typed]);
  });
});

describe("cards ride on the history answer (Akshil 2026-09-11, Tasks cards wall)", () => {
  const question = (id: string): PermissionRow => ({
    id,
    tool: "AskUserQuestion",
    input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] },
    created_at: 0,
    decision: "",
    scope: "",
    mode: "",
    answers: {},
  });
  const liveHistory = (id: string) => ({
    turns: [{ role: "user", text: "hi", uuid: "u1" }],
    transcript: null,
    live_run: "r9",
    permissions: [question(id)],
    mode: "prompt",
  });

  test("the card and the transcript land in ONE emit, gate down, before any live_run lookup", async () => {
    const made = makeController({
      history: () => liveHistory("q1"),
      live_run: () => ({ run_id: "r9" }),
      poll: () => poll({ done: true, permissions: [question("q1")] }),
    });
    const frames: { perms: string[]; turns: number; adopting: boolean }[] = [];
    made.controller.subscribe(() => {
      const st = made.controller.getState();
      frames.push({
        perms: st.permissions.map((p) => p.id),
        turns: st.turns.length,
        adopting: st.adopting,
      });
    });
    await made.controller.openSession("s-abc");
    const landed = frames.find((f) => f.turns === 1);
    expect(landed).toEqual({ perms: ["q1"], turns: 1, adopting: false });
    // The card knows its run, so it is answerable before any poll attaches.
    expect(made.controller.getState().permissions[0]!.runId).toBe("r9");
  });

  test("the first poll replaying the same rows does not duplicate the card", async () => {
    const made = makeController({
      history: () => liveHistory("q1"),
      live_run: () => ({ run_id: "r9" }),
      poll: () => poll({ done: true, permissions: [question("q1")] }),
    });
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.controller.getState().permissions.map((p) => p.id)).toEqual(["q1"]);
  });

  test("an answer without `live_run` (older server) keeps the gate up as before", async () => {
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: () => ({ run_id: "" }),
      poll: () => poll({ done: true }),
    });
    const seen: boolean[] = [];
    made.controller.subscribe(() => seen.push(made.controller.getState().adopting));
    await made.controller.openSession("s-old");
    // The history emit itself did not lower the gate; the watch's first lap does.
    expect(seen.includes(true)).toBe(true);
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.controller.getState().adopting).toBe(false);
  });

  test("a second controller paints from the shared cache before its own fetch returns (Peek on a tile)", async () => {
    const store = new Map<string, HistoryResponse>();
    const historyCache = {
      get: (f: string, s: string) => store.get(f + "|" + s),
      set: (f: string, s: string, r: HistoryResponse) => void store.set(f + "|" + s, r),
    };
    const tile = makeController(
      {
        history: () => liveHistory("q1"),
        live_run: () => ({ run_id: "r9" }),
        poll: () => poll({ done: true, permissions: [question("q1")] }),
      },
      createMemoryParamsStore(),
      { historyCache },
    );
    await tile.controller.openSession("s-abc");
    expect(store.size).toBe(1);

    let release: (() => void) | null = null;
    const peek = makeController(
      {
        history: () =>
          new Promise((r) => {
            release = () => r(liveHistory("q1"));
          }),
        live_run: () => ({ run_id: "r9" }),
        poll: () => poll({ done: true, permissions: [question("q1")] }),
      },
      createMemoryParamsStore(),
      { historyCache },
    );
    const opening = peek.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    // Fetch still out — yet transcript, card and an open gate are on screen.
    const st = peek.controller.getState();
    expect(st.turns.length).toBe(1);
    expect(st.permissions.map((p) => p.id)).toEqual(["q1"]);
    expect(st.adopting).toBe(false);
    expect(st.historyLoading).toBe(true);
    release!();
    await opening;
    expect(peek.controller.getState().historyLoading).toBe(false);
  });

  test("the fetched answer replaces the warm paint's cards — a finished run leaves no ghost card (Bugbot)", async () => {
    const store = new Map<string, HistoryResponse>();
    const historyCache = {
      get: (f: string, s: string) => store.get(f + "|" + s),
      set: (f: string, s: string, r: HistoryResponse) => void store.set(f + "|" + s, r),
    };
    store.set("/proj/app.py|s-abc", liveHistory("q1") as unknown as HistoryResponse);
    const made = makeController(
      {
        history: () => ({ ...liveHistory("q1"), live_run: "", permissions: [], mode: "" }),
        live_run: () => ({ run_id: "" }),
        poll: () => poll({ done: true }),
      },
      createMemoryParamsStore(),
      { historyCache },
    );
    const seen: string[][] = [];
    made.controller.subscribe(() => seen.push(made.controller.getState().permissions.map((p) => p.id)));
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(seen.some((ids) => ids.includes("q1"))).toBe(true); // the warm paint had it
    expect(made.controller.getState().permissions).toEqual([]); // the fetch took it away
  });

  test("a card answered on the warm paint keeps its verdict when the fetch lands (Bugbot round 2)", async () => {
    const store = new Map<string, HistoryResponse>();
    const historyCache = {
      get: (f: string, s: string) => store.get(f + "|" + s),
      set: (f: string, s: string, r: HistoryResponse) => void store.set(f + "|" + s, r),
    };
    store.set("/proj/app.py|s-abc", liveHistory("q1") as unknown as HistoryResponse);
    let release: (() => void) | null = null;
    const made = makeController(
      {
        // The answer was built BEFORE the click: q1 still open on the wire.
        history: () =>
          new Promise((r) => {
            release = () => r(liveHistory("q1"));
          }),
        decide: () => ({ decision: "allow", scope: "once", answers: { Which: "A" } }),
        live_run: () => ({ run_id: "r9" }),
        poll: () => poll({ done: true, permissions: [question("q1")] }),
      },
      createMemoryParamsStore(),
      { historyCache },
    );
    const opening = made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(made.controller.getState().permissions[0]!.decision).toBe("");
    await made.controller.answerQuestion("q1", { Which: ["A"] });
    expect(made.controller.getState().permissions[0]!.decision).toBe("allow");
    release!();
    await opening;
    const card = made.controller.getState().permissions.find((p) => p.id === "q1")!;
    expect(card.decision).toBe("allow");
    expect(card.placement).toBe("parked");
  });

  test("a new chat stops writing into the previous session's cache entry (Bugbot)", async () => {
    const store = new Map<string, HistoryResponse>();
    const historyCache = {
      get: (f: string, s: string) => store.get(f + "|" + s),
      set: (f: string, s: string, r: HistoryResponse) => void store.set(f + "|" + s, r),
    };
    const made = makeController(
      {
        history: () => ({ ...liveHistory("q1"), permissions: [] }),
        live_run: () => ({ run_id: "" }),
        start: () => ({ run_id: "r2" }),
        poll: (_f, n) =>
          n === 0
            ? poll({ session_id: "s-new", permissions: [question("q9")] })
            : poll({ done: true, session_id: "s-new", permissions: [question("q9")] }),
      },
      createMemoryParamsStore(),
      { historyCache },
    );
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    made.controller.newChat();
    await made.controller.sendMessage("hello");
    expect(made.controller.getState().permissions.map((p) => p.id)).toEqual(["q9"]);
    const old = store.get("/proj/app.py|s-abc")!;
    expect((old.permissions || []).map((p) => p.id)).toEqual([]);
  });

  test("the cache follows the cards a polling tile publishes", async () => {
    const store = new Map<string, HistoryResponse>();
    const historyCache = {
      get: (f: string, s: string) => store.get(f + "|" + s),
      set: (f: string, s: string, r: HistoryResponse) => void store.set(f + "|" + s, r),
    };
    const made = makeController(
      {
        history: () => ({ ...liveHistory("q1"), permissions: [] }),
        live_run: () => ({ run_id: "r9" }),
        poll: (_f, n) =>
          n === 0
            ? poll({ permissions: [question("q2")] })
            : poll({ done: true, permissions: [question("q2")] }),
      },
      createMemoryParamsStore(),
      { historyCache },
    );
    await made.controller.openSession("s-abc");
    await new Promise<void>((r) => setTimeout(r, 0));
    const cached = [...store.values()][0]!;
    expect((cached.permissions || []).map((p) => p.id)).toEqual(["q2"]);
    expect(cached.live_run).toBe("r9");
  });
});

describe("a row pressed after its task was erased (Akshil 2026-09-15)", () => {
  const gone = () => ({ turns: [], transcript: null, deleted: true });

  test("says the task was deleted instead of opening a blank chat, and caches nothing", async () => {
    const store = new Map<string, HistoryResponse>();
    const historyCache = {
      get: (f: string, s: string) => store.get(f + "|" + s),
      set: (f: string, s: string, r: HistoryResponse) => void store.set(f + "|" + s, r),
    };
    const made = makeController(
      { history: () => gone(), live_run: () => ({ run_id: "" }) },
      createMemoryParamsStore(),
      { historyCache },
    );
    await made.controller.openSession("s-gone");
    const st = made.controller.getState();
    const errors = st.turns.filter((t) => t.role === "error");
    expect(errors.length).toBe(1);
    expect((errors[0] as { text: string }).text).toContain("deleted");
    expect(st.trouble?.message).toContain("deleted");
    expect(st.historyLoading).toBe(false);
    // An answer about a task that no longer exists is not worth remembering.
    expect(store.size).toBe(0);
  });

  test("a conversation cached BEFORE the erase is evicted, not painted warm again", async () => {
    // The cache answers for whatever key the controller asks by, and records
    // what it is asked to forget: the eviction must name the same entry.
    const asked: string[] = [];
    const deleted: string[] = [];
    let stale: HistoryResponse | undefined = {
      turns: [{ role: "user", text: "old words", uuid: "u1" }],
      transcript: null,
    } as unknown as HistoryResponse;
    const historyCache = {
      get: (f: string, s: string) => {
        asked.push(f + "|" + s);
        return stale;
      },
      set: () => {},
      delete: (f: string, s: string) => {
        deleted.push(f + "|" + s);
        stale = undefined;
      },
    };
    const made = makeController(
      { history: () => gone(), live_run: () => ({ run_id: "" }) },
      createMemoryParamsStore(),
      { historyCache },
    );
    await made.controller.openSession("s-gone");
    expect(deleted).toEqual([asked[0]]);
    const st = made.controller.getState();
    // The warm paint of the destroyed transcript is gone with the fetch.
    expect(st.turns.some((t) => t.role === "user")).toBe(false);
    expect(st.turns.filter((t) => t.role === "error").length).toBe(1);
  });

  test("an EMPTY answer without the mark is a chat not written yet — no error", async () => {
    const made = makeController({
      history: () => ({ turns: [], transcript: null }),
      live_run: () => ({ run_id: "" }),
    });
    await made.controller.openSession("s-new");
    expect(made.controller.getState().turns.filter((t) => t.role === "error")).toEqual([]);
    expect(made.controller.getState().trouble).toBeNull();
  });
});

describe("the server hears that a turn started (Akshil, 2026-09-15)", () => {
  /** Every POST this turn made, by URL, with the body it carried. */
  function captureFetch() {
    const posts: { url: string; body: unknown }[] = [];
    const real = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (
      input: unknown,
      init?: { body?: string },
    ): Promise<Response> => {
      posts.push({
        url: String(typeof input === "string" ? input : (input as { url: string }).url),
        body: init?.body ? JSON.parse(init.body) : null,
      });
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as unknown as Response;
    };
    return { posts, restore: () => { globalThis.fetch = real; } };
  }

  const marks = (posts: { url: string; body: unknown }[]) =>
    posts.filter((p) => p.url === "/api/tasks/running").map((p) => p.body);

  test("a fresh chat is marked as soon as the poll names its session", async () => {
    const { posts, restore } = captureFetch();
    try {
      const { controller } = makeController({
        start: () => ({ run_id: "r1" }),
        poll: (_f, n) => poll({ done: n > 0, text: "ok", segments: [text("ok")] }),
      });
      await controller.sendMessage("hi");
      // ONCE, and only for the turn's START. `noteChatActivity` fires at both
      // boundaries; this must not, or a finished row would spin out the mark's
      // whole TTL. `turn` is the fixture's fixed `wallClock`.
      expect(marks(posts)).toEqual([
        { session_id: "s1", turn: 1_000, text: "hi", file: "/proj/app.py" },
      ]);
    } finally {
      restore();
    }
  });

  test("a chat that already has a session is marked at the send itself", async () => {
    const { posts, restore } = captureFetch();
    try {
      const params = createMemoryParamsStore();
      params.set({ session_id: "s1" });
      const { controller } = makeController(
        {
          live_host: () => ({ host: "" }),
          start: () => ({ run_id: "r1" }),
          poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
        },
        params,
      );
      await controller.sendMessage("hi");
      // The first poll has not answered yet when this goes out — that is the
      // whole point: it is the earliest anything can say the turn is open.
      expect(marks(posts)).toEqual([
        { session_id: "s1", turn: 1_000, text: "hi", file: "/proj/app.py" },
      ]);
    } finally {
      restore();
    }
  });

  test("the words are the user's own — the `<live-app-state>` block never rides along", async () => {
    const { posts, restore } = captureFetch();
    try {
      const params = createMemoryParamsStore();
      params.set({ session_id: "s1" });
      const { controller } = makeController(
        {
          live_host: () => ({ host: "" }),
          start: () => ({ run_id: "r1" }),
          poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
        },
        params,
        { appStateBlock: () => Promise.resolve("<live-app-state>a=1</live-app-state>") },
      );
      await controller.sendMessage("what is a?");
      expect(marks(posts)).toEqual([
        { session_id: "s1", turn: 1_000, text: "what is a?", file: "/proj/app.py" },
      ]);
    } finally {
      restore();
    }
  });

  test("a mark with no send behind it carries the file and no words", async () => {
    const { posts, restore } = captureFetch();
    try {
      const { controller } = makeController({
        live_run: () => ({ run_id: "" }),
        poll: (_f, n) => poll({ done: n > 0, text: "ok", segments: [text("ok")] }),
      });
      // A re-attach: nothing was typed here, so there are no words to report —
      // and the server keeps whatever prompt it already knew for the row.
      await controller.resumeRun("r-old");
      for (const body of marks(posts)) {
        expect(body).toEqual({ session_id: "s1", turn: 1_000, file: "/proj/app.py" });
      }
      expect(marks(posts).length).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });
});

describe("the start response names the session (task status in under a second)", () => {
  function captureFetch() {
    const posts: { url: string; body: unknown }[] = [];
    const real = globalThis.fetch;
    (globalThis as { fetch: unknown }).fetch = async (
      input: unknown,
      init?: { body?: string },
    ): Promise<Response> => {
      posts.push({
        url: String(typeof input === "string" ? input : (input as { url: string }).url),
        body: init?.body ? JSON.parse(init.body) : null,
      });
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as unknown as Response;
    };
    return {
      posts,
      restore: () => {
        globalThis.fetch = real;
      },
    };
  }
  const marks = (posts: { url: string; body: unknown }[]) =>
    posts.filter((p) => p.url === "/api/tasks/running").map((p) => p.body);

  test("a session named after the reader left is not adopted", async () => {
    // The reader pressed Back while `start` was in flight (`newChat` bumps
    // the generation). The minted id must not land in the url or the state of
    // the landing they are now on, and nothing marks a turn they left.
    const { posts, restore } = captureFetch();
    try {
      const params = createMemoryParamsStore();
      let controller!: ChatController;
      const made = makeController(
        {
          start: async () => {
            controller.newChat();
            return { run_id: "r1", session_id: "s-minted" };
          },
          poll: () => poll({ done: true, session_id: "s-minted", text: "ok", segments: [text("ok")] }),
        },
        params,
      );
      controller = made.controller;
      await controller.sendMessage("hi");
      expect(params.get("session_id") || "").toBe("");
      expect(controller.getState().sessionId ?? null).toBe(null);
      expect(marks(posts).some((m) => (m as { session_id: string }).session_id === "s-minted")).toBe(false);
    } finally {
      restore();
    }
  });

  test("`start` answering a session_id sets the param BEFORE the first poll", async () => {
    const { posts, restore } = captureFetch();
    try {
      const params = createMemoryParamsStore();
      /** What the url said each time the fake agent was polled. */
      const atPoll: string[] = [];
      const seen: string[] = [];
      const { controller } = makeController(
        {
          // Brand-new chat: the server mints the id and answers it at spawn.
          start: () => ({ run_id: "r1", session_id: "s-minted" }),
          poll: (_f, n) => {
            atPoll.push(params.get("session_id") || "");
            return poll({
              done: n > 0,
              session_id: "s-minted",
              text: "ok",
              segments: [text("ok")],
            });
          },
        },
        params,
      );
      controller.subscribe(() => seen.push(controller.getState().sessionId || ""));
      await controller.sendMessage("hi");
      // The very FIRST poll already found it — that is the second this change
      // buys back.
      expect(atPoll[0]).toBe("s-minted");
      expect(params.get("session_id")).toBe("s-minted");
      expect(seen).toContain("s-minted");
      // And the poll's own `noteSessionId` for the SAME id is a no-op, so the
      // turn is still marked exactly once.
      expect(marks(posts)).toEqual([
        { session_id: "s-minted", turn: 1_000, text: "hi", file: "/proj/app.py" },
      ]);
    } finally {
      restore();
    }
  });

  test("an older server that omits it still gets there on the first poll", async () => {
    const { posts, restore } = captureFetch();
    try {
      const params = createMemoryParamsStore();
      const atPoll: string[] = [];
      const { controller } = makeController(
        {
          start: () => ({ run_id: "r1" }),
          poll: (_f, n) => {
            atPoll.push(params.get("session_id") || "");
            return poll({ done: n > 0, text: "ok", segments: [text("ok")] });
          },
        },
        params,
      );
      await controller.sendMessage("hi");
      // Nothing named it before the poll did — the old road, intact.
      expect(atPoll[0]).toBe("");
      expect(params.get("session_id")).toBe("s1");
      expect(marks(posts)).toEqual([
        { session_id: "s1", turn: 1_000, text: "hi", file: "/proj/app.py" },
      ]);
    } finally {
      restore();
    }
  });

  test("a Copilot start answering session_id \"\" takes the id from the first poll that carries it", async () => {
    // Copilot mints its own id (docs/COPILOT_BACKEND.md), so a fresh start
    // answers `session_id: ""` and the init row's poll is the first to name it.
    // An empty id must never reach the url, the state or a running mark.
    const { posts, restore } = captureFetch();
    try {
      const params = createMemoryParamsStore();
      const atPoll: string[] = [];
      const { controller } = makeController(
        {
          start: () => ({ run_id: "r1", session_id: "", backend: "copilot" }),
          poll: (_f, n) => {
            atPoll.push(params.get("session_id") || "");
            // The first frame has no id yet; the second carries the init row's.
            return poll({
              done: n > 1,
              session_id: n > 0 ? "s-copilot" : "",
              text: "ok",
              segments: [text("ok")],
            });
          },
        },
        params,
      );
      await controller.sendMessage("hi");
      expect(atPoll[0]).toBe("");
      expect(params.get("session_id")).toBe("s-copilot");
      expect(controller.getState().sessionId).toBe("s-copilot");
      expect(controller.getState().backend).toBe("copilot");
      // Marked once, under the real id — never under "".
      expect(marks(posts)).toEqual([
        { session_id: "s-copilot", turn: 1_000, text: "hi", file: "/proj/app.py" },
      ]);
    } finally {
      restore();
    }
  });

  test("a plan left on the param goes out as the default for an agent with no plan mode (Bugbot)", async () => {
    for (const [agentId, expected] of [
      ["copilot", "prompt"],
      ["claude", "plan"],
    ] as const) {
      const params = createMemoryParamsStore();
      params.set({ permission: "plan" });
      const { controller, agent } = makeController(
        {
          history: () => ({ turns: [], transcript: null, backend: agentId }),
          live_host: () => ({ host: "" }),
          start: () => ({ run_id: "r1", session_id: "s1" }),
          poll: () => poll({ done: true, segments: [text("ok")] }),
        },
        params,
      );
      await controller.openSession("s1", { backend: agentId });
      await controller.sendMessage("hi");
      expect(agent.of("start")[0]!.fields.permission_mode).toBe(expected);
    }
  });

  test("the opener's agent is a guess the session's history corrects (CodeRabbit)", async () => {
    const { controller } = makeController({
      history: () => ({ turns: [], transcript: null, backend: "copilot" }),
    });
    // The row it was opened from said Claude; the transcript's root says Copilot.
    await controller.openSession("s1", { backend: "claude" });
    expect(controller.getState().backend).toBe("copilot");
  });

  test("an opener's agent stands while nothing on the wire names one", async () => {
    // `backend: ""` is what agent.py `_history` answers for a session with no
    // transcript on disk and no record yet — no evidence, never a guess.
    const { controller } = makeController({
      history: () => ({ turns: [], transcript: null, backend: "" }),
    });
    await controller.openSession("s1", { backend: "copilot" });
    expect(controller.getState().backend).toBe("copilot");
  });
});

describe("running and idle marks can race (Bugbot #1163)", () => {
  /** Like `captureFetch` above, but the response to a `/api/tasks/running`
   *  POST hangs until `release()` is called — so a test can prove `noteTurnIdle`
   *  never even FIRES its own POST while that one is still in flight. */
  function captureFetchWithGate() {
    const posts: { url: string; body: unknown }[] = [];
    const real = globalThis.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (globalThis as { fetch: unknown }).fetch = async (
      input: unknown,
      init?: { body?: string },
    ): Promise<Response> => {
      const url = String(typeof input === "string" ? input : (input as { url: string }).url);
      posts.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (url === "/api/tasks/running") await gate;
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as unknown as Response;
    };
    return {
      posts,
      release,
      restore: () => {
        globalThis.fetch = real;
      },
    };
  }

  test("idle's own POST is never fired until running's has landed", async () => {
    const { posts, release, restore } = captureFetchWithGate();
    try {
      const params = createMemoryParamsStore();
      params.set({ session_id: "s1" });
      const { controller } = makeController(
        {
          live_host: () => ({ host: "" }),
          start: () => ({ run_id: "r1" }),
          // Done on the very first poll — the shortest possible turn, and the
          // shape that used to race: `noteTurnRunning` and `noteTurnIdle` fire
          // back to back with nothing between them.
          poll: () => poll({ done: true, text: "ok", segments: [text("ok")] }),
        },
        params,
      );
      // `noteTurnIdle` is fire-and-forget from `pollLoop`'s own `finally`, so
      // this resolves without waiting for either POST to land.
      await controller.sendMessage("hi");
      const urls = () => posts.map((p) => p.url);
      expect(urls()).toEqual(["/api/tasks/running"]);
      // The running POST is still in flight (gated) — the fix is exactly this:
      // idle's fetch is not even ISSUED yet, so the server can never see it
      // before the running POST it belongs after.
      expect(urls()).not.toContain("/api/tasks/idle");

      release(); // the running POST's response lands…
      // …flush the microtask chain `noteTurnIdle` was waiting on: `res.json()`,
      // `markTaskRunning`'s own `.then`, and `markTaskIdle`'s `fetch` each add a
      // hop, so a macrotask tick (rather than a fixed count of microtasks) is
      // what reliably drains all of them.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(urls()).toEqual(["/api/tasks/running", "/api/tasks/idle"]);
    } finally {
      restore();
    }
  });
});

describe("a stop the frame caught up with on reload", () => {
  test("shows the prompt and the stop's note, not a failure — before the transcript holds either (Akshil 2026-10-12)", async () => {
    // Stop pressed on a fresh chat, page reloaded moments later: the run is
    // still live (its interrupt is on its way to the CLI), the transcript is
    // empty, and the poll says done + cancelled with the stop's own error.
    // `openSession`'s own watch adopts the run and repairs it; that road
    // filed the error as a red failure and a trouble card, and the next
    // (still empty) history read blanked whatever it drew.
    const { controller, agent } = makeController({
      history: () => ({ turns: [], live_run: "r1", transcript: { path: "/p/s1.jsonl", mtime: 1, size: 0 } }),
      live_run: (_f, n) => ({ run_id: n === 0 ? "r1" : "" }),
      poll: () => poll({ done: true, cancelled: true, error: "Stopped before the first reply.", message: "323ed" }),
    });
    await controller.openSession("s1");
    // The adoption runs in the background of `openSession`; let it finish.
    for (let i = 0; i < 20 && agent.of("poll").length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(agent.of("poll").length).toBe(1);
    expect(controller.getState().turns.filter((t) => t.role === "error")).toEqual([]);
    expect(controller.getState().trouble).toBeNull();
    expect(users(controller).map((t) => t.text)).toEqual(["323ed"]);
    expect(notes(controller).map((n) => [n.glyph, n.text])).toEqual([["⏹", "Stopped."]]);
  });

  async function reloadWith(history: any, message: string) {
    const { controller, agent } = makeController({
      history: () => history,
      live_run: (_f, n) => ({ run_id: n === 0 ? "r1" : "" }),
      poll: () => poll({ done: true, cancelled: true, error: "Stopped.", message }),
    });
    await controller.openSession("s1");
    for (let i = 0; i < 20 && agent.of("poll").length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    return controller;
  }

  test("adds no second Stopped. when the restored reply already carries stopped (Bugbot)", async () => {
    const controller = await reloadWith(
      {
        turns: [
          { role: "user", text: "hi", uuid: "u1" },
          { role: "assistant", text: "partial", stopped: true },
        ],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      "hi",
    );
    expect(notes(controller)).toEqual([]);
    expect(controller.getState().turns.filter((t) => t.role === "error")).toEqual([]);
  });

  test("an older session's rows are not this run's prompt: it is put up with its note (CodeRabbit)", async () => {
    const controller = await reloadWith(
      {
        turns: [
          { role: "user", text: "old", uuid: "u0" },
          { role: "assistant", text: "done" },
        ],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      "brand new",
    );
    expect(users(controller).map((t) => t.text)).toEqual(["old", "brand new"]);
    expect(notes(controller).map((n) => n.text)).toEqual(["Stopped."]);
  });

  test("a prompt-only file does not drop the Stopped. note before the marker lands (Bugbot)", async () => {
    const controller = await reloadWith(
      {
        turns: [{ role: "user", text: "hi", uuid: "u1" }],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      "hi",
    );
    expect(users(controller).map((t) => t.text)).toEqual(["hi"]);
    expect(notes(controller).map((n) => n.text)).toEqual(["Stopped."]);
  });

  test("an empty file under a live run keeps the screen (CodeRabbit)", async () => {
    const controller = await reloadWith(
      { turns: [], live_run: "r1", transcript: { path: "/p/s1.jsonl", mtime: 1, size: 0 } },
      "hi",
    );
    expect(users(controller).map((t) => t.text)).toEqual(["hi"]);
    expect(notes(controller).map((n) => n.text)).toEqual(["Stopped."]);
  });

  test("a repeated message is not mistaken for an earlier identical one (Bugbot)", async () => {
    const controller = await reloadWith(
      {
        turns: [
          { role: "user", text: "hi", uuid: "u0" },
          { role: "assistant", text: "hello" },
        ],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      "hi",
    );
    expect(users(controller).map((t) => t.text)).toEqual(["hi", "hi"]);
    expect(notes(controller).map((n) => n.text)).toEqual(["Stopped."]);
  });

  test("a stopped reply followed by the CLI's marker row is this run's prompt, not a duplicate (reviewer)", async () => {
    const controller = await reloadWith(
      {
        turns: [
          { role: "user", text: "hi", uuid: "u1" },
          { role: "assistant", text: "partial", stopped: true },
        ],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      " hi ",
    );
    expect(users(controller).map((t) => t.text)).toEqual(["hi"]);
    expect(notes(controller)).toEqual([]);
  });

  test("prompt, partial reply, then the CLI's marker row: one prompt, no extra note", async () => {
    const controller = await reloadWith(
      {
        turns: [
          { role: "user", text: "hi", uuid: "u1" },
          { role: "assistant", text: "partial" },
          { role: "user", text: "[Request interrupted by user]", uuid: "u2" },
        ],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      "hi",
    );
    expect(users(controller).map((t) => t.text)).toEqual(["hi", "[Request interrupted by user]"]);
    expect(notes(controller)).toEqual([]);
  });

  test("a marker row after the prompt counts as the stop's line (reload after a mid-session stop)", async () => {
    const controller = await reloadWith(
      {
        turns: [
          { role: "user", text: "hi", uuid: "u1" },
          { role: "user", text: "[Request interrupted by user]", uuid: "u2" },
        ],
        transcript: { path: "/p/s1.jsonl", mtime: 1, size: 10 },
      },
      "hi",
    );
    expect(notes(controller)).toEqual([]);
    expect(users(controller).map((t) => t.text)).toEqual(["hi", "[Request interrupted by user]"]);
  });
});

// ---- background tasks (SPEC T-5) ---------------------------------------------

describe("the run's tasks", () => {
  const T = (id: string, status: "running" | "completed" = "running") => ({
    id,
    description: id,
    kind: "shell" as const,
    type: "local_bash",
    subagent_type: "",
    isolation: "",
    tool_use_id: "",
    status,
    started_at: 1,
    ended_at: null,
    backgrounded: true,
    usage: null,
    error: "",
    summary: "",
    events: 0,
  });

  test("published from the poll, kept through a poll that omits them, cleared with the conversation", async () => {
    const seen: string[][] = [];
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        seen.push(controller.getState().tasks.map((t) => t.id));
        return n === 0
          ? poll({ tasks: [T("a", "completed")] })
          : n === 1
            ? poll({})
            : poll({ done: true, segments: [text("ok")], text: "ok" });
      },
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("go");
    // The poll after the one that omitted the list still saw it.
    expect(seen[2]).toEqual(["a"]);
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["a"]);
    expect(controller.getState().tasksRunId).toBe("r1");
    controller.newChat();
    expect(controller.getState().tasks).toEqual([]);
    expect(controller.getState().tasksRunId).toBe(null);
  });

  test("the worktree hint is kept through polls that omit it and cleared with the conversation", async () => {
    const hint = { path: "../wt", branch: "feat/x", via: "bash" as const };
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ worktree_hint: hint })
          : n === 1
            ? poll({ worktree_hint: null })
            : poll({ done: true, segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().worktreeHint).toEqual(hint);
    controller.newChat();
    expect(controller.getState().worktreeHint).toBe(null);
  });

  test("a via:exit hint clears the worktree hint", async () => {
    const hint = { path: "../wt", branch: "feat/x", via: "bash" as const };
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ worktree_hint: hint })
          : n === 1
            ? poll({ worktree_hint: { path: "", branch: "", via: "exit" } })
            : poll({ done: true, segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().worktreeHint).toBe(null);
  });

  test("a remove of another path keeps the hint; of the hinted path clears it", async () => {
    const hint = { path: "/x/wt", branch: "feat/x", via: "bash" as const };
    const run = async (removed: string) => {
      const { controller } = makeController({
        start: () => ({ run_id: "r1" }),
        poll: (_f, n) =>
          n === 0
            ? poll({ worktree_hint: hint })
            : n === 1
              ? poll({ worktree_hint: { path: "", branch: "", via: "exit", removed } })
              : poll({ done: true, segments: [text("ok")], text: "ok" }),
        history: () => ({ turns: [], transcript: null }),
      });
      await controller.sendMessage("go");
      return controller.getState().worktreeHint;
    };
    expect(await run("/x/other")).toEqual(hint);
    expect(await run("/x/wt")).toBe(null);
  });

  test("an agent hint lands carrying the standing worktree as prev", async () => {
    const hint = { path: "/x/wt", branch: "feat/x", via: "bash" as const };
    const agentHint = { path: "", branch: "", via: "agent" as const, label: "t" };
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ worktree_hint: hint })
          : n === 1
            ? poll({ worktree_hint: agentHint })
            : poll({ done: true, segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("go");
    expect(controller.getState().worktreeHint).toEqual({ ...agentHint, prev: hint });
  });

  test("worktree_failed withdraws a hint the page already holds, and its prev under an agent hint", async () => {
    const hint = { path: "/x/wt", branch: "feat/x", via: "bash" as const };
    const agentHint = { path: "", branch: "", via: "agent" as const, label: "t" };
    const run = async (steps: Array<Record<string, unknown>>) => {
      const { controller } = makeController({
        start: () => ({ run_id: "r1" }),
        poll: (_f, n) => (n < steps.length ? poll(steps[n]!) : poll({ done: true, segments: [text("ok")], text: "ok" })),
        history: () => ({ turns: [], transcript: null }),
      });
      await controller.sendMessage("go");
      return controller.getState().worktreeHint;
    };
    // The hint came in one window, its refusal in a later one.
    expect(await run([{ worktree_hint: hint }, { worktree_failed: ["/x/wt"] }])).toBe(null);
    expect(await run([{ worktree_hint: hint }, { worktree_failed: ["/x/other"] }])).toEqual(hint);
    // A failed path under an agent hint's prev goes; the agent hint stays.
    expect(await run([{ worktree_hint: hint }, { worktree_hint: agentHint }, { worktree_failed: ["/x/wt"] }])).toEqual(agentHint);
    // A failure and the agent hint in one window: no prev is carried from the failed path.
    expect(await run([{ worktree_hint: hint }, { worktree_hint: agentHint, worktree_failed: ["/x/wt"] }])).toEqual(agentHint);
  });

  test("withdrawing a hint reverts to the plain hint it replaced, across windows", async () => {
    const a = { path: "/x/a", branch: "feat/a", via: "bash" as const };
    const b = { path: "/x/b", branch: "feat/b", via: "bash" as const };
    const run = async (steps: Array<Record<string, unknown>>) => {
      const { controller } = makeController({
        start: () => ({ run_id: "r1" }),
        poll: (_f, n) => (n < steps.length ? poll(steps[n]!) : poll({ done: true, segments: [text("ok")], text: "ok" })),
        history: () => ({ turns: [], transcript: null }),
      });
      await controller.sendMessage("go");
      return controller.getState().worktreeHint;
    };
    expect(await run([{ worktree_hint: a }, { worktree_hint: b }, { worktree_failed: ["/x/b"] }])).toEqual(a);
    // Both failed: nothing stands.
    expect(await run([{ worktree_hint: a }, { worktree_hint: b }, { worktree_failed: ["/x/b", "/x/a"] }])).toBe(null);
  });

  test("removing the prev worktree under an agent hint drops only prev; a bare exit clears", async () => {
    const hint = { path: "/x/wt", branch: "feat/x", via: "bash" as const };
    const agentHint = { path: "", branch: "", via: "agent" as const, label: "t" };
    const run = async (exit: { removed?: string }) => {
      const { controller } = makeController({
        start: () => ({ run_id: "r1" }),
        poll: (_f, n) =>
          n === 0
            ? poll({ worktree_hint: hint })
            : n === 1
              ? poll({ worktree_hint: agentHint })
              : n === 2
                ? poll({ worktree_hint: { path: "", branch: "", via: "exit", ...exit } })
                : poll({ done: true, segments: [text("ok")], text: "ok" }),
        history: () => ({ turns: [], transcript: null }),
      });
      await controller.sendMessage("go");
      return controller.getState().worktreeHint;
    };
    expect(await run({ removed: "/x/wt" })).toEqual(agentHint);
    expect(await run({})).toBe(null);
    expect(await run({ removed: "/x/other" })).toEqual({ ...agentHint, prev: hint });
  });

  test("an equal worktree hint does not bump rev", async () => {
    const hint = { path: "../wt", branch: "feat/x", via: "bash" as const };
    const revs: number[] = [];
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        revs.push(controller.getState().rev);
        return n < 3 ? poll({ worktree_hint: { ...hint } }) : poll({ done: true, segments: [text("ok")], text: "ok" });
      },
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("go");
    // Poll 0 lands the hint; polls 1..3 repeat it. Any rev change between
    // them comes from the poll's other fields, so compare against a run
    // that sends no hint at all.
    expect(controller.getState().worktreeHint).toEqual(hint);
    const baseline: number[] = [];
    const other = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        baseline.push(other.controller.getState().rev);
        return n < 3 ? poll({}) : poll({ done: true, segments: [text("ok")], text: "ok" });
      },
      history: () => ({ turns: [], transcript: null }),
    });
    await other.controller.sendMessage("go");
    const delta = (a: number[]) => a[a.length - 1]! - a[1]!;
    expect(delta(revs)).toBe(delta(baseline));
  });

  test("history seeds the worktree hint after the tasks are cleared", async () => {
    const hint = { path: "../wt", branch: "feat/x", via: "enter" as const };
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null, worktree_hint: hint }) as never,
    });
    await controller.openSession("s1");
    expect(controller.getState().worktreeHint).toEqual(hint);
  });

  test("a different run's empty list clears the last run's", async () => {
    let run = 0;
    const { controller } = makeController({
      start: () => ({ run_id: "r" + ++run }),
      poll: (f) =>
        f.run_id === "r1"
          ? poll({ done: true, tasks: [T("a", "completed")], segments: [text("ok")], text: "ok" })
          : poll({ done: true, segments: [text("ok2")], text: "ok2" }),
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("one");
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["a"]);
    await controller.sendMessage("two");
    expect(controller.getState().tasks).toEqual([]);
    expect(controller.getState().tasksRunId).toBe("r2");
  });

  test("a restore with no open turn but a live host owns the list by `tasks_run`", async () => {
    const { controller } = makeController({
      history: () => ({
        turns: [],
        transcript: null,
        live_run: "",
        tasks_run: "r1",
        tasks: [T("h", "running")],
      }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
    });
    await controller.openSession("s9");
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["h"]);
    expect(controller.getState().tasksRunId).toBe("r1");
  });

  test("a follow-up on a newer host keeps the job an older host holds, and watches it through the turn", async () => {
    // Akshil, 2026-10-19: the chat reopened on its folder starts a second
    // host (r2) while r1 still runs the job. r2's empty polls say nothing
    // about r1's job; r1's own `tasks` answer ends it.
    let during: { ids: string[]; owner: string | null } | null = null;
    let ended = false;
    const { controller, agent } = makeController({
      history: () => ({ turns: [], transcript: null, live_run: "", tasks_run: "r1", tasks: [T("h", "running")] }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
      start: () => ({ run_id: "r2" }),
      poll: (_f, n) => {
        if (n === 1) {
          const st = controller.getState();
          during = { ids: st.tasks.map((t) => t.id), owner: st.tasksRunId };
        }
        return n < 2 ? poll({}) : poll({ done: true, segments: [text("ok")], text: "ok" });
      },
      tasks: () =>
        ended
          ? { tasks: [{ ...T("h"), status: "killed" as const }], tasks_pending: false, host_alive: true }
          : { tasks: [T("h", "running")], tasks_pending: true, host_alive: true },
    });
    await controller.openSession("s9");
    await controller.sendMessage("go");
    expect(during as unknown).toEqual({ ids: ["h"], owner: "r1" });
    expect(controller.getState().tasksRunId).toBe("r1");
    expect(controller.getState().tasks[0]!.status).toBe("running");
    ended = true;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(agent.of("tasks").length).toBeGreaterThan(0);
    expect(agent.of("tasks").every((c) => c.fields.run_id === "r1")).toBe(true);
    expect(controller.getState().tasks[0]!.status).toBe("killed");
  });

  test("CodeRabbit: the older host's ended row does not linger through the newer run's polls", async () => {
    let lap: string[] = [];
    const ended = { ...T("h"), status: "killed" as const, ended_at: Date.now() / 1000 };
    const { controller } = makeController({
      history: () => ({ turns: [], transcript: null, live_run: "", tasks_run: "r1", tasks: [ended] }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
      start: () => ({ run_id: "r2" }),
      poll: (_f, n) => {
        if (n === 1) lap = controller.getState().tasks.map((t) => t.id);
        return n < 2 ? poll({}) : poll({ done: true, segments: [text("ok")], text: "ok" });
      },
    });
    await controller.openSession("s9");
    await controller.sendMessage("go");
    expect(lap).toEqual([]);
  });

  test("a restore lands history's tasks", async () => {
    const { controller } = makeController({
      history: () => ({ turns: [], transcript: null, live_run: "", tasks: [T("h", "completed")] }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
    });
    await controller.openSession("s9");
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["h"]);
    expect(controller.getState().tasksRunId).toBe(null);
  });

  test("review #4: the owning run ending downgrades its active tasks to unknown", async () => {
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) =>
        n === 0
          ? poll({ tasks: [T("live"), { ...T("held"), status: "paused" }, T("done", "completed")] })
          : poll({ done: true, segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
    });
    await controller.sendMessage("go");
    const byId = Object.fromEntries(controller.getState().tasks.map((t) => [t.id, t]));
    expect(byId.live!.status).toBe("unknown");
    expect(byId.live!.ended_at).toBe(null);
    expect(byId.held!.status).toBe("unknown");
    expect(byId.done!.status).toBe("completed");
  });

  test("review #2/#3: a refresh with nothing live publishes exactly history's list, owned by no run", async () => {
    let n = 0;
    let refreshing = false;
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks: [T("a", "completed")], segments: [text("ok")], text: "ok" }),
      history: () =>
        !refreshing
          ? { turns: [], transcript: null }
          : { turns: [], transcript: { path: "/p", mtime: ++n, size: 1 }, live_run: "", tasks: [] },
    });
    await controller.sendMessage("go");
    expect(controller.getState().tasksRunId).toBe("r1");
    refreshing = true;
    await controller.refreshHistory("s1");
    expect(controller.getState().tasks).toEqual([]);
    expect(controller.getState().tasksRunId).toBe(null);
  });

  test("review #2/#3: a refresh under ANOTHER live run is owned by that run, never the old id", async () => {
    let n = 0;
    let refreshing = false;
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks: [T("a", "completed")], segments: [text("ok")], text: "ok" }),
      history: () =>
        !refreshing
          ? { turns: [], transcript: null }
          : { turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: ++n, size: 1 }, live_run: "r2", tasks: [T("b")] },
      live_run: () => ({ run_id: "" }),
    });
    await controller.sendMessage("go");
    refreshing = true;
    await controller.refreshHistory("s1");
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["b"]);
    expect(controller.getState().tasksRunId).toBe("r2");
  });

  test("a refresh about the run already drawn keeps its list through an empty answer", async () => {
    let n = 0;
    let refreshing = false;
    const { controller } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks: [T("a", "completed")], segments: [text("ok")], text: "ok" }),
      history: () =>
        !refreshing
          ? { turns: [], transcript: null }
          : { turns: [{ role: "user" as const, text: "go", uuid: "u1" }], transcript: { path: "/p", mtime: ++n, size: 1 }, live_run: "r1", tasks: [] },
      live_run: () => ({ run_id: "" }),
    });
    await controller.sendMessage("go");
    refreshing = true;
    await controller.refreshHistory("s1");
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["a"]);
    expect(controller.getState().tasksRunId).toBe("r1");
  });

  /** Let the host watch's sleep → `tasks` → publish laps run (sleep is instant here). */
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  test("Akshil 2026-10-18: a turn that ends with a live job keeps the row live, then ends it when the HOST says so", async () => {
    const SH = { ...T("sh"), kind: "shell" as const };
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks_pending: true, tasks: [SH], segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
      tasks: (_f, n) =>
        n === 0
          ? { tasks: [SH], tasks_pending: true, host_alive: true }
          : { tasks: [{ ...SH, status: "completed", ended_at: 5 }], tasks_pending: false, host_alive: true },
    });
    await controller.sendMessage("go");
    await settle();
    // Asked of THIS run, and only until nothing is pending.
    expect(agent.of("tasks").map((c) => c.fields.run_id)).toEqual(["r1", "r1"]);
    const sh = controller.getState().tasks[0]!;
    expect([sh.status, sh.ended_at]).toEqual(["completed", 5]);
    expect(controller.getState().tasksRunId).toBe("r1");
  });

  test("the host watch rides out a failed ask or two, and asks once per run+seat", async () => {
    const SH = { ...T("sh"), kind: "shell" as const };
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks_pending: true, tasks: [SH], segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
      tasks: (_f, n) => {
        if (n < 2) throw new Error("socket dropped");
        return { tasks: [{ ...SH, status: "completed", ended_at: 5 }], tasks_pending: false, host_alive: true };
      },
    });
    await controller.sendMessage("go");
    await settle();
    expect(agent.of("tasks")).toHaveLength(3);
    expect(controller.getState().tasks[0]!.status).toBe("completed");
  });

  test("Bugbot 4307278676: a history refresh saying nothing live leaves the watched rows (and the watch) alone", async () => {
    const SH = { ...T("sh"), kind: "shell" as const };
    let n = 0;
    let refreshing = false;
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks_pending: true, tasks: [SH], segments: [text("ok")], text: "ok" }),
      history: () =>
        !refreshing
          ? { turns: [], transcript: null }
          : { turns: [], transcript: { path: "/p", mtime: ++n, size: 1 }, live_run: "", tasks: [] },
      tasks: () => ({ tasks: [SH], tasks_pending: true, host_alive: true }),
    });
    await controller.sendMessage("go");
    await settle();
    refreshing = true;
    await controller.refreshHistory("s1");
    expect(controller.getState().tasks.map((t) => t.id)).toEqual(["sh"]);
    expect(controller.getState().tasksRunId).toBe("r1");
    // …and the watch is still asking the host.
    const asked = agent.of("tasks").length;
    await settle();
    expect(agent.of("tasks").length).toBeGreaterThan(asked);
    controller.newChat();
  });

  test("a watch cannot be stranded: a loop that retires it without ever polling tasks still sees the host's death end the rows", async () => {
    // The old host r1 holds a running row; a send opens r2, whose first poll
    // is an unknown-run refusal (no tasks block at all), so the loop-seat
    // change retired r1's watch and nothing started another.
    let r1Alive = true;
    const { controller, agent } = makeController({
      history: () => ({ turns: [], transcript: null, live_run: "", tasks_run: "r1", tasks: [T("h", "running")] }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
      start: () => ({ run_id: "r2" }),
      poll: () => unknownRunPoll(),
      tasks: () =>
        r1Alive
          ? { tasks: [T("h", "running")], tasks_pending: true, host_alive: true }
          : { tasks: [{ ...T("h"), status: "killed" as const }], tasks_pending: false, host_alive: false },
    });
    await controller.openSession("s9");
    await controller.sendMessage("go");
    await settle();
    expect(controller.getState().tasksRunId).toBe("r1");
    expect(controller.getState().tasks[0]!.status).toBe("running");
    r1Alive = false;
    await settle();
    expect(agent.of("tasks").every((c) => c.fields.run_id === "r1")).toBe(true);
    expect(controller.getState().tasks.every((t) => t.status !== "running")).toBe(true);
  });

  test("a host whose run dir is gone ends the rows instead of leaving them live", async () => {
    const { controller } = makeController({
      history: () => ({ turns: [], transcript: null, live_run: "", tasks_run: "r1", tasks: [T("h", "running")] }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
      tasks: () => ({ error: "unknown run_id" }),
    });
    await controller.openSession("s9");
    await settle();
    expect(controller.getState().tasks.every((t) => t.status !== "running")).toBe(true);
  });

  test("a host that dies under the watch downgrades the live rows, the one case that still does", async () => {
    const SH = { ...T("sh"), kind: "shell" as const };
    const { controller, agent } = makeController({
      start: () => ({ run_id: "r1" }),
      poll: () => poll({ done: true, tasks_pending: true, tasks: [SH], segments: [text("ok")], text: "ok" }),
      history: () => ({ turns: [], transcript: null }),
      tasks: () => ({ tasks: [SH], tasks_pending: false, host_alive: false }),
    });
    await controller.sendMessage("go");
    await settle();
    expect(agent.of("tasks")).toHaveLength(1);
    expect(controller.getState().tasks[0]!.status).toBe("unknown");
  });

  test("a reload onto a live host with live rows watches it too; leaving the conversation stops the watch", async () => {
    const { controller, agent } = makeController({
      history: () => ({ turns: [], transcript: null, live_run: "", tasks_run: "r1", tasks: [T("h", "running")] }),
      live_run: () => ({ run_id: "" }),
      live_host: () => ({ run_id: "" }),
      tasks: () => ({ tasks: [T("h", "running")], tasks_pending: true, host_alive: true }),
    });
    await controller.openSession("s9");
    await settle();
    expect(agent.of("tasks").length).toBeGreaterThan(0);
    controller.newChat();
    const asked = agent.of("tasks").length;
    await settle();
    expect(agent.of("tasks").length).toBeLessThanOrEqual(asked + 1);
    expect(controller.getState().tasks).toEqual([]);
  });

  test("Bugbot: a done poll with tasks_pending keeps a running monitor running; without it, unknown", async () => {
    const MON = { ...T("m"), kind: "monitor" as const, type: "monitor_mcp", events: 2 };
    for (const pending of [true, false]) {
      const { controller } = makeController({
        start: () => ({ run_id: "r1" }),
        poll: () =>
          poll({ done: true, tasks_pending: pending, tasks: [MON], segments: [text("ok")], text: "ok" }),
        history: () => ({ turns: [], transcript: null }),
      });
      await controller.sendMessage("go");
      const m = controller.getState().tasks[0]!;
      expect([pending, m.status]).toEqual([pending, pending ? "running" : "unknown"]);
      expect(m.ended_at).toBe(null);
      expect(controller.getState().tasksRunId).toBe("r1");
    }
  });
});

describe("the working clock survives a reload (server stamp)", () => {
  test("a poll's turn_started_at sets working.startedAt with empty sessionStorage", async () => {
    // `now` is fixed at 1000 ms here, so a stamp of 0.4 s is 600 ms in the past.
    const seen: number[] = [];
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 1) seen.push(controller.getState().working?.startedAt ?? -1);
        return n <= 1
          ? poll({ turn_started_at: 0.4, segments: [text("still going")] })
          : poll({ done: true, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(seen).toEqual([400]);
  });

  test("a 0 stamp keeps the local clock", async () => {
    const seen: number[] = [];
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => {
        if (n === 1) seen.push(controller.getState().working?.startedAt ?? -1);
        return n <= 1
          ? poll({ turn_started_at: 0, segments: [text("still going")] })
          : poll({ done: true, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(seen).toEqual([1000]);
  });
});

describe("the page-minted client id rides the wire and comes back", () => {
  test("start and follow-up send carry client_uuid; delivery reports the id", async () => {
    const SHOTS = "<pane-shot>\n[]\n</pane-shot>";
    const delivered: string[] = [];
    let controller!: ChatController;
    const agent = fakeAgent({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) await controller.sendFollowUp("more", { clientId: "id-follow", blocks: [SHOTS] });
        return poll({ done: n > 0 });
      },
    });
    controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      wallClock: () => 1_000,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
      onSendDelivered: (id) => delivered.push(id),
    });
    await controller.sendMessage("go", { clientId: "id-start", blocks: [SHOTS] });
    expect(agent.of("start")[0]!.fields.client_uuid).toBe("id-start");
    expect(agent.of("send")[0]!.fields.client_uuid).toBe("id-follow");
    expect(agent.of("start")[0]!.fields.typed).toBe("go");
    expect(agent.of("send")[0]!.fields.typed).toBe("more");
    expect(delivered).toEqual(["id-start", "id-follow"]);
    controller.dispose();
  });

  test("a send that is refused echoes the id back on returned", async () => {
    const returned: { clientId?: string }[] = [];
    const agent = fakeAgent({
      start: () => {
        throw new AgentError({ message: "boom" });
      },
    });
    const controller = createChatController({
      file: "/proj/app.py",
      params: createMemoryParamsStore(),
      run: agent.run,
      sleep: () => Promise.resolve(),
      now: () => 1_000,
      wallClock: () => 1_000,
      model: () => "sonnet",
      effort: () => "high",
      hasPane: () => true,
      onSendReturned: (info) => returned.push(info),
    });
    await controller.sendMessage("go", { clientId: "id-x" });
    expect(returned.map((r) => r.clientId)).toEqual(["id-x"]);
    controller.dispose();
  });
});

describe("one host, many turns: a turn the page has not streamed is attached again", () => {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const finishedTurn = (n: number) =>
    poll({ done: true, session_id: "s1", out_size: 100, segments: [text("first")], text: "first" });

  test("a woken turn on a run this page already streamed streams", async () => {
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => (n === 0 ? finishedTurn(n) : poll({ done: true, session_id: "s1", out_size: 400, segments: [text("woken")], text: "woken" })),
      live_run: () => ({ run_id: "r1", turn_at: 100 }),
      history: () => ({ turns: [], transcript: null }),
    });
    await made.controller.sendMessage("go");
    expect(made.agent.of("poll").length).toBe(1);
    await made.controller.adoptLiveRun("s1", { laps: 1, quiet: true });
    expect(made.agent.of("poll").length).toBeGreaterThan(1);
    expect(made.controller.getState().working).toBeNull();
    made.controller.dispose();
  });

  test("the turn just streamed is not attached again, trailing rows or not (turn_at null)", async () => {
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      poll: (_f, n) => finishedTurn(n),
      live_run: () => ({ run_id: "r1", turn_at: null }),
      history: () => ({ turns: [], transcript: null }),
    });
    await made.controller.sendMessage("go");
    await made.controller.adoptLiveRun("s1", { laps: 1, quiet: true });
    expect(made.agent.of("poll").length).toBe(1);
    made.controller.dispose();
  });

  test("a send-now's queued turn is looked for as soon as the abort ends the loop", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      send_now: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("urgent", { clientId: "id-urgent" });
          await settle();
          await controller.sendQueuedNow();
          return finishedTurn(n);
        }
        return poll({ done: true, session_id: "s1", out_size: 500, segments: [text("urgent reply")], text: "urgent reply" });
      },
      live_run: () => ({ run_id: "r1", turn_at: 100 }),
      history: () => ({ turns: [], transcript: null }),
    });
    controller = made.controller;
    await controller.sendMessage("go");
    await settle();
    expect(made.agent.of("send_now").length).toBe(1);
    expect(made.agent.of("live_run").length).toBeGreaterThan(0);
    expect(made.agent.of("poll").length).toBeGreaterThan(1);
    controller.dispose();
  });
});

describe("queued lines follow the server's inbox", () => {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const held = (...uuids: string[]) =>
    uuids.map((uuid, i) => ({ id: `i${i}`, text: "again", uuid }));

  test("two identical lines stay two entries, each keyed by its own id", async () => {
    let controller!: ChatController;
    const seen: string[][] = [];
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("again", { clientId: "u1" });
          await controller.sendFollowUp("again", { clientId: "u2" });
          return poll({ inbox: held("u1", "u2") });
        }
        seen.push(controller.getState().queued);
        if (n === 1) return poll({ inbox: held("u2") });
        seen.push(controller.getState().queued);
        return poll({ done: true, inbox: [] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    // After the first poll both are held; once the server drops u1 only u2 is.
    expect(seen[0]).toEqual(["again", "again"]);
    expect(seen[1]).toEqual(["again"]);
  });

  test("a loop's end does not wipe lines the server still holds", async () => {
    let controller!: ChatController;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) await controller.sendFollowUp("later", { clientId: "u1" });
        return poll({ done: n > 0, inbox: [{ id: "i0", text: "later", uuid: "u1" }] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(controller.getState().queued).toEqual(["later"]);
    expect(controller.getState().inbox.map((m) => m.uuid)).toEqual(["u1"]);
  });

  test("after the loop ends the inbox is re-read until the host settles it", async () => {
    let controller!: ChatController;
    let host: "holds" | "gone" = "holds";
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      poll: async (_f, n) => {
        if (n === 0) await controller.sendFollowUp("later", { clientId: "u1" });
        return poll({
          done: n > 0,
          session_id: "s1",
          inbox: [{ id: "i0", text: "later", uuid: "u1" }],
        });
      },
      history: () =>
        host === "holds"
          ? { turns: [], transcript: null, live_run: "r1", inbox: [{ id: "i0", text: "later", uuid: "u1" }] }
          : { turns: [], transcript: null, live_run: "" },
      live_run: () => ({ run_id: "" }),
    });
    controller = made.controller;
    await controller.sendMessage("go");
    await settle();
    expect(controller.getState().inbox.map((m) => m.uuid)).toEqual(["u1"]);
    // The host died holding the line: the next read says nothing is live.
    host = "gone";
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(controller.getState().inbox).toEqual([]);
    expect(controller.getState().queued).toEqual([]);
    controller.dispose();
  });

  test("a history refresh republishes the live run's inbox", async () => {
    const made = makeController({
      history: () => ({
        turns: [],
        transcript: null,
        live_run: "r1",
        inbox: [{ id: "i0", text: "later", uuid: "u1" }],
      }),
      live_run: () => ({ run_id: "" }),
    });
    await made.controller.refreshHistory("s1");
    await settle();
    expect(made.controller.getState().inbox.map((m) => m.uuid)).toEqual(["u1"]);
  });

  test("a refused send-now says so", async () => {
    let controller!: ChatController;
    let said = false;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      send_now: () => ({ error: "no live session" }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("urgent", { clientId: "u1" });
          expect(await controller.sendQueuedNow()).toBe(false);
          said = controller.getState().turns.some((t) => JSON.stringify(t).includes("Couldn't send that now"));
        }
        return poll({ done: n > 0, inbox: [{ id: "i0", text: "urgent", uuid: "u1" }] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(said).toBe(true);
  });

  test("↑ takes the newest held line back: its bubble and queue entry go", async () => {
    let controller!: ChatController;
    let back = null as string | null;
    let twice = "unset" as string | null;
    let after = null as { queued: number; bubble: boolean; inbox: number } | null;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      unqueue: () => ({ cancelled: true, text: "later typed" }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("first", { clientId: "u1" });
          await controller.sendFollowUp("later", { clientId: "u2" });
          await settle();
          // A second ↑ while the first is still asking does nothing: it would
          // otherwise take "first" too once "later" is gone.
          [back, twice] = await Promise.all([controller.unqueueNewest(), controller.unqueueNewest()]);
          const s = controller.getState();
          after = {
            queued: s.queued.length,
            bubble: s.turns.some((t) => t.role === "user" && t.text === "later"),
            inbox: s.inbox.length,
          };
        }
        return poll({ done: n > 0 });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("unqueue")[0]?.fields).toMatchObject({ run_id: "r1", client_uuid: "u2" });
    expect(made.agent.of("unqueue")).toHaveLength(1);
    expect(back).toBe("later");
    expect(twice).toBeNull();
    expect(after).toEqual({ queued: 1, bubble: false, inbox: 0 });
    controller.dispose();
  });

  test("a line the run already read stays queued", async () => {
    let controller!: ChatController;
    let back = "unset" as string | null;
    let kept = null as string[] | null;
    const made = makeController({
      start: () => ({ run_id: "r1" }),
      send: () => ({ sent: true as const }),
      unqueue: () => ({ cancelled: false }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("later", { clientId: "u1" });
          await settle();
          back = await controller.unqueueNewest();
          // Captured here, asserted below: a throw inside the poll handler
          // becomes controller error state, not a failed test.
          kept = [...controller.getState().queued];
        }
        return poll({ done: n > 0 });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(back).toBeNull();
    expect(kept).toEqual(["later"]);
    controller.dispose();
  });
});

describe("pollDelay", () => {
  test("a hidden document polls slower, never stops", () => {
    expect(pollDelay(false)).toBe(POLL_MS);
    expect(pollDelay(true)).toBeGreaterThan(POLL_MS);
    expect(Number.isFinite(pollDelay(true))).toBe(true);
  });
});
