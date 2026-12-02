// THE BAR'S DESTINATION (SPEC §56 WS-53): the dim "→ <chat>" after the
// sentence, in the foreign posture only — no node at all without one, and the
// first thing the fit folds away.
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { expect, test } from "bun:test";

const { buildBarNode, createBarPush, paintBar } = await import("./AnnBar");

interface N {
  [k: string]: unknown;
  cls: Set<string>;
  kids: N[];
  parent: N | null;
  textContent: string;
  className: string;
  clientWidth: number;
  append(...ks: N[]): void;
  querySelector(sel: string): N | null;
}

/** A tree of fake nodes with the little a bar's build and paint touch: class
 *  lookup by `.a`, descendant `.a b`, and the three measurements the fit reads. */
function makeDoc(widths: Record<string, number>, box: number) {
  const doc: Record<string, unknown> = {};
  const node = (tag: string): N => {
    const n = {
      tag,
      cls: new Set<string>(),
      kids: [],
      parent: null,
      textContent: "",
      innerHTML: "",
      dataset: {},
      style: { setProperty() {} },
      title: "",
      ownerDocument: doc,
      get className() {
        return [...n.cls].join(" ");
      },
      set className(v: string) {
        n.cls = new Set(v.split(" ").filter(Boolean));
      },
      classList: {
        add: (...c: string[]) => c.forEach((x) => n.cls.add(x)),
        remove: (...c: string[]) => c.forEach((x) => n.cls.delete(x)),
        contains: (c: string) => n.cls.has(c),
        toggle: (c: string, on?: boolean) => (on === undefined ? !n.cls.delete(c) || (n.cls.add(c), true) : on ? n.cls.add(c) : n.cls.delete(c)),
      },
      setAttribute() {},
      addEventListener() {},
      append(...ks: N[]) {
        for (const k of ks) {
          k.parent = n;
          n.kids.push(k);
        }
      },
      appendChild(k: N) {
        if (k.parent) (k as unknown as { remove(): void }).remove();
        n.append(k);
        return k;
      },
      get children() {
        return n.kids;
      },
      remove() {
        if (!n.parent) return;
        n.parent.kids = n.parent.kids.filter((k) => k !== n);
        n.parent = null;
      },
      querySelector(sel: string): N | null {
        const parts = sel.split(" ");
        const walk = (from: N, i: number): N | null => {
          for (const k of from.kids) {
            const want = parts[i];
            const hit = want.startsWith(".") ? k.cls.has(want.slice(1)) : k.tag === want;
            if (hit) {
              if (i === parts.length - 1) return k;
              const deeper = walk(k, i + 1);
              if (deeper) return deeper;
            }
            const down = walk(k, i);
            if (down) return down;
          }
          return null;
        };
        return walk(n, 0);
      },
      get offsetWidth() {
        for (const c of n.cls) if (c in widths) return widths[c];
        return 0;
      },
      get scrollWidth() {
        return n.cls.has("txt") ? widths.txt : (n.offsetWidth as number);
      },
      clientWidth: box,
    } as unknown as N;
    return n;
  };
  doc.createElement = node;
  doc.adoptNode = (k: N) => k;
  doc.defaultView = {
    getComputedStyle: () => ({ columnGap: "10px", paddingLeft: "0px", paddingRight: "0px", getPropertyValue: () => "" }),
    ResizeObserver: undefined,
  };
  return doc as unknown as Document;
}

// Real nodes' children are made by innerHTML in the browser; the fake has none,
// so give the bar the picker, the lead's tag <b> and the buttons by hand.
function bar(widths: Record<string, number>, box: number) {
  const doc = makeDoc(widths, box);
  const el = buildBarNode(doc, { onDone() {}, onStop() {}, onDiscard() {}, onResize() {} }) as unknown as N;
  const tag = el.querySelector(".tag") as N;
  const b = (doc as unknown as { createElement(t: string): N }).createElement("b");
  tag.append(b);
  const slot = el.querySelector(".slot") as N;
  const picker = (doc as unknown as { createElement(t: string): N }).createElement("div");
  picker.cls.add("picker");
  slot.append(picker);
  return { doc, el };
}

const state = (doc: Document, extra: Record<string, unknown> = {}) =>
  ({ mode: "comment", clock: "", picker: null, ownDoc: doc, ...extra }) as never;

test("no destination: the bar has no .dest node — byte for byte what it was", () => {
  const { doc, el } = bar({ tag: 60, slot: 100, discard: 30, done: 70, txt: 100 }, 800);
  paintBar(el as unknown as HTMLElement, state(doc));
  expect(el.querySelector(".dest")).toBeNull();
  expect(el.cls.has("t0")).toBe(false);
});

test("a destination draws '→ title' after the sentence, inside the lead", () => {
  const { doc, el } = bar({ tag: 60, slot: 100, discard: 30, done: 70, txt: 100, dest: 80 }, 800);
  paintBar(el as unknown as HTMLElement, state(doc, { destination: "Fix the chart" }));
  const dest = el.querySelector(".dest") as N;
  expect(dest.textContent).toBe("→ Fix the chart");
  const lead = el.querySelector(".lead") as N;
  expect(lead.kids.map((k) => k.className)).toEqual(["tag", "txt", "dest"]);
  expect(el.cls.has("t0")).toBe(false);
  // Repainting reuses the node.
  paintBar(el as unknown as HTMLElement, state(doc, { destination: "New chat" }));
  expect(lead.kids).toHaveLength(3);
  expect(dest.textContent).toBe("→ New chat");
});

