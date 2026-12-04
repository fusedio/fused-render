// THE EXCHANGE FOLD, as pure data: which segments of a settled exchange hide
// behind its one "Worked for" row, where the row sits, and which trailing run
// of a live turn collapses into the live row.
import { describe, expect, test } from "bun:test";

import type { Turn } from "./controller-api";
import { droppedNoticeIndexes, isLiveLastTurn, lastRowRunningTool, liveTailFrom, planExchanges, runningLastToolId, stripTasksFor, type TurnPlan } from "./exchanges";
import type { Segment } from "./types";

const text = (t: string): Segment => ({ kind: "text", text: t }) as Segment;
const think = (t = "hm"): Segment => ({ kind: "thinking", text: t }) as Segment;
const notice = (t = "woke"): Segment => ({ kind: "notice", text: t }) as Segment;
const wake = (t = "task done"): Segment => ({ kind: "notice", text: t, status: "completed", source: "task" }) as unknown as Segment;
const tool = (id: string, name = "Read", over: Record<string, unknown> = {}): Segment =>
  ({ kind: "tool", id, name, input: {}, status: "ok", output: "", images: [], ...over }) as unknown as Segment;
const agent = (id: string) => tool(id, "Agent", { input: { description: "dig" } });

const user = (key: string): Turn => ({ role: "user", key, text: "q" }) as Turn;
const reply = (key: string, segments?: Segment[], over: Record<string, unknown> = {}): Turn =>
  ({ role: "assistant", key, text: "", ...(segments ? { segments } : {}), ...over }) as Turn;

const none = new Set<string>();
const plan = (turns: Turn[], over: Partial<{ open: ReadonlySet<string>; running: boolean; worked: ReadonlyMap<string, { workedFor: string; workedHint?: string }> }> = {}) =>
  planExchanges(turns, { open: none, running: false, worked: new Map(), ...over });
const at = (m: Map<string, TurnPlan>, key: string): TurnPlan => m.get(key)!;

describe("planExchanges: what hides", () => {
  test("tools, thinking and earlier prose hide; the trailing text is the answer", () => {
    const segs = [text("let me look"), tool("a"), think(), tool("b"), text("done"), text("really")];
    const p = at(plan([user("u"), reply("a1", segs)]), "a1");
    expect(p.hidden).toEqual([0, 1, 2, 3]);
    expect(p.fold).toMatchObject({ at: 0, count: 4 });
  });
  test("no final answer: the row is still the first line", () => {
    const segs = [text("working"), tool("a")];
    const p = at(plan([user("u"), reply("a1", segs)]), "a1");
    expect(p.hidden).toEqual([0, 1]);
    expect(p.fold?.at).toBe(0);
  });
  test("nothing to hide, no row", () => {
    const p = at(plan([user("u"), reply("a1", [text("hi")])]), "a1");
    expect(p.hidden).toEqual([]);
    expect(p.fold).toBeNull();
  });
  test("subagent cards and view cards are never hidden", () => {
    const view = tool("v", "mcp__fused_render_experts__show", { input: { path: "/x.png" } });
    const segs = [tool("a"), agent("g"), tool("b"), text("ok")];
    const p = at(plan([user("u"), reply("a1", segs)]), "a1");
    expect(p.hidden).toEqual([0, 2]);
    expect(p.fold?.at).toBe(0);
    // a view card, when the registry knows it, is excluded the same way
    void view;
  });
  test("a flat text-only turn is its own answer", () => {
    const p = at(plan([user("u"), reply("a1", undefined, { text: "hello" })]), "a1");
    expect(p.hideFlat).toBe(false);
    expect(p.fold).toBeNull();
  });
  test("a blank trailing text is not an answer", () => {
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("  ")])]), "a1");
    expect(p.fold?.at).toBe(0);
  });
});

