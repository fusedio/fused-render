// THE EXCHANGE FOLD: one `Worked for 2m 10s ›` row per user message, above the
// final answer, hiding the exchange's tool rows / thinking / earlier prose.
// Closed by default; the reader's click opens it. A live exchange has none.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import type { ChatState, Turn as TurnRow } from "../protocol/controller-api";
import type { Segment } from "../protocol/types";
// DYNAMIC, after the shim (the `AnnStrip.test.tsx` pattern): `Transcript`
// reaches `platform/lib/router` through the card stack, and that module reads
// `location` at module init — static imports are hoisted above the
// `installDomShim()` call above.
const { Transcript } = await import("./Transcript");
const { publishChatAutofoldEnabled } = await import("../feature-flag");
// These tests exercise MANUAL folding, so the open-time auto-fold (default ON)
// is switched off for them and restored after.
beforeEach(() => publishChatAutofoldEnabled(false));

const mounted: Array<ReturnType<typeof create>> = [];
function mount(el: React.ReactElement) {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(el);
  });
  mounted.push(r);
  return r;
}
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  publishChatAutofoldEnabled(true);
});

type Json = ReactTestRendererJSON;
function walk(node: Json | Json[] | null, hit: (n: Json) => void): void {
  for (const n of Array.isArray(node) ? node : [node]) {
    if (!n || typeof n === "string") continue;
    hit(n);
    for (const k of n.children ?? []) walk(k as Json, hit);
  }
}
function byClass(r: ReturnType<typeof create>, cls: string): Json[] {
  const out: Json[] = [];
  walk(r.toJSON() as Json | Json[], (n) => {
    const c = (n.props as { className?: string } | undefined)?.className;
    if (typeof c === "string" && c.split(/\s+/).includes(cls)) out.push(n);
  });
  return out;
}
function words(node: Json | null): string {
  const out: string[] = [];
  const go = (n: Json | string | null) => {
    if (!n) return;
    if (typeof n === "string") {
      out.push(n);
      return;
    }
    // The folded line is RENDERED MARKDOWN now (Akshil, 2026-09-15): the text
    // sits in `dangerouslySetInnerHTML`, so read it back with the tags
    // stripped — the assertions below are about the words, not the markup.
    const h = (n.props as { dangerouslySetInnerHTML?: { __html: string } } | undefined)
      ?.dangerouslySetInnerHTML;
    if (h) out.push(h.__html.replace(/<[^>]+>/g, "").trim());
    for (const k of n.children ?? []) go(k as Json | string);
  };
  go(node);
  return out.join("");
}

function state(over: Partial<ChatState> = {}): ChatState {
  return {
    file: "/proj",
    sessionId: "s1",
    runId: null,
    status: "idle",
    turns: [],
    permissions: [],
    appState: [],
    skills: [],
    working: null,
    trouble: null,
    permissionMode: "prompt",
    queued: [],
    historyLoading: false,
    adopting: false,
    adoptingRun: false,
    transcript: null,
    ownRunEndedAt: 0,
    repaired: 0,
    transcriptGen: 0,
    rev: 1,
    ...over,
  } as ChatState;
}

const actions = {
  decidePermission: async () => {},
  answerQuestion: async () => {},
  decidePlan: async () => {},
  dismissCard: () => {},
  stopRun: async () => {},
  addNote: () => {},
};


const T0 = 1_791_108_000;
const user = (key: string, ts?: number, over: Record<string, unknown> = {}): TurnRow =>
  ({ role: "user", key, text: "q " + key, ...(ts !== undefined ? { ts } : {}), ...over }) as TurnRow;
const toolSeg = (id: string, over: Record<string, unknown> = {}) =>
  ({ kind: "tool", id, name: "Read", input: { file_path: "/a.ts" }, status: "ok", output: "", images: [], ...over }) as unknown as Segment;
const text = (t: string, over: Record<string, unknown> = {}) => ({ kind: "text", text: t, ...over }) as Segment;
const reply = (key: string, over: Record<string, unknown> = {}): TurnRow =>
  ({ role: "assistant", key, text: "", segments: [toolSeg("t" + key), text("answer " + key)], ...over }) as TurnRow;
const log = (turns: TurnRow[], over: Partial<ChatState> = {}) =>
  mount(<Transcript state={state({ turns, ...over })} actions={actions} />);
const worked = (r: ReturnType<typeof create>) => byClass(r, "exchange-fold-label").map((n) => words(n));
const toolRows = (r: ReturnType<typeof create>) => byClass(r, "toolrow").length;

