// THE READER'S WHOLE-EXCHANGE FOLD (restored from main): the Claude avatar and
// the user's own message fold an exchange to ONE muted line, and the line, the
// avatar or the message open it again. NOTHING folds on its own.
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
const user = (key: string, text = "q " + key): TurnRow => ({ role: "user", key, text }) as TurnRow;
const toolSeg = (id: string) =>
  ({ kind: "tool", id, name: "Read", input: { file_path: "/a.ts" }, status: "ok", output: "", images: [] }) as unknown as Segment;
const agentSeg = (id: string) =>
  ({ kind: "tool", id, name: "Task", input: { description: "d", prompt: "p" }, status: "ok", output: "done", images: [] }) as unknown as Segment;
const text = (t: string) => ({ kind: "text", text: t }) as Segment;
const reply = (key: string, segments: Segment[], over: Record<string, unknown> = {}): TurnRow =>
  ({ role: "assistant", key, text: "", segments, endedAt: T0 + 9, ...over }) as TurnRow;
const longReply = (key: string) => reply(key, [toolSeg("t" + key), text("**Fixed** the `bug` in [x](http://x).\nSecond line.")]);

const log = (turns: TurnRow[], over: Partial<ChatState> = {}) =>
  mount(<Transcript state={state({ turns, ...over })} actions={actions} />);
const collapsedLines = (r: ReturnType<typeof create>) => byClass(r, "turn-collapsed").map((n) => words(n));
const toolRows = (r: ReturnType<typeof create>) => byClass(r, "toolrow").length;
const press = (n: Json) => act(() => (n.props as { onClick: (e?: unknown) => void }).onClick({ target: null }));
const avatar = (r: ReturnType<typeof create>) => byClass(r, "dot")[0]!;
const props = (n: Json) => n.props as Record<string, unknown>;

