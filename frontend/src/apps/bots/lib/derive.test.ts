import { describe, expect, test } from "bun:test";
import type { Bot, BotEvent } from "./api";
import { BOT_ROLES, botStuck, lastTs, runningStatusText, statusLabel } from "./derive";

const bot = (p: Partial<Bot>): Bot => ({ id: "b", name: "b", model: "sonnet", effort: "low", status: "idle", seq: 0, events: [], ...p });

describe("statusLabel", () => {
  test("running shows the step, and the cap when there is one", () => {
    expect(statusLabel(bot({ status: "running", step: 12 }))).toBe("running · step 12");
    expect(statusLabel(bot({ status: "running", step: 12, step_cap: 60 }))).toBe("running · step 12");  // step_cap is a safety limit, not a plan: never shown
    expect(statusLabel(bot({ status: "running" }))).toBe("running · step 0");
  });
  test("other states ignore the cap", () => {
    expect(statusLabel(bot({ status: "waiting", step_cap: 60 }))).toBe("waiting for you");
    expect(statusLabel(bot({ status: "idle" }))).toBe("idle · browser off");
    expect(statusLabel(bot({ status: "idle", browser: { running: true } }))).toBe("idle");
  });
  test("an expert has no browser: never 'browser off'", () => {
    expect(statusLabel(bot({ kind: "expert", status: "idle" }))).toBe("idle");
    expect(statusLabel(bot({ kind: "expert", status: "running", step: 2 }))).toBe("running · step 2");
  });
});

describe("notes", () => {
  const ev = (seq: number, role: BotEvent["role"]): BotEvent => ({ seq, ts: seq, role, text: "t" });
  test("a note is not a card subtitle but counts as activity, like an action", () => {
    expect(BOT_ROLES.includes("note")).toBe(false);
    expect(lastTs([ev(1, "thought"), ev(5, "note"), ev(9, "system")])).toBe(5);
  });
});

describe("runningStatusText", () => {
  const now = 1_000_000_000_000;
  const run = (p: Partial<Bot>) => bot({ status: "running", step: 2, ...p });
  test("shows what the bot is doing, with the time once it is 5 s or more", () => {
    expect(runningStatusText(run({ doing: "thinking", doing_since: now / 1000 - 2 }), 0, now)).toBe("running · step 2 · thinking");
    expect(runningStatusText(run({ doing: "thinking", doing_since: now / 1000 - 90 }), 0, now)).toBe("running · step 2 · thinking · 1 min");
    expect(runningStatusText(run({ doing: "writing", doing_since: now / 1000 - 12 }), 0, now)).toBe("running · step 2 · writing a reply · 12s");
    expect(runningStatusText(run({ step: 3, doing: "search the web for RL", doing_since: now / 1000 - 7 }), 0, now)).toBe("running · step 3 · search the web for RL · 7s");
  });
  test("falls back to last step when the engine reports no doing", () => {
    expect(runningStatusText(run({}), now / 1000 - 180, now)).toBe("running · step 2 · last step 3 min ago");
    expect(runningStatusText(run({}), now / 1000 - 10, now)).toBe("running · step 2");
  });
  test("calls out queued messages", () => {
    expect(runningStatusText(run({ doing: "thinking", inbox_n: 1 }), 0, now)).toBe("running · step 2 · thinking · your message is queued for its next step");
    expect(runningStatusText(run({ inbox_n: 3 }), 0, now)).toBe("running · step 2 · 3 messages are queued for its next step");
  });
  test("waiting and idle keep their own text", () => {
    expect(runningStatusText(bot({ status: "waiting", doing: "thinking" }), 0, now)).toBe("Waiting for you · answer, sign in or approve above");
    expect(runningStatusText(bot({ status: "idle" }), 0, now)).toBe("");
  });
});

describe("botStuck (D1655)", () => {
  const ev = (seq: number, role: BotEvent["role"], text: string, more: Partial<BotEvent> = {}): BotEvent => ({ seq, ts: seq, role, text, ...more });
  const typed = [ev(1, "user", "find a laptop"), ev(2, "thought", "looking"), ev(3, "error", "boom")];
  test("only an error shows the banner", () => {
    for (const status of ["idle", "running", "waiting", "paused"] as const) expect(botStuck(bot({ status, note: "x", task: "y" }), typed)).toBeNull();
    expect(botStuck(undefined)).toBeNull();
  });
  test("the error's own words when the bot kept them, one line", () => {
    expect(botStuck(bot({ status: "error", note: "TimeoutError:\n  page never loaded", task: "find a laptop" }), typed)).toEqual({
      line: "Stopped with an error: TimeoutError: page never loaded", retry: "find a laptop",
    });
    expect(botStuck(bot({ status: "error", note: "  ", task: "find a laptop" }))?.line).toBe("This bot stopped with an error.");
  });
  test("Retry re-sends the typed line's full text, only when it is the failed task itself", () => {
    const err = (task?: string) => bot({ status: "error", note: "boom", task });
    expect(botStuck(err("find a laptop"), typed)?.retry).toBe("find a laptop");
    expect(botStuck(err("find a laptop"), [ev(1, "user", "find a laptop", { via: { kind: "web", addr: "" } }), ev(2, "error", "boom")])?.retry).toBe("find a laptop");
    // The label alone is never sent: no events (not loaded yet), no task text.
    expect(botStuck(err("find a laptop"))?.retry).toBeNull();
    expect(botStuck(err(undefined), typed)?.retry).toBeNull();
    expect(botStuck(err("  "), typed)?.retry).toBeNull();
  });
  test("no Retry when the task's origin is not a plain send typed here", () => {
    const err = (task: string) => bot({ status: "error", note: "boom", task });
    // A routine, a hand-off, an app or a text: the line carries where it came from.
    for (const kind of ["routine", "handoff", "app", "imessage"])
      expect(botStuck(err("check prices"), [ev(1, "user", "check prices", { via: { kind, addr: "x" } }), ev(2, "error", "boom")])?.retry).toBeNull();
    // A reply reached the model with the quote above it, so its words alone are not what ran.
    expect(botStuck(err("yes that one"), [ev(1, "user", "yes that one", { reply: { seq: 0, role: "thought", text: "which?" } }), ev(2, "error", "boom")])?.retry).toBeNull();
    // A setup task ("Sign in to …") writes no user line: the newest one is older and is not its label.
    expect(botStuck(err("Sign in to Google"), typed)?.retry).toBeNull();
    // Several queued messages ran as one task labelled by the first: the newest line is not the label.
    expect(botStuck(err("first"), [ev(1, "user", "first"), ev(2, "user", "second"), ev(3, "error", "boom")])?.retry).toBeNull();
    // The typed line was an instruction to a task that then finished; a later task (labelled the same) failed.
    expect(botStuck(err("find a laptop"), [ev(1, "user", "find a laptop"), ev(2, "done", "found"), ev(3, "error", "boom")])?.retry).toBeNull();
  });
});
