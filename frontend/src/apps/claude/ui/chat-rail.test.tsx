// THE CONVERSATION RAIL: one tick button per user message, only from two up.
// (header reused from worked-for.test.tsx)
// THE EXCHANGE FOLD: one `Worked for 2m 10s ›` row per user message, above the
// final answer, hiding the exchange's tool rows / thinking / earlier prose.
// Closed by default; the reader's click opens it. A live exchange has none.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import type { ChatState, Turn as TurnRow } from "../protocol/controller-api";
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
    const realMM = globalThis.matchMedia;
    globalThis.matchMedia = (() => ({ matches: true })) as never;
    const order: string[] = [];
    const f = fakePort([0, 100], { onScroll: () => order.push("scroll") });
    const r = mount(<ChatRail turns={[user("u1"), user("u2")]} port={f.port} onJump={() => order.push("drop")} />);
    act(() => (strip(r)[0]!.props as Props).onFocus!({}));
    keyDown(r, "ArrowDown");
    act(() => (strip(r)[0]!.props as Props).onKeyDown!({ key: "Enter", preventDefault() {} }));
    globalThis.matchMedia = realMM;
    expect(order).toEqual(["drop", "scroll"]);
  });
});

// A scroller whose user turns sit at fixed content offsets, so the rects move
// with `scrollTop` the way a real port's do. `ownerDocument` collects the
// document listeners the rail adds, to drive its arrow keys by hand.
function fakePort(tops: number[], o: { clientHeight?: number; scrollHeight?: number; onScroll?: () => void } = {}) {
  const rect = (top: number) => ({ top, bottom: top + 10, left: 0, right: 0, width: 0, height: 10 });
  const docL: Record<string, Array<(e: unknown) => void>> = {};
  const body = { tag: "body" };
  const doc = {
    body,
    documentElement: { tag: "html" },
    addEventListener: (t: string, fn: (e: unknown) => void) => (docL[t] ??= []).push(fn),
    removeEventListener: (t: string, fn: (e: unknown) => void) => (docL[t] = (docL[t] ?? []).filter((x) => x !== fn)),
  };
  let top = 0;
  const elL: Record<string, Array<() => void>> = {};
  const inside = new Set<unknown>();
  const el = {
    get scrollTop() {
      return top;
    },
    set scrollTop(v: number) {
      top = v;
      o.onScroll?.();
      (elL.scroll ?? []).forEach((fn) => fn());
    },
    clientHeight: o.clientHeight ?? 900,
    scrollHeight: o.scrollHeight ?? 5900,
    ownerDocument: doc,
    getBoundingClientRect: () => rect(0),
    querySelectorAll: () => tops.map((t) => ({ getBoundingClientRect: () => rect(t - top) })),
    querySelector: () => null,
    contains: (n: unknown) => n === el || inside.has(n),
    addEventListener: (t: string, fn: () => void) => (elL[t] ??= []).push(fn),
    removeEventListener: (t: string, fn: () => void) => (elL[t] = (elL[t] ?? []).filter((x) => x !== fn)),
  };
  /** A node inside the port; `owns` = it matches the rail's "owns its arrows" selectors. */
  const node = (owns = false) => {
    const n = { closest: () => (owns ? n : null) };
    inside.add(n);
    return n;
  };
  const fire = (t: string, e: Record<string, unknown>) => {
    const ev = { defaultPrevented: false, preventDefault() {}, ...e, type: t };
    act(() => (docL[t] ?? []).forEach((fn) => fn(ev)));
  };
  return { port: { current: el } as never, el, body, node, fire, outside: { closest: () => null } };
}