describe("Worked for row", () => {
  test("a settled exchange wears it, measured from the user turn off the segment clocks", () => {
    const segs: Segment[] = [toolSeg("t", { ts: T0 + 3, ended: T0 + 130 }), text("done")];
    const r = log([user("u1", T0), reply("a1", { segments: segs })]);
    expect(worked(r)).toEqual(["Worked for 2m 10s"]);
  });
  test("a wait on the user is shown apart from the work", () => {
    const segs = [toolSeg("t", { name: "Bash", ts: T0 + 3, ended: T0 + 2530, waited: [T0 + 10, T0 + 2410] }), text("ok")];
    const r = log([user("u1", T0), reply("a1", { segments: segs })]);
    expect(worked(r)).toEqual(["Worked for 2m 10s · waited 40m on you"]);
  });
  test("a live turn's client end stamp is the fallback", () => {
    const r = log([user("u1", T0), reply("a1", { endedAt: T0 + 65 })]);
    expect(worked(r)).toEqual(["Worked for 1m 5s"]);
  });
  test("no span to measure: the bare word", () => {
    expect(worked(log([user("u1"), reply("a1")]))).toEqual(["Worked"]);
  });
  test("not on a streaming exchange, nor while the run is going", () => {
    expect(worked(log([user("u1", T0), reply("a1", { streaming: true, endedAt: T0 + 65 })]))).toEqual([]);
    expect(worked(log([user("u1", T0), reply("a1", { endedAt: T0 + 65 })], { status: "running" }))).toEqual([]);
  });
  test("an exchange split over two replies shows ONE row and one avatar, both on the first reply", () => {
    const r = log([
      user("u1", T0),
      reply("a1", { segments: [toolSeg("x")], endedAt: T0 + 10 }),
      reply("a2", { endedAt: T0 + 100 }),
    ]);
    expect(worked(r)).toEqual(["Worked for 1m 40s"]);
    expect(byClass(r, "dot").length).toBe(1);
    // every turn keeps a `.turn` root (the log's index alignment)
    expect(byClass(r, "turn").length).toBe(3);
    expect(byClass(r, "is-hollow").length).toBe(0);
    const turns = byClass(r, "turn");
    expect(JSON.stringify(turns[1])).toContain("exchange-fold");
    expect(JSON.stringify(turns[2])).not.toContain("exchange-fold");
  });
  test("one row per user message", () => {
    const r = log([
      user("u1", T0),
      reply("a1", { endedAt: T0 + 10 }),
      user("u2", T0 + 100),
      reply("a2", { endedAt: T0 + 160 }),
    ]);
    expect(worked(r)).toEqual(["Worked for 10s", "Worked for 1m"]);
  });
  test("an answer with nothing to hide gets no row", () => {
    expect(worked(log([user("u1", T0), reply("a1", { segments: [text("hi")], endedAt: T0 + 9 })]))).toEqual([]);
  });
});

// The row has ONE position: the first child of the exchange, on the avatar
// line, whether closed or open; a subagent card follows it in both states.
function firstBodyChild(r: ReturnType<typeof create>, turnIdx: number): Json {
  const turn = byClass(r, "turn")[turnIdx]!;
  const b = (turn.children as Json[]).find((c) => typeof c !== "string" && (c.props as { className?: string }).className === "body") as Json;
  return (b.children as Json[])[0]!;
}
const cls = (n: Json) => (n.props as { className?: string }).className ?? "";
describe("the fold header does not move", () => {
  const agent = toolSeg("g", { name: "Agent", input: { description: "dig deep" } });
  const segs = [toolSeg("t1"), agent, toolSeg("t2"), text("the answer")];
  test("first child of the exchange in both states, with the agent card after it", () => {
    const r = log([user("u1", T0), reply("a1", { segments: segs, endedAt: T0 + 9 })]);
    const order = (): string[] => {
      const body = (byClass(r, "turn")[1]!.children as Json[]).find((c) => typeof c !== "string" && cls(c) === "body") as Json;
      return (body.children as Json[]).filter((c) => typeof c !== "string").map(cls);
    };
    expect(cls(firstBodyChild(r, 1))).toContain("exchange-fold");
    const closed = order();
    expect(closed.findIndex((c) => c.includes("agent-card"))).toBeGreaterThan(0);
    act(() => (byClass(r, "exchange-fold-btn")[0]!.props as { onClick: () => void }).onClick());
    expect(cls(firstBodyChild(r, 1))).toContain("exchange-fold");
    const open = order();
    expect(open.findIndex((c) => c.includes("agent-card"))).toBeGreaterThan(0);
    // header, then t1, card, t2, answer when open
    expect(open[0]).toContain("exchange-fold");
    expect(open.findIndex((c) => c.includes("agent-card"))).toBeGreaterThan(open.findIndex((c) => c.includes("toolchip") || c.includes("toolrow")));
    expect(byClass(r, "dot").length).toBe(1);
  });
  test("the header label has one colour class in both states (no is-open-only tint)", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const css = readFileSync(join(import.meta.dir, "../styles/transcript.css"), "utf8");
    expect(css).toContain(".chat-root .exchange-fold.is-open .exchange-fold-btn {");
  });
});