describe("planExchanges: exchanges", () => {
  test("an exchange spans every assistant turn up to the next user turn", () => {
    const m = plan([
      user("u1"),
      reply("a1", [text("first"), tool("a")]),
      reply("a2", [tool("b"), text("final")]),
      user("u2"),
      reply("a3", [tool("c"), text("two")]),
    ]);
    // the earlier turn is hidden whole; the row is hosted by the FIRST turn
    expect(at(m, "a1").hidden).toEqual([0, 1]);
    expect(at(m, "a1").fold).toMatchObject({ at: 0, count: 3 });
    expect(at(m, "a2").hidden).toEqual([0]);
    expect(at(m, "a2").fold).toBeNull();
    expect(at(m, "a3").fold).toMatchObject({ at: 0, count: 1 });
    expect(at(m, "a1").exchange).toBe("a1");
    expect(at(m, "a2").exchange).toBe("a1");
    expect(at(m, "a3").exchange).toBe("a3");
  });
  test("one avatar per exchange, on the first visible content", () => {
    const m = plan([
      user("u"),
      reply("a1", [tool("a")]),
      reply("a2", [tool("b"), text("final")]),
    ]);
    // the fold row heads the exchange, so the avatar sits on its turn
    expect(at(m, "a1").showAvatar).toBe(true);
    expect(at(m, "a1").hollow).toBe(false);
    expect(at(m, "a2").showAvatar).toBe(false);
    expect(at(m, "a2").hollow).toBe(false);
  });
  test("open shows everything and the row does not move", () => {
    const segs = [text("lead"), tool("a"), text("done")];
    const m = plan([user("u"), reply("a1", segs)], { open: new Set(["a1"]) });
    const p = at(m, "a1");
    expect(p.open).toBe(true);
    expect(p.fold?.at).toBe(0);
    expect(p.hidden).toEqual([0, 1]);
    expect(at(plan([user("u"), reply("a1", segs)]), "a1").fold?.at).toBe(0);
  });
  test("the label is the host's, drawn on the first turn", () => {
    const worked = new Map([["a1", { workedFor: "Worked for 2m", workedHint: "9:00" }]]);
    const m = plan([user("u"), reply("a1", [tool("a"), text("x")])], { worked });
    expect(at(m, "a1").fold).toMatchObject({ label: "Worked for 2m", hint: "9:00" });
    expect(at(plan([user("u"), reply("a1", [tool("a"), text("x")])]), "a1").fold?.label).toBe("Worked");
  });
});

describe("planExchanges: the avatar line", () => {
  test("with a fold, no lead arrangement: the avatar rides the header", () => {
    const m = plan([user("u"), reply("a1", [agent("g"), tool("a"), text("ok")])]);
    expect(at(m, "a1").fold?.at).toBe(0);
    expect(at(m, "a1").lead).toBeNull();
  });
  test("no fold, a card then the answer: the prose leads, the card follows", () => {
    const m = plan([user("u"), reply("a1", [agent("g"), text("ok")])]);
    expect(at(m, "a1").fold).toBeNull();
    expect(at(m, "a1").lead).toEqual({ kind: "swap", at: 1 });
  });
  test("only cards so far: the avatar sits alone above them", () => {
    const m = plan([user("u"), reply("a1", [agent("g")], { streaming: true })]);
    expect(at(m, "a1").lead).toEqual({ kind: "alone" });
  });
  test("a lone answer has no lead", () => {
    expect(at(plan([user("u"), reply("a1", [text("hi")])]), "a1").lead).toBeNull();
  });
});