describe("the avatar folds the whole exchange", () => {
  test("a click folds it to the answer's first line (plain text); the line reopens it", () => {
    const r = log([user("u1"), longReply("a1")]);
    expect(collapsedLines(r)).toEqual([]);
    expect(avatar(r).type).toBe("button");
    expect(props(avatar(r))["aria-expanded"]).toBe(true);
    expect(props(avatar(r))["aria-label"]).toBe("Collapse reply");
    press(avatar(r));
    expect(collapsedLines(r)).toEqual(["Fixed the bug in x."]);
    expect(props(avatar(r))["aria-expanded"]).toBe(false);
    expect(props(avatar(r))["aria-label"]).toBe("Expand reply");
    expect(byClass(r, "exchange-fold").length).toBe(0);
    expect(JSON.stringify(r.toJSON())).not.toContain("Second line");
    press(byClass(r, "turn-collapsed")[0]!);
    expect(collapsedLines(r)).toEqual([]);
    expect(byClass(r, "exchange-fold").length).toBe(1);
    expect(JSON.stringify(r.toJSON())).toContain("Second line");
  });
  test("the avatar reopens it too", () => {
    const r = log([user("u1"), longReply("a1")]);
    press(avatar(r));
    expect(collapsedLines(r).length).toBe(1);
    press(avatar(r));
    expect(collapsedLines(r)).toEqual([]);
  });
  test("an exchange with no answer text folds to the fold label, muted", () => {
    const r = log([user("u1"), reply("a1", [toolSeg("x"), toolSeg("y")])]);
    press(avatar(r));
    expect(collapsedLines(r)).toEqual(["Worked"]);
    expect(byClass(r, "turn-collapsed")[0]!.props.className).toContain("is-muted");
  });
  test("every turn of the exchange folds; the extra turns stay zero-height", () => {
    const r = log([user("u1"), reply("a1", [toolSeg("x")]), reply("a2", [toolSeg("y"), text("final answer")])]);
    press(avatar(r));
    expect(collapsedLines(r)).toEqual(["final answer"]);
    expect(byClass(r, "turn").length).toBe(3);
  });
  test("NOTHING FOLDS BY ITSELF with auto-fold off: default expanded, and a history re-read does not fold", () => {
    const turns = [user("u1"), longReply("a1"), user("u2"), longReply("a2")];
    const r = log(turns);
    expect(collapsedLines(r)).toEqual([]);
    act(() => r.update(<Transcript state={state({ turns: [...turns, user("u3"), longReply("a3")], rev: 2 })} actions={actions} />));
    expect(collapsedLines(r)).toEqual([]);
    act(() => r.update(<Transcript state={state({ turns: turns.map((t) => ({ ...t })), transcriptGen: 1, rev: 3 })} actions={actions} />));
    expect(collapsedLines(r)).toEqual([]);
  });
  test("a different conversation starts expanded", () => {
    const turns = [user("u1"), longReply("a1")];
    const r = log(turns);
    press(avatar(r));
    expect(collapsedLines(r).length).toBe(1);
    act(() => r.update(<Transcript state={state({ turns, transcriptGen: 1, rev: 2 })} actions={actions} />));
    expect(collapsedLines(r)).toEqual([]);
  });
  test("a one-line reply shows the mark inline as a plain span, first child of the body", () => {
    const r = log([user("u1"), reply("a1", [text("Done.")])]);
    const dots = byClass(r, "dot");
    expect(dots.length).toBe(1);
    expect(dots[0]!.type).toBe("span");
    expect(dots[0]!.props.className).toContain("is-inline");
    expect((byClass(r, "body")[0]!.children![0] as Json).props.className).toBe("dot is-inline");
  });
  test("a settled fold-less reply of only a tool row and no text draws no mark", () => {
    const r = log([user("u1"), reply("a1", [agentSeg("t1")])]);
    expect(byClass(r, "exchange-fold").length).toBe(0);
    expect(byClass(r, "dot").length).toBe(0);
  });
  test("a tool row then text: the one inline mark sits inside the text block, not the body", () => {
    const r = log([user("u1"), reply("a1", [agentSeg("t1"), text("All done.")])]);
    const dots = byClass(r, "dot");
    expect(dots.length).toBe(1);
    expect(String(dots[0]!.props.className)).toContain("is-inline");
    const body = byClass(r, "body")[0]!;
    expect((body.children as Json[]).some((c) => c && String(c.props?.className) === "dot is-inline")).toBe(false);
    const block = byClass(r, "seg-block")[0]!;
    expect((block.children![0] as Json).props.className).toBe("dot is-inline");
  });
  test("a fold-less reply: one inline button mark that collapses; collapsed it is one mark + summary; expanded it is inline again", () => {
    const r = log([user("u1"), reply("a1", [text("First line.\n\nSecond line.")])]);
    const inline = () => byClass(r, "dot").filter((n) => String(n.props.className).includes("is-inline"));
    expect(byClass(r, "dot").length).toBe(1);
    expect(inline().length).toBe(1);
    expect(avatar(r).type).toBe("button");
    expect((byClass(r, "body")[0]!.children![0] as Json).props.className).toBe("dot is-inline");
    press(avatar(r));
    expect(collapsedLines(r)).toEqual(["First line."]);
    expect(byClass(r, "dot").length).toBe(1);
    expect(inline().length).toBe(0);
    expect(props(avatar(r))["aria-label"]).toBe("Expand reply");
    press(byClass(r, "turn-collapsed")[0]!);
    expect(collapsedLines(r)).toEqual([]);
    expect(byClass(r, "dot").length).toBe(1);
    expect(inline().length).toBe(1);
    press(byClass(r, "bubble")[0]!);
    expect(byClass(r, "dot").length).toBe(1);
    press(avatar(r));
    expect(inline().length).toBe(1);
  });
  test("a fold exchange collapsed draws exactly one mark", () => {
    const r = log([user("u1"), longReply("a1")]);
    expect(byClass(r, "dot").length).toBe(1);
    press(avatar(r));
    expect(collapsedLines(r).length).toBe(1);
    expect(byClass(r, "dot").length).toBe(1);
  });
  test("a live exchange draws no mark and cannot be folded", () => {
    const r = log([user("u1"), reply("a1", [text("on it"), toolSeg("a")], { streaming: true })], { status: "running" });
    expect(byClass(r, "dot").length).toBe(0);
  });
  test("the Worked-for fold keeps its own open state across a collapse and expand", () => {
    const r = log([user("u1"), longReply("a1")]);
    press(byClass(r, "exchange-fold-btn")[0]!);
    expect(toolRows(r)).toBe(1);
    press(avatar(r));
    expect(toolRows(r)).toBe(0);
    press(avatar(r));
    expect(toolRows(r)).toBe(1);
    expect(props(byClass(r, "exchange-fold-btn")[0]!)["aria-expanded"]).toBe(true);
  });
});

