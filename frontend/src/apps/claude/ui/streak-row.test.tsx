// EACH FINISHED STREAK OF TOOL CALLS IS ONE SUMMARY ROW: inside an opened
// "Worked for" fold and in a running exchange above the latest prose. A streak
// of one call stays a plain row; the trailing live row is unchanged.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import type { ChatState, Turn as TurnRow } from "../protocol/controller-api";
import type { Segment } from "../protocol/types";
// DYNAMIC, after the shim (the `AnnStrip.test.tsx` pattern): `Transcript`
// reaches `platform/lib/router` through the card stack, and that module reads
// `location` at module init — static imports are hoisted above the
// `installDomShim()` call above.
const { Transcript } = await import("./Transcript");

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
  answerSecret: async () => true,
  decidePlan: async () => {},
  dismissCard: () => {},
  stopRun: async () => {},
  addNote: () => {},
};


const T0 = 1_791_108_000;
const user = (key: string): TurnRow => ({ role: "user", key, text: "q " + key }) as TurnRow;
const tool = (id: string, name = "Read", over: Record<string, unknown> = {}) =>
  ({ kind: "tool", id, name, input: { file_path: "/a.ts", command: "ls" }, status: "ok", output: "", images: [], ...over }) as unknown as Segment;
const text = (t: string) => ({ kind: "text", text: t }) as Segment;
const reply = (key: string, segments: Segment[], over: Record<string, unknown> = {}): TurnRow =>
  ({ role: "assistant", key, text: "", segments, endedAt: T0 + 9, ...over }) as TurnRow;
const log = (turns: TurnRow[], over: Partial<ChatState> = {}) =>
  mount(<Transcript state={state({ turns, ...over })} actions={actions} />);
const streaks = (r: ReturnType<typeof create>) => byClass(r, "streak-row").map((n) => words(n));
const chips = (r: ReturnType<typeof create>) => byClass(r, "toolchip").length;
const press = (n: Json) => act(() => (n.props as { onClick: (e?: unknown) => void }).onClick({ target: null }));

describe("a finished streak is one summary row", () => {
  const settled = () =>
    log([
      user("u1"),
      reply("a1", [
        tool("1"),
        tool("2", "Bash"),
        text("looking"),
        tool("3"),
        tool("4"),
        tool("5", "Edit"),
        text("final answer"),
      ]),
    ]);
  test("closed fold: no rows at all; opened: one summary row per streak", () => {
    const r = settled();
    expect(streaks(r)).toEqual([]);
    expect(chips(r)).toBe(0);
    press(byClass(r, "exchange-fold-btn")[0]!);
    expect(streaks(r).map((s) => s.replace(/\s+/g, " ").trim())).toEqual([
      expect.stringContaining("Read 1 file and ran 1 command"),
      expect.stringContaining("Read 2 files and edited 1 file"),
    ] as never);
    expect(chips(r)).toBe(0);
  });
  test("a click on a summary row reveals its rows; another click hides them", () => {
    const r = settled();
    press(byClass(r, "exchange-fold-btn")[0]!);
    press(byClass(r, "streak-row")[1]!);
    expect(chips(r)).toBe(3);
    expect(byClass(r, "streak-row")[1]!.props["aria-expanded"]).toBe(true);
    press(byClass(r, "streak-row")[1]!);
    expect(chips(r)).toBe(0);
  });
  test("a secret ask's receipt is its own row, never folded into a streak", () => {
    const ask = tool("s", "mcp__fused_render__request_secret", {
      input: { label: "sudo password", reason: "r" },
      output: "Saved to /run/x. The file",
    });
    const r = log([user("u1"), reply("a1", [tool("1", "Bash"), ask, tool("2", "Bash"), text("done")])]);
    press(byClass(r, "exchange-fold-btn")[0]!);
    expect(streaks(r)).toEqual([]);
    expect(chips(r)).toBe(3);
  });
  test("a streak of one call has no wrapper", () => {
    const r = log([user("u1"), reply("a1", [tool("1"), text("mid"), tool("2"), tool("3"), text("done")])]);
    press(byClass(r, "exchange-fold-btn")[0]!);
    expect(byClass(r, "streak").length).toBe(1);
    expect(chips(r)).toBe(1);
  });
  test("a failed call shows the failure on the summary row", () => {
    const r = log([user("u1"), reply("a1", [tool("1"), tool("2", "Bash", { status: "error" }), text("done")])]);
    press(byClass(r, "exchange-fold-btn")[0]!);
    expect(streaks(r)[0]).toContain("1 failed");
    expect(byClass(r, "streak-row")[0]!.props.className).toContain("is-error");
  });
  test("a running exchange: finished streak above the prose is one row; the trailing run stays the live row", () => {
    const r = log(
      [
        user("u1"),
        reply("a1", [tool("1"), tool("2"), text("on it"), tool("3"), tool("4", "Bash", { status: "running" })], {
          streaming: true,
          endedAt: undefined,
        }),
      ],
      { status: "running" },
    );
    expect(byClass(r, "streak").length).toBe(1);
    expect(byClass(r, "live-tail").length).toBe(1);
  });
});