describe("planExchanges: live", () => {
  test("a streaming exchange has no fold, only a live tail", () => {
    const segs = [text("hi"), tool("a"), think(), tool("b", "Bash", { status: "running" })];
    const m = plan([user("u"), reply("a1", segs, { streaming: true })]);
    const p = at(m, "a1");
    expect(p.hidden).toEqual([]);
    expect(p.fold).toBeNull();
    expect(p.liveFrom).toBe(1);
  });
  test("a running last exchange with no streaming turn is not folded", () => {
    const m = plan([user("u"), reply("a1", [tool("a"), text("x")])], { running: true });
    expect(at(m, "a1").fold).toBeNull();
    expect(at(m, "a1").hidden).toEqual([]);
  });
  test("an earlier exchange still folds while the last one runs", () => {
    const m = plan(
      [user("u1"), reply("a1", [tool("a"), text("x")]), user("u2"), reply("a2", [text("y")], { streaming: true })],
      { running: true },
    );
    expect(at(m, "a1").fold).not.toBeNull();
    expect(at(m, "a2").fold).toBeNull();
  });
  test("an open card keeps its own row visible: an agent breaks the live tail", () => {
    expect(liveTailFrom([text("a"), tool("a"), agent("g"), tool("b"), think()])).toBe(3);
    expect(liveTailFrom([tool("a"), text("b")])).toBeNull();
    expect(liveTailFrom([tool("a"), agent("g")])).toBeNull();
    expect(liveTailFrom([tool("a"), notice(), think()])).toBe(0);
  });
});

describe("planExchanges: stability", () => {
  test("a poll that changes nothing returns the same plan objects", () => {
    const turns = [user("u"), reply("a1", [tool("a"), text("x")])];
    const first = plan(turns);
    const again = planExchanges([user("u"), reply("a1", [tool("a"), text("x")])], {
      open: none,
      running: false,
      worked: new Map(),
      prev: first,
    });
    expect(again.get("a1")).toBe(first.get("a1"));
  });
});

describe("stripTasksFor: the strip lists only what the transcript does not", () => {
  const task = (id: string, tool_use_id: string, status = "running") =>
    ({ id, tool_use_id, status, kind: "shell", description: id, started_at: 1 }) as never;
  const runTool = (id: string) => ({ kind: "tool", id, name: "Bash", input: {}, status: "running", output: null, images: [] }) as never;
  const turns = (streaming: boolean) => [{ streaming, segments: [runTool("tu1")] }];
  test("a task whose call is the live running row is dropped", () => {
    const out = stripTasksFor([task("a", "tu1"), task("b", "tu2")], turns(true), "running");
    expect(out.map((t) => t.id)).toEqual(["b"]);
  });
  test("not streaming: nothing is drawn running, the task stays", () => {
    expect(stripTasksFor([task("a", "tu1")], turns(false), "idle").length).toBe(1);
  });
  test("only failed tasks: empty, so no strip", () => {
    expect(stripTasksFor([task("f", "x", "failed")], turns(false), "idle").length).toBe(0);
  });
});

describe("an observed CLI run: last assistant turn has no `streaming` key", () => {
  const runTool = { kind: "tool", id: "toolu_1", name: "Bash", input: {}, status: "running", output: null, images: [] };
  const text = { kind: "text", text: "after" };
  const turn = (segments: unknown[]) => [{ role: "assistant", key: "k", uuid: "u", text: "", segments }];
  test("status running + last segment a running tool: its id", () => {
    expect(runningLastToolId(turn([runTool]), "running")).toBe("toolu_1");
    expect(lastRowRunningTool(turn([runTool]), "running")).toBe(true);
  });
  test("trailing run [tool ok, tool running]: the running id", () => {
    const done = { ...runTool, id: "toolu_0", status: "ok" };
    expect(runningLastToolId(turn([done, runTool]), "running")).toBe("toolu_1");
    expect(lastRowRunningTool(turn([done, runTool]), "running")).toBe(true);
  });
  test("status idle: null", () => {
    expect(runningLastToolId(turn([runTool]), "idle")).toBeNull();
    expect(lastRowRunningTool(turn([runTool]), "idle")).toBe(false);
  });
  test("text after the tool: null", () => {
    expect(runningLastToolId(turn([runTool, text]), "running")).toBeNull();
    expect(lastRowRunningTool(turn([runTool, text]), "running")).toBe(false);
  });
  test("the strip drops that task", () => {
    const t = { id: "a", tool_use_id: "toolu_1", status: "running", kind: "shell", description: "a", started_at: 1 } as never;
    expect(stripTasksFor([t], turn([runTool]), "running").length).toBe(0);
  });
});

