// REPRO (queue-drops, 2026-12-04): follow-ups typed while a reply streams are
// lost. These tests describe the behaviour we WANT and fail on origin/main.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const { createChatController } = await import("./run-controller");
const { createMemoryParamsStore } = await import("../params/store");
const { resetFlagsForTests, setPrefsDeadlineForTests } = await import("../feature-flag");

beforeAll(() => {
  resetFlagsForTests();
  setPrefsDeadlineForTests(1);
});
afterAll(() => {
  setPrefsDeadlineForTests();
});

import type { runAgent } from "./agent";
import type { PollResponse, Segment } from "./types";

type Handler = (fields: Record<string, unknown>, call: number) => unknown | Promise<unknown>;

function fakeAgent(handlers: Record<string, Handler>) {
  const calls: { action: string; fields: Record<string, unknown> }[] = [];
  const counts: Record<string, number> = {};
  const run = ((action: string, fields: Record<string, unknown>) => {
    calls.push({ action, fields });
    const n = (counts[action] = (counts[action] || 0) + 1) - 1;
    const h = handlers[action];
    if (!h) return Promise.resolve({});
    return Promise.resolve(h(fields, n));
  }) as unknown as typeof runAgent;
  return { run, calls, of: (action: string) => calls.filter((c) => c.action === action) };
}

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
    activity: { tool: null, tools_open: 0, tool_input_bytes: 0, thinking_tokens: 0, hook: "", tasks: [], agent_rows: 0 },
    segments: [],
    ...over,
  };
}
const text = (t: string): Segment & { text: string } => ({ kind: "text", text: t });

function makeController(handlers: Record<string, Handler>, appStateBlock?: () => Promise<string>) {
  const agent = fakeAgent(handlers);
  const returned: { text: string; refused?: boolean }[] = [];
  const controller = createChatController({
    ...(appStateBlock ? { appStateBlock } : {}),
    file: "/proj/app.py",
    params: createMemoryParamsStore(),
    run: agent.run,
    sleep: () => Promise.resolve(),
    now: () => 1_000,
    wallClock: () => 1_000,
    model: () => "sonnet",
    effort: () => "high",
    hasPane: () => true,
    onStranded: () => {},
    onSendReturned: (info) => returned.push(info),
  });
  return { controller, agent, returned };
}