test("narrow: the destination folds FIRST, leaving the sentence and every control", () => {
  const w = { tag: 60, slot: 100, discard: 30, done: 70, txt: 100, dest: 80 };
  const need = 60 + 100 + 30 + 70 + 10 * 3; // tag + parts + gaps
  // Room for the sentence but not the destination too.
  const { doc, el } = bar(w, need + 10 + 100 + 10 + 80 - 1);
  paintBar(el as unknown as HTMLElement, state(doc, { destination: "x" }));
  expect(el.cls.has("t0")).toBe(true);
  expect(el.cls.has("t1")).toBe(false);
  expect(el.cls.has("t2")).toBe(false);
  // Wide again: it comes back.
  el.clientWidth = need + 10 + 100 + 10 + 80;
  paintBar(el as unknown as HTMLElement, state(doc, { destination: "x" }));
  expect(el.cls.has("t0")).toBe(false);
});

test("a destination that goes away takes its node with it", () => {
  const { doc, el } = bar({ tag: 60, slot: 100, discard: 30, done: 70, txt: 100, dest: 80 }, 800);
  paintBar(el as unknown as HTMLElement, state(doc, { destination: "x" }));
  paintBar(el as unknown as HTMLElement, state(doc, { destination: null }));
  expect(el.querySelector(".dest")).toBeNull();
});

// ── THE HOST'S BAR ON A PAGE WITH NOTHING TO MARK (SPEC §56 WS-53) ─────────

test("a warning takes the sentence's place, glyph first, on the comment face — trash and ✓ Done kept", () => {
  const { doc, el } = bar({ tag: 60, slot: 0, discard: 30, done: 70, txt: 100 }, 800);
  paintBar(el as unknown as HTMLElement, state(doc, { warning: "This page can't be commented on or captured." }));
  expect(el.cls.has("show")).toBe(true);
  expect(el.cls.has("warn")).toBe(true);
  expect(el.cls.has("rec")).toBe(false);
  expect((el.querySelector(".tag b") as N).textContent).toBe("Comment");
  const txt = el.querySelector(".txt") as N;
  expect(String(txt.innerHTML)).toContain("ic-warn");
  expect((txt.kids[txt.kids.length - 1] as N).textContent).toBe("This page can't be commented on or captured.");
  expect(el.querySelector(".discard")).not.toBeNull();
  expect(el.querySelector(".done")).not.toBeNull();
});

test("…the voice face: the mic's tag and the ■; and without a warning, the sentence is back", () => {
  const { doc, el } = bar({ tag: 60, slot: 0, discard: 30, done: 70, stop: 70, txt: 100 }, 800);
  paintBar(el as unknown as HTMLElement, state(doc, { mode: "recording", clock: "0:07 · 1", warning: "No." }));
  expect(el.cls.has("rec")).toBe(true);
  expect(el.cls.has("warn")).toBe(true);
  expect((el.querySelector(".tag b") as N).textContent).toBe("Voice annotation");
  // (The ■ and its clock are the bar's own, shown by `.rec`.)
  expect(el.querySelector(".stop")).not.toBeNull();
  paintBar(el as unknown as HTMLElement, state(doc));
  expect(el.cls.has("warn")).toBe(false);
  expect((el.querySelector(".txt") as N).textContent).toBe("Click on a spot and type what to change.");
});

// ── SEVERAL PAINTERS, ONE BAR (the panel's kept chats, SPEC §56 WS-53) ──────

test("the slot holds ONE picker: this paint's — the previous painter's goes", () => {
  const { doc, el } = bar({}, 800);
  const slot = el.querySelector(".slot") as N;
  const mine = (doc as unknown as { createElement(t: string): N }).createElement("div");
  paintBar(el as unknown as HTMLElement, state(doc, { picker: mine }));
  expect(slot.kids).toEqual([mine]);
  // Painting again with the same picker removes nothing.
  paintBar(el as unknown as HTMLElement, state(doc, { picker: mine }));
  expect(slot.kids).toEqual([mine]);
});

function pushDoc() {
  const margins: Array<string | null> = [];
  const doc = {
    documentElement: {
      style: {
        setProperty: (_n: string, v: string) => margins.push(v),
        removeProperty: () => margins.push(null),
      },
    },
  } as unknown as Document;
  return { doc, margins };
}

test("with owners, a hidden pusher's hand-back leaves the margin the shown one put on", () => {
  const { doc, margins } = pushDoc();
  const a = createBarPush({});
  const b = createBarPush({});
  a(doc);
  b(doc); // B is shown and pushes the same document
  a(null); // A, hidden, hands its margin "back"
  expect(margins).toEqual(["43px", "43px"]);
  b(null); // the owner's own hand-back is real
  expect(margins).toEqual(["43px", "43px", null]);
});

test("without an owner the hand-back is the old unconditional one", () => {
  const { doc, margins } = pushDoc();
  const a = createBarPush();
  const b = createBarPush();
  a(doc);
  b(doc);
  a(null);
  expect(margins).toEqual(["43px", "43px", null]);
});