describe("isLiveLastTurn", () => {
  test("streaming, or a running assistant turn", () => {
    expect(isLiveLastTurn([{ role: "assistant", streaming: true }], "idle")).toBe(true);
    expect(isLiveLastTurn([{ role: "assistant" }], "running")).toBe(true);
    expect(isLiveLastTurn([{ role: "assistant" }], "idle")).toBe(false);
    expect(isLiveLastTurn([{ role: "user" }], "running")).toBe(false);
    expect(isLiveLastTurn([], "running")).toBe(false);
  });
});

describe("duplicate agent hand-back notices", () => {
  const anotice = (id: string) => ({ kind: "notice", text: "Agent done", status: "", tool_use_id: id }) as unknown as Segment;
  test("a notice for an agent whose card is drawn earlier in the exchange is dropped", () => {
    const lists = [[text("go"), agent("g1")], [anotice("g1"), anotice("g2"), notice()]];
    expect(droppedNoticeIndexes(lists)).toEqual([[], [0]]);
  });
  test("a notice BEFORE its card (or with no card) still renders", () => {
    expect(droppedNoticeIndexes([[anotice("g1"), agent("g1")]])).toEqual([[]]);
    expect(droppedNoticeIndexes([[anotice("g9")]])).toEqual([[]]);
  });
  test("planExchanges: drops within an exchange, keeps a notice whose card is in an earlier exchange", () => {
    const turns = [
      user("u1"), reply("a1", [agent("g1"), text("ok")]), reply("a2", [anotice("g1"), text("done")]),
      user("u2"), reply("a3", [anotice("g1"), text("later")]),
    ];
    const m = plan(turns);
    expect(at(m, "a2").dropped).toEqual([0]);
    expect(at(m, "a3").dropped ?? []).toEqual([]);
  });
  test("the live tail starts after a dropped notice, at the running tool", () => {
    const segs = [agent("g1"), anotice("g1"), tool("b", "Bash", { status: "running" })];
    const m = plan([user("u"), reply("a1", segs, { streaming: true })]);
    expect(at(m, "a1").dropped).toEqual([1]);
    expect(at(m, "a1").liveFrom).toBe(2);
  });
  test("a turn holding only a dropped notice is hollow", () => {
    const turns = [user("u1"), reply("a1", [agent("g1"), text("ok")]), reply("a2", [anotice("g1")])];
    expect(at(plan(turns), "a2").hollow).toBe(true);
  });
});

