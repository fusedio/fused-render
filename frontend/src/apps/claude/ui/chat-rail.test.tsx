// THE CONVERSATION RAIL: one tick button per user message, only from two up.
// (header reused from worked-for.test.tsx)
// THE EXCHANGE FOLD: one `Worked for 2m 10s ›` row per user message, above the
// final answer, hiding the exchange's tool rows / thinking / earlier prose.
// Closed by default; the reader's click opens it. A live exchange has none.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import type { ChatState, Turn as TurnRow } from "../protocol/controller-api";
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


const user = (key: string): TurnRow => ({ role: "user", key, text: "q " + key }) as TurnRow;
const reply = (key: string): TurnRow => ({ role: "assistant", key, text: "answer " + key }) as TurnRow;
const log = (turns: TurnRow[], over: Partial<ChatState> = {}) =>
  mount(<Transcript state={state({ turns, ...over })} actions={actions} />);
const strip = (r: ReturnType<typeof create>) => byClass(r, "chat-rail-strip");
type Props = Record<string, (e: unknown) => void> & { "aria-label"?: string };
const keyDown = (r: ReturnType<typeof create>, key: string) =>
  act(() => (strip(r)[0]!.props as Props).onKeyDown!({ key, preventDefault() {} }));
const cardTitle = (r: ReturnType<typeof create>) => {
  const t = byClass(r, "chat-rail-card-title")[0];
  return t ? (t.children as string[]).join("") : null;
};

describe("Conversation rail", () => {
  test("one strip button with a tick per user turn", () => {
    const r = log([user("u1"), reply("a1"), user("u2"), reply("a2"), user("u3")]);
    expect(strip(r).length).toBe(1);
    expect(byClass(r, "chat-rail-tick").length).toBe(3);
    expect(byClass(r, "chat-rail-tick")[0]!.props).toHaveProperty("aria-hidden", "true");
    expect((strip(r)[0]!.props as Props)["aria-label"]).toBe("Jump to message: q u1");
  });
  test("no card until hovered or focused; the keyboard moves it", () => {
    const r = log([user("u1"), reply("a1"), user("u2"), reply("a2"), user("u3")]);
    expect(cardTitle(r)).toBeNull();
    act(() => (strip(r)[0]!.props as Props).onFocus!({}));
    expect(cardTitle(r)).toBe("q u1");
    keyDown(r, "ArrowDown");
    expect(cardTitle(r)).toBe("q u2");
    keyDown(r, "End");
    expect(cardTitle(r)).toBe("q u3");
    keyDown(r, "ArrowDown");
    expect(cardTitle(r)).toBe("q u3");
    keyDown(r, "Home");
    keyDown(r, "ArrowUp");
    expect(cardTitle(r)).toBe("q u1");
    act(() => (strip(r)[0]!.props as Props).onBlur!({}));
    expect(cardTitle(r)).toBeNull();
  });
  test("the card snippet is the last reply of that turn", () => {
    const r = log([user("u1"), reply("a1"), reply("a1b"), user("u2")]);
    act(() => (strip(r)[0]!.props as Props).onFocus!({}));
    const sn = byClass(r, "chat-rail-card-snippet")[0]!;
    expect((sn.children as string[]).join("")).toBe("answer a1b");
  });
  test("previous / next chevrons are labelled buttons", () => {
    const r = log([user("u1"), reply("a1"), user("u2")]);
    const labels = byClass(r, "chat-rail-navbtn").map((n) => (n.props as { "aria-label"?: string })["aria-label"]);
    expect(labels).toEqual(["Previous turn", "Next turn"]);
  });
  test("none for a single user turn", () => {
    expect(strip(log([user("u1"), reply("a1")])).length).toBe(0);
  });
  test("none while history loads", () => {
    expect(strip(log([user("u1"), user("u2")], { historyLoading: true })).length).toBe(0);
  });
  test("the log wrap carries has-rail only while the rail renders", () => {
    expect(byClass(log([user("u1"), reply("a1"), user("u2")]), "chat-logwrap")[0]!.props).toHaveProperty("className", "chat-logwrap has-rail");
    expect(byClass(log([user("u1"), reply("a1")]), "has-rail").length).toBe(0);
    expect(byClass(log([user("u1"), user("u2")], { historyLoading: true }), "has-rail").length).toBe(0);
  });
  test("forking to fewer turns while a tick is active does not crash", () => {
    const turns = [user("u1"), reply("a1"), user("u2"), reply("a2"), user("u3")];
    const r = log(turns);
    act(() => (strip(r)[0]!.props as Props).onFocus!({}));
    keyDown(r, "End");
    expect(cardTitle(r)).toBe("q u3");
    act(() => r.update(<Transcript state={state({ turns: turns.slice(0, 4) })} actions={actions} />));
    expect(cardTitle(r)).toBe("q u2");
  });
  test("a jump drops the follow-tail before it scrolls", async () => {
    const { ChatRail } = await import("./ChatRail");
    const order: string[] = [];
    const rect = (top: number) => ({ top, bottom: top + 10, left: 0, right: 0, width: 0, height: 10 });
    const nodes = [0, 100].map((top) => ({ getBoundingClientRect: () => rect(top) }));
    const port = {
      current: {
        scrollTop: 0,
        clientHeight: 100,
        scrollHeight: 500,
        getBoundingClientRect: () => rect(0),
        querySelectorAll: () => nodes,
        scrollTo: () => order.push("scroll"),
        addEventListener() {},
        removeEventListener() {},
      },
    } as never;
    const r = mount(<ChatRail turns={[user("u1"), user("u2")]} port={port} onJump={() => order.push("drop")} />);
    act(() => (strip(r)[0]!.props as Props).onFocus!({}));
    keyDown(r, "ArrowDown");
    act(() => (strip(r)[0]!.props as Props).onKeyDown!({ key: "Enter", preventDefault() {} }));
    expect(order).toEqual(["drop", "scroll"]);
  });
});