describe("the mark rides the fold row", () => {
  const within = (n: Json, hit: (c: Json) => boolean): boolean => {
    let found = false;
    walk(n, (c) => {
      if (c !== n && hit(c)) found = true;
    });
    return found;
  };
  test("with a fold row the dot is inside .exchange-fold and no button nests a button", () => {
    const r = log([user("u1", T0), reply("a1", { endedAt: T0 + 9 })]);
    const rows = byClass(r, "exchange-fold");
    expect(rows.length).toBe(1);
    expect(within(rows[0]!, (c) => cls(c).split(/\s+/).includes("dot"))).toBe(true);
    let nested = false;
    walk(r.toJSON() as Json, (n) => {
      if (n.type === "button" && within(n, (c) => c.type === "button")) nested = true;
    });
    expect(nested).toBe(false);
    expect(rows[0]!.type).toBe("div");
  });
  test("without a fold row there is no dot at all", () => {
    const agent = toolSeg("g", { name: "Agent", input: { description: "dig deep" }, status: "running" });
    const r = log([user("u1", T0), reply("a1", { segments: [agent], streaming: true })]);
    expect(byClass(r, "exchange-fold").length).toBe(0);
    expect(byClass(r, "dot").length).toBe(0);
  });
  test("a streaming (unsettled) turn renders no dot", () => {
    const r = log([user("u1", T0), reply("a1", { segments: [toolSeg("t"), text("typing")], streaming: true })]);
    expect(byClass(r, "dot").length).toBe(0);
  });
});

describe("the avatar never sits beside a card", () => {
  test("[agent card, answer] with no fold: the prose leads (mark inside its block), the card follows", () => {
    const agent = toolSeg("g", { name: "Agent", input: { description: "dig deep" } });
    const r = log([user("u1", T0), reply("a1", { segments: [agent, text("done")], endedAt: T0 + 9 })]);
    expect(worked(r)).toEqual([]);
    const body = (byClass(r, "turn")[1]!.children as Json[]).find((c) => typeof c !== "string" && cls(c) === "body") as Json;
    const kids = (body.children as Json[]).filter((c) => typeof c !== "string").map(cls);
    expect(kids.some((c) => c.includes("dot"))).toBe(false);
    expect(kids[0]).toContain("seg-block");
    expect((byClass(r, "seg-block")[0]!.children![0] as Json).props.className).toBe("dot is-inline");
    expect(kids.findIndex((c) => c.includes("agent-card"))).toBeGreaterThan(0);
  });
  test("only a card so far: no mark, no own-line avatar", () => {
    const agent = toolSeg("g", { name: "Agent", input: { description: "dig deep" }, status: "running" });
    const r = log([user("u1", T0), reply("a1", { segments: [agent], streaming: true })]);
    expect(byClass(r, "avatar-alone").length).toBe(0);
    expect(byClass(r, "dot").length).toBe(0);
  });
});

describe("the fold", () => {
  test("closed by default: tool rows hidden, the answer shown; a click opens it", () => {
    const r = log([user("u1", T0), reply("a1", { endedAt: T0 + 9 })]);
    expect(toolRows(r)).toBe(0);
    expect(JSON.stringify(r.toJSON())).toContain("answer a1");
    const btn = byClass(r, "exchange-fold-btn")[0]!;
    expect((btn.props as { "aria-expanded": boolean })["aria-expanded"]).toBe(false);
    act(() => (btn.props as { onClick: () => void }).onClick());
    expect(toolRows(r)).toBe(1);
    expect((byClass(r, "exchange-fold-btn")[0]!.props as { "aria-expanded": boolean })["aria-expanded"]).toBe(true);
  });
  test("a subagent card is never hidden by it", () => {
    const agent = toolSeg("g", { name: "Agent", input: { description: "dig deep" } });
    const r = log([user("u1", T0), reply("a1", { segments: [toolSeg("t"), agent, text("done")], endedAt: T0 + 9 })]);
    expect(byClass(r, "agent-card").length).toBe(1);
    expect(toolRows(r)).toBe(0);
  });
  test("a live exchange shows ONE live row, not the trailing tools", () => {
    const segs = [text("on it"), toolSeg("a"), toolSeg("b", { status: "running" })];
    const r = log([user("u1", T0), reply("a1", { segments: segs, streaming: true })]);
    expect(byClass(r, "live-tail-row").length).toBe(1);
    expect(toolRows(r)).toBe(0);
    expect(worked(r)).toEqual([]);
  });
});
