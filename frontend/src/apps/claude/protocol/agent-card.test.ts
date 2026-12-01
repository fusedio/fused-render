import { describe, expect, test } from "bun:test";

import { agentCardModel, duplicateAgentIndexes, isAgentBoilerplate } from "./agent-card";
import type { TaskRecord, ToolSegment } from "./types";

const seg = (over: Record<string, unknown> = {}): ToolSegment =>
  ({ kind: "tool", id: "t1", name: "Agent", input: { description: "Dig into the cache" }, status: "ok", output: "", images: [], ...over }) as unknown as ToolSegment;
const rec = (over: Record<string, unknown> = {}): TaskRecord =>
  ({ id: "k", description: "", kind: "agent", status: "completed", started_at: 100, ended_at: 160, tool_use_id: "t1", ...over }) as unknown as TaskRecord;

describe("agentCardModel", () => {
  test("settled: the result's first meaningful line is line two", () => {
    const m = agentCardModel(seg({ output: "\n- Found [it](http://x) in `a.ts`" }), null);
    expect(m).toMatchObject({ tone: "done", word: "Finished", title: "Dig into the cache", detail: "Found it in a.ts", failed: false });
  });
  test("running: the latest progress, and a timer start", () => {
    const m = agentCardModel(
      seg({ status: "running", ts: 50, children: [{ kind: "tool", id: "c", name: "Grep", input: { pattern: "foo" }, status: "running" }] }),
      null,
    );
    expect(m).toMatchObject({ tone: "running", word: "Running", detail: "Searching for foo", startedAt: 50, running: true });
  });
  test("the registry record wins over the segment", () => {
    expect(agentCardModel(seg({ status: "running" }), rec({ status: "failed", error: "boom" })).tone).toBe("failed");
    const k = agentCardModel(seg(), rec({ status: "killed" }));
    expect(k).toMatchObject({ tone: "idle", word: "Stopped" });
  });
  test("failed shows line two as an error", () => {
    const m = agentCardModel(seg({ status: "error", output: "it broke" }), null);
    expect(m).toMatchObject({ failed: true, detail: "it broke" });
  });
  test("no result: a finished card says nothing redundant, a stopped one says so", () => {
    expect(agentCardModel(seg(), null).detail).toBe("Done");
    expect(agentCardModel(seg(), rec({ status: "killed" })).detail).toBe("stopped");
  });
  test("only Failed and Stopped earn a word; general-purpose is hidden", () => {
    expect(agentCardModel(seg({ status: "running" }), null).badge).toBe("");
    expect(agentCardModel(seg(), null).badge).toBe("");
    expect(agentCardModel(seg({ status: "error" }), null).badge).toBe("Failed");
    expect(agentCardModel(seg(), rec({ status: "killed" })).badge).toBe("Stopped");
    expect(agentCardModel(seg({ input: { description: "x", subagent_type: "general-purpose" } }), null).type).toBe("");
    expect(agentCardModel(seg({ input: { description: "x", subagent_type: "Explore" } }), null).type).toBe("Explore");
  });
});

describe("agent card boilerplate and duplicates", () => {
  const ack = "Async agent launched successfully. (This tool result is internal metadata - never quote it)";
  const delivered = 'This agent\'s report was delivered to you as a message from "a9c71c07-1234".';
  test("the launch ack is never shown; the hand-back summary replaces it", () => {
    expect(isAgentBoilerplate(ack)).toBe(true);
    expect(isAgentBoilerplate(delivered)).toBe(true);
    expect(agentCardModel(seg({ output: ack }), null).detail).toBe("Done");
    expect(agentCardModel(seg({ output: ack }), rec({ summary: "Fixed the cache bug" })).detail).toBe("Fixed the cache bug");
  });
  test("the delivered-to-you boilerplate (and its agent id) is never shown", () => {
    const m = agentCardModel(seg({ output: delivered }), rec({ summary: delivered }));
    expect(m.detail).toBe("Done");
    expect(JSON.stringify(m)).not.toContain("a9c71c07");
  });
  test("no hand-back yet: the last progress line stands in", () => {
    const kids = [{ kind: "tool", id: "c", name: "Grep", input: { pattern: "foo" }, status: "ok" }];
    expect(agentCardModel(seg({ output: ack, children: kids }), null).detail).toBe("Searched for foo");
  });
  test("one agent = one card: the copy with more rows wins", () => {
    const a = seg({ id: "x", orphan: true, children: [{ kind: "text", text: "hi" }] });
    const b = seg({ id: "x" });
    const c = seg({ id: "y" });
    expect([...duplicateAgentIndexes([b, c, a])]).toEqual([0]);
    expect([...duplicateAgentIndexes([a, b])]).toEqual([1]);
    expect(duplicateAgentIndexes([b, c]).size).toBe(0);
  });
});

describe("finished agent card detail never names a tool", () => {
  const handback = (message: unknown) => ({ kind: "tool", id: "h", name: "SubagentHandback", input: { message }, status: "ok" });
  const grep = { kind: "tool", id: "g", name: "Grep", input: { pattern: "foo" }, status: "ok" };
  test("the hand-back report's first line is line two", () => {
    const m = agentCardModel(seg({ children: [grep, handback("\n## Found the leak in cache.ts\nmore")] }), rec());
    expect(m.detail).toBe("Found the leak in cache.ts");
  });
  test("an unknown input field: the first string value", () => {
    const h = { ...handback(""), input: { n: 3, report: "All good" } };
    expect(agentCardModel(seg({ children: [h] }), rec()).detail).toBe("All good");
  });
  test("running progress skips the hand-back call", () => {
    const m = agentCardModel(seg({ status: "running", children: [{ ...grep, status: "running" }, handback("x")] }), null);
    expect(m.detail).toBe("Searching for foo");
  });
  test("a finished agent with only a hand-back and no text says Done; failed keeps its word", () => {
    expect(agentCardModel(seg({ children: [handback("")] }), rec()).detail).toBe("Done");
    expect(agentCardModel(seg({ children: [handback("")] }), rec({ status: "killed" })).detail).toBe("stopped");
  });
  test("endedAt is exposed for the duration", () => {
    expect(agentCardModel(seg(), rec()).endedAt).toBe(160);
  });
});