describe("open-time auto-fold (default ON)", () => {
  test("an opened history of 3 exchanges folds the first two and leaves the newest open", () => {
    publishChatAutofoldEnabled(true);
    const r = log([user("u1"), longReply("a1"), user("u2"), longReply("a2"), user("u3"), longReply("a3")]);
    expect(collapsedLines(r).length).toBe(2);
    expect(byClass(r, "turn-collapsed").length).toBe(2);
  });
});

describe("a click on the user's message", () => {
  const bubble = (r: ReturnType<typeof create>, i: number) => byClass(r, "bubble")[i]!;
  test("folds the reply under it, and a second click opens it again", () => {
    const r = log([user("u1"), longReply("a1"), user("u2"), longReply("a2")]);
    press(bubble(r, 0));
    expect(collapsedLines(r).length).toBe(1);
    press(bubble(r, 0));
    expect(collapsedLines(r)).toEqual([]);
  });
  test("a message whose reply is open folds it; the other exchange is untouched", () => {
    const r = log([user("u1"), longReply("a1"), user("u2"), longReply("a2")]);
    press(bubble(r, 1));
    expect(collapsedLines(r).length).toBe(1);
    press(bubble(r, 1));
    expect(collapsedLines(r)).toEqual([]);
  });
  test("two replies under one message move together", () => {
    const r = log([user("u1"), reply("a1", [toolSeg("x")]), longReply("a1b"), user("u2"), longReply("a2")]);
    press(bubble(r, 0));
    expect(byClass(r, "turn-collapsed").length).toBe(1);
    expect(byClass(r, "is-hollow").length).toBe(1);
    press(bubble(r, 0));
    expect(collapsedLines(r)).toEqual([]);
    expect(byClass(r, "is-hollow").length).toBe(0);
  });
  test("the avatar and the message drive the same state", () => {
    const r = log([user("u1"), longReply("a1")]);
    press(bubble(r, 0));
    expect(props(avatar(r))["aria-expanded"]).toBe(false);
    press(avatar(r));
    press(bubble(r, 0));
    expect(collapsedLines(r).length).toBe(1);
  });
  test("a text selection or a press on a link/button inside is not a click", () => {
    const r = log([user("u1"), longReply("a1")]);
    const onClick = props(bubble(r, 0)).onClick as (e: unknown) => void;
    act(() => onClick({ target: { closest: () => ({}) } }));
    expect(collapsedLines(r)).toEqual([]);
    const g = globalThis as { window?: { getSelection?: () => { toString(): string } } };
    const realSel = g.window?.getSelection;
    if (g.window) g.window.getSelection = () => ({ toString: () => "picked words" });
    act(() => onClick({ target: { closest: () => null } }));
    if (g.window) g.window.getSelection = realSel as never;
    expect(collapsedLines(r)).toEqual([]);
  });
  test("a message with no reply yet is not clickable", () => {
    const r = log([user("u1")]);
    expect(props(bubble(r, 0)).onClick).toBeUndefined();
  });
});

describe("the background hint on a backgroundable run", () => {
  const working = { startedAt: 1, tokens: 0, phase: "tooling", retry: null, external: false, activity: { tool: { id: "tu1", name: "Bash", detail: "sleep" } } };
  const tasks = [{ id: "b1", kind: "shell", tool_use_id: "tu1", status: "running", backgrounded: false, usage: null, events: 0 }];
  test("with no row naming the call, the transcript draws exactly one hint on the working line; a live row takes it over", () => {
    const base = { status: "running", runId: "r1", working, tasks } as unknown as Partial<ChatState>;
    const r1 = log([user("u1"), reply("a1", [text("Running it.")])], base);
    const hints1 = byClass(r1, "bg-hint");
    expect(hints1.length).toBe(1);
    expect(byClass(r1, "working").some((w) => JSON.stringify(w).includes("bg-hint"))).toBe(true);
    expect(JSON.stringify(r1.toJSON())).toContain("Running sleep");
    const running = { kind: "tool", id: "tu1", name: "Bash", input: { command: "sleep" }, status: "running", output: null, images: [] } as unknown as Segment;
    const r2 = log([user("u1"), reply("a1", [running], { streaming: true })], base);
    expect(byClass(r2, "bg-hint").length).toBe(1);
  });
});