describe("queue drops: a follow-up typed in a reply's last seconds", () => {
  test("the turn ends while the follow-up is being composed: it still reaches the agent", async () => {
    // Real timeline: Enter while status=running → dispatchSend routes it to
    // `sendFollowUp` (not parked, so no `orStart`). Before `sendFollowUp` reads
    // `activeRun` it awaits admission flag + beginSend (pane photograph) +
    // `appStateBlock()` + terminal hint — seconds on a busy page. The CLI
    // finishes its turn in that window (it never saw the line), pollLoop's
    // `finally` clears `activeRun`, and the follow-up road gives up with
    // "Could not send: no run to attach this message to." even though the host
    // is still alive for another 30 s (`_IDLE_REAP_SECONDS`).
    let releaseState!: () => void;
    const stateGate = new Promise<void>((r) => (releaseState = r));
    let stateCalls = 0;
    let controller!: ReturnType<typeof makeController>["controller"];
    let followUp: Promise<void> | null = null;
    const made = makeController(
      {
        start: (_f, n) => ({ run_id: n === 0 ? "r1" : "r2", session_id: "s1" }),
        live_host: () => ({ run_id: "r1" }),
        send: () => ({ sent: true }),
        poll: async (f, n) => {
          if (f.run_id === "r1" && n === 0) {
            // Typed while the reply is still streaming.
            followUp = controller.sendFollowUp("late line");
            return poll({ segments: [text("almost done")] });
          }
          if (f.run_id === "r1") {
            // The turn ends (the CLI never got "late line")…
            setTimeout(releaseState, 0); // …and only now does the app-state read answer.
            return poll({ done: true, segments: [text("almost done")] });
          }
          return poll({ done: true, segments: [text("second reply")] });
        },
      },
      async () => {
        stateCalls++;
        if (stateCalls === 2) await stateGate; // the follow-up's own app-state read
        return "";
      },
    );
    controller = made.controller;
    await controller.sendMessage("go");
    await followUp;
    await new Promise((r) => setTimeout(r, 20));
    const reachedAgent =
      made.agent.of("send").some((c) => String(c.fields.message).includes("late line"))
      || made.agent.of("start").some((c) => String(c.fields.message).includes("late line"));
    // FAILS on origin/main: no send, no start; trouble = "no run to attach".
    expect(controller.getState().trouble?.message ?? "").not.toContain("no run to attach");
    expect(reachedAgent).toBe(true);
  });

  test("a direct follow-up the server turned away is handed back REFUSED (so the page keeps the words)", async () => {
    // `_send` → {"error":"no live session"} (host reaped) / "stop in progress".
    // `giveBack` drops the bubble and calls `returnSend(text, opts)` WITHOUT
    // `refused`, and ClaudeChat's `onSendReturned` only keeps the words when
    // `refused` is set or the line was a parked one — so a typed follow-up is
    // in no bubble, no queue, no box and no journal: gone, with a red card.
    let controller!: ReturnType<typeof makeController>["controller"];
    const made = makeController({
      start: () => ({ run_id: "r1", session_id: "s1" }),
      send: () => ({ error: "no live session" }),
      poll: async (_f, n) => {
        if (n === 0) {
          await controller.sendFollowUp("my words");
          return poll({ segments: [text("still going")] });
        }
        return poll({ done: true, segments: [text("still going")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.returned.map((r) => r.text)).toEqual(["my words"]);
    // FAILS on origin/main: refused is undefined.
    expect(made.returned[0]!.refused).toBe(true);
  });

  test("follow-ups POST in the order they were handed over, even when the first composes slower", async () => {
    let calls = 0;
    let controller!: ReturnType<typeof makeController>["controller"];
    let a: Promise<void> | null = null;
    let b: Promise<void> | null = null;
    const made = makeController(
      {
        start: () => ({ run_id: "r1", session_id: "s1" }),
        send: () => ({ sent: true }),
        poll: async (_f, n) => {
          if (n === 0) {
            a = controller.sendFollowUp("A");
            b = controller.sendFollowUp("B");
            await Promise.all([a, b]);
            return poll({ segments: [text("still going")] });
          }
          return poll({ done: true, segments: [text("done")] });
        },
      },
      async () => {
        calls++;
        // The first follow-up's app state (call 2) takes longer than the second's.
        if (calls === 2) await new Promise((r) => setTimeout(r, 40));
        return "";
      },
    );
    controller = made.controller;
    await controller.sendMessage("go");
    expect(made.agent.of("send").map((c) => c.fields.message)).toEqual(["A", "B"]);
  });

  test("a gone host (`no live session`) after the run ended opens a fresh turn on the same bubble", async () => {
    let controller!: ReturnType<typeof makeController>["controller"];
    let followUp: Promise<void> | null = null;
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((r) => (releaseSend = r));
    const made = makeController({
      start: (_f, n) => ({ run_id: n === 0 ? "r1" : "r2", session_id: "s1" }),
      live_host: () => ({ run_id: "" }),
      send: async () => {
        await sendGate;
        return { error: "no live session" };
      },
      poll: async (f, n) => {
        if (f.run_id === "r1" && n === 0) {
          followUp = controller.sendFollowUp("late line");
          return poll({ segments: [text("almost")] });
        }
        if (f.run_id === "r1") {
          setTimeout(releaseSend, 0);
          return poll({ done: true, segments: [text("almost")] });
        }
        return poll({ done: true, segments: [text("second")] });
      },
    });
    controller = made.controller;
    await controller.sendMessage("go");
    await followUp;
    await new Promise((r) => setTimeout(r, 20));
    expect(made.agent.of("start").map((c) => String(c.fields.message))).toEqual(["go", "late line"]);
    expect(made.returned).toEqual([]);
    expect(controller.getState().trouble).toBeNull();
  });
});