describe("Conversation rail — previous / next", () => {
  const realMM = globalThis.matchMedia;
  const instant = () => {
    // Reduced motion: `animateScroll` writes the landing at once.
    globalThis.matchMedia = (() => ({ matches: true })) as never;
  };
  afterEach(() => {
    globalThis.matchMedia = realMM;
  });
  const navBtn = (r: ReturnType<typeof create>, i: 0 | 1) => byClass(r, "chat-rail-navbtn")[i]!.props as Props & { disabled?: boolean };
  const turns4 = [user("u1"), reply("a1"), user("u2"), reply("a2"), user("u3"), reply("a3"), user("u4")];

  test("Previous goes back past the turn just jumped to, never to it again (the stuck chevron)", async () => {
    instant();
    const { ChatRail } = await import("./ChatRail");
    // Turns 2 and 3 are close together: landing on 2 leaves 3 on screen.
    const f = fakePort([0, 1000, 1100, 2000]);
    const r = mount(<ChatRail turns={turns4} port={f.port} />);
    act(() => navBtn(r, 1).onClick!({}));
    expect(f.el.scrollTop).toBe(976);
    act(() => navBtn(r, 1).onClick!({}));
    expect(f.el.scrollTop).toBe(1076);
    act(() => navBtn(r, 0).onClick!({}));
    expect(f.el.scrollTop).toBe(976);
    act(() => navBtn(r, 0).onClick!({}));
    expect(f.el.scrollTop).toBe(0);
  });

  test("a second press while a jump runs steps on from its landing", async () => {
    const { ChatRail } = await import("./ChatRail");
    const f = fakePort([0, 1000, 1100, 2000]);
    const r = mount(<ChatRail turns={turns4} port={f.port} />);
    act(() => navBtn(r, 1).onClick!({}));
    act(() => navBtn(r, 1).onClick!({}));
    await act(() => new Promise((res) => setTimeout(res, 250)));
    expect(f.el.scrollTop).toBe(1076);
  });

  test("↑ / ↓ after a click in the chat step like the chevrons", async () => {
    instant();
    const { ChatRail } = await import("./ChatRail");
    const f = fakePort([0, 1000, 1100, 2000]);
    mount(<ChatRail turns={turns4} port={f.port} />);
    f.fire("pointerdown", { target: f.node() });
    f.fire("keydown", { key: "ArrowDown", target: f.body });
    expect(f.el.scrollTop).toBe(976);
    f.fire("keydown", { key: "ArrowDown", target: f.body });
    f.fire("keydown", { key: "ArrowUp", target: f.body });
    expect(f.el.scrollTop).toBe(976);
    // A focused button in the log (a tool chip) passes the keys on too.
    f.fire("keydown", { key: "ArrowUp", target: f.node() });
    expect(f.el.scrollTop).toBe(0);
  });

  test("…but not from the composer, a field or an open card, with a modifier, or once taken", async () => {
    instant();
    const { ChatRail } = await import("./ChatRail");
    const f = fakePort([0, 1000, 1100, 2000]);
    mount(<ChatRail turns={turns4} port={f.port} />);
    // Last press outside the port (the composer): keys on <body> are not ours.
    f.fire("pointerdown", { target: f.outside });
    f.fire("keydown", { key: "ArrowDown", target: f.body });
    // Last press on an open question card.
    f.fire("pointerdown", { target: f.node(true) });
    f.fire("keydown", { key: "ArrowDown", target: f.body });
    // Focus in a field inside the log.
    f.fire("keydown", { key: "ArrowDown", target: f.node(true) });
    expect(f.el.scrollTop).toBe(0);
    f.fire("pointerdown", { target: f.node() });
    f.fire("keydown", { key: "ArrowDown", target: f.body, shiftKey: true });
    f.fire("keydown", { key: "ArrowDown", target: f.body, metaKey: true });
    f.fire("keydown", { key: "ArrowDown", target: f.body, defaultPrevented: true });
    expect(f.el.scrollTop).toBe(0);
    f.fire("keydown", { key: "ArrowDown", target: f.body });
    expect(f.el.scrollTop).toBe(976);
  });

  test("PageDown on <body> stops a running jump (it never reaches the port to cancel it)", async () => {
    const { ChatRail } = await import("./ChatRail");
    const f = fakePort([0, 1000, 1100, 2000]);
    mount(<ChatRail turns={turns4} port={f.port} />);
    f.fire("pointerdown", { target: f.node() });
    f.fire("keydown", { key: "ArrowDown", target: f.body });
    f.fire("keydown", { key: "PageDown", target: f.body });
    const at = f.el.scrollTop;
    await act(() => new Promise((res) => setTimeout(res, 250)));
    expect(f.el.scrollTop).toBe(at);
    expect(at).toBeLessThan(976);
  });

  test("chevrons disable at the ends: none before the first turn, none at the bottom", async () => {
    instant();
    const { ChatRail } = await import("./ChatRail");
    // max scroll 1500: turns 3 and 4 both land on the end.
    const f = fakePort([0, 1000, 1600, 2000], { scrollHeight: 2400 });
    const r = mount(<ChatRail turns={turns4} port={f.port} />);
    expect(navBtn(r, 0).disabled).toBe(true);
    expect(navBtn(r, 1).disabled).toBe(false);
    act(() => navBtn(r, 1).onClick!({}));
    act(() => navBtn(r, 1).onClick!({}));
    expect(f.el.scrollTop).toBe(1500);
    // The rail re-reads on scroll (a frame later): nothing below the end.
    await act(() => new Promise((res) => setTimeout(res, 10)));
    expect(navBtn(r, 0).disabled).toBe(false);
    expect(navBtn(r, 1).disabled).toBe(true);
  });
});