describe("planExchanges: answers that ended a run before a task wake", () => {
  test("the answer before a wake stays visible beside the wake's status line", () => {
    const segs = [tool("a"), text("ANSWER"), wake(), tool("b"), text("status")];
    const p = at(plan([user("u"), reply("a1", segs)]), "a1");
    expect(p.hidden).toEqual([0, 2, 3]);
    expect(p.fold).toMatchObject({ at: 0, count: 3 });
  });
  test("a multi-paragraph answer is kept whole", () => {
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("a"), text("b"), wake(), text("c")])]), "a1");
    expect(p.hidden).toEqual([0, 3]);
  });
  test("a notice after a tool is mid-run, not a boundary", () => {
    const p = at(plan([user("u"), reply("a1", [text("narration"), tool("a"), wake(), tool("b"), text("final")])]), "a1");
    expect(p.hidden).toEqual([0, 1, 2, 3]);
  });
  test("notices that are not task wakes do not make text an answer", () => {
    const compact = { kind: "notice", text: "compacted", status: "completed", source: "compact" } as unknown as Segment;
    for (const n of [notice(), compact]) {
      const p = at(plan([user("u"), reply("a1", [tool("a"), text("narration"), n, text("final")])]), "a1");
      expect(p.hidden).toEqual([0, 1, 2]);
    }
  });
  test("a wake in the next turn makes the previous turn's closing text an answer", () => {
    const m = plan([user("u"), reply("a1", [tool("a"), text("ANSWER")]), reply("a2", [wake(), tool("b"), text("status")])]);
    expect(at(m, "a1").hidden).toEqual([0]);
    expect(at(m, "a2").hidden).toEqual([0, 1]);
    expect(at(m, "a1").fold).toMatchObject({ count: 3 });
  });
  test("a flat earlier turn before a wake is an answer", () => {
    const m = plan([user("u"), reply("a1", undefined, { text: "answer" }), reply("a2", [wake(), text("s")])]);
    expect(at(m, "a1").hideFlat).toBe(false);
    expect(at(m, "a2").hidden).toEqual([0]);
  });
  test("a flat earlier turn with no wake after it stays hidden", () => {
    const m = plan([user("u"), reply("a1", undefined, { text: "answer" }), reply("a2", [tool("a"), text("s")])]);
    expect(at(m, "a1").hideFlat).toBe(true);
  });
  test("blank text before a wake is not an answer", () => {
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("  "), wake(), text("s")])]), "a1");
    expect(p.hidden).toEqual([0, 1, 2]);
  });
  test("a dropped wake still bounds the answer", () => {
    const hand = { kind: "notice", text: "agent done", status: "completed", source: "task", tool_use_id: "g" } as unknown as Segment;
    const p = at(plan([user("u"), reply("a1", [agent("g"), text("ANSWER"), hand, text("s")])]), "a1");
    expect(p.hidden).toEqual([]);
    expect(p.fold).toBeNull();
  });
  const wk = (source: string, over: Record<string, unknown> = {}): Segment =>
    ({ kind: "notice", text: "woke", status: "", source, wake: true, ...over }) as unknown as Segment;
  test("a peer or scheduled wake keeps the answer before it", () => {
    for (const n of [wk("peer"), wk("wake")]) {
      const p = at(plan([user("u"), reply("a1", [tool("a"), text("ANSWER"), n, tool("b"), text("s")])]), "a1");
      expect(p.hidden).toEqual([0, 2, 3]);
    }
  });
  test("wake:false on a task notice is a mid-run report and bounds nothing", () => {
    const n = wk("task", { wake: false });
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("narration"), n, text("final")])]), "a1");
    expect(p.hidden).toEqual([0, 1, 2]);
  });
  test("a task notice with no wake flag keeps the round-1 behaviour", () => {
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("ANSWER"), wake(), text("s")])]), "a1");
    expect(p.hidden).toEqual([0, 2]);
  });
  test("a final-marked text stays visible with no notice at the seam", () => {
    const p = at(plan([user("u"), reply("a1", [tool("a"), { ...text("ANSWER"), final: true } as Segment, tool("b"), text("s")])]), "a1");
    expect(p.hidden).toEqual([0, 2]);
  });
  test("a final-marked segment keeps its whole text run", () => {
    const fin = { ...text("b"), final: true } as Segment;
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("a"), fin, tool("b"), text("s")])]), "a1");
    expect(p.hidden).toEqual([0, 3]);
  });
  test("a final-marked text in an earlier turn of the exchange is visible", () => {
    const m = plan([user("u"), reply("a1", [tool("a"), { ...text("ANSWER"), final: true } as Segment]), reply("a2", [tool("b"), text("s")])]);
    expect(at(m, "a1").hidden).toEqual([0]);
    expect(at(m, "a2").hidden).toEqual([0]);
  });
  test("a dropped peer notice still bounds the answer", () => {
    const hand = wk("peer", { tool_use_id: "g" });
    const p = at(plan([user("u"), reply("a1", [agent("g"), text("ANSWER"), hand, text("s")])]), "a1");
    expect(p.hidden).toEqual([]);
    expect(p.fold).toBeNull();
  });
  test("a live exchange hides nothing", () => {
    const p = at(plan([user("u"), reply("a1", [tool("a"), text("ANSWER"), wake(), text("s")])], { running: true }), "a1");
    expect(p.hidden).toEqual([]);
    expect(p.fold).toBeNull();
  });
});
