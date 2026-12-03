// The canvas node under a note's click (D1574): the chat's ask, the canvas
// page's relay, and the per-note lookups — driven with fake windows, since a
// real cross-document postMessage is not something a unit test can stage.
import { describe, expect, test } from "bun:test";

import {
  answerNodeAtAsks,
  CANVAS_NODE_AT,
  CANVAS_NODE_AT_DONE,
  createNodeAtAsker,
  createNodeAtLookups,
  nodeAtOf,
  type CanvasNodeAt,
} from "./node-at";
import type { Annotation } from "./types";

const ORIGIN = "http://127.0.0.1:8000";

interface FakeMsg {
  origin: string;
  source: unknown;
  data: unknown;
}

/** A window that records what was posted TO it and lets a test deliver a
 *  message to its own listeners. */
function fakeWin(origin = ORIGIN) {
  const listeners = new Set<(e: FakeMsg) => void>();
  const posted: Array<{ data: unknown; origin: string }> = [];
  const win = {
    location: { origin },
    addEventListener: (_t: string, fn: (e: FakeMsg) => void) => listeners.add(fn),
    removeEventListener: (_t: string, fn: (e: FakeMsg) => void) => listeners.delete(fn),
    postMessage: (data: unknown, o: string) => posted.push({ data, origin: o }),
  };
  return {
    win: win as unknown as Window,
    posted,
    listeners,
    deliver: (e: FakeMsg) => {
      for (const fn of [...listeners]) fn(e);
    },
  };
}

const docOf = (w: Window) => ({ defaultView: w }) as unknown as Document;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("nodeAtOf — the answer, field by field", () => {
  test("a node with a name and a one-word kind; folder only when it has text", () => {
    expect(nodeAtOf({ name: "load", kind: "udf" })).toEqual({ name: "load", kind: "udf" });
    expect(nodeAtOf({ name: "x", kind: "folder", folder: "raw" })).toEqual({ name: "x", kind: "folder", folder: "raw" });
    expect(nodeAtOf({ name: "x", kind: "udf", folder: " " })).toEqual({ name: "x", kind: "udf" });
  });
  test("anything else is null", () => {
    for (const v of [null, undefined, "x", 3, {}, { name: "", kind: "udf" }, { name: "x" }, { name: "x", kind: "two words" }, { name: "x", kind: "a:b" }, { name: 1, kind: "udf" }]) {
      expect(nodeAtOf(v)).toBeNull();
    }
  });
});

describe("createNodeAtAsker — the chat's ask", () => {
  test("posts to the page's window, same origin, and settles on ITS answer only", async () => {
    const chat = fakeWin();
    const page = fakeWin();
    const ask = createNodeAtAsker({ win: chat.win, timeoutMs: 50 }).ask(docOf(page.win), 10, 20);
    expect(page.posted).toHaveLength(1);
    const sent = page.posted[0];
    expect(sent.origin).toBe(ORIGIN);
    const { type, req, x, y } = sent.data as { type: string; req: number; x: number; y: number };
    expect([type, x, y]).toEqual([CANVAS_NODE_AT, 10, 20]);
    // Another origin, another window, another req: none of them settle it.
    chat.deliver({ origin: "http://evil", source: page.win, data: { type: CANVAS_NODE_AT_DONE, req, node: { name: "no", kind: "udf" } } });
    chat.deliver({ origin: ORIGIN, source: fakeWin().win, data: { type: CANVAS_NODE_AT_DONE, req, node: { name: "no", kind: "udf" } } });
    chat.deliver({ origin: ORIGIN, source: page.win, data: { type: CANVAS_NODE_AT_DONE, req: req + 1000, node: { name: "no", kind: "udf" } } });
    chat.deliver({ origin: ORIGIN, source: page.win, data: { type: CANVAS_NODE_AT_DONE, req, node: { name: "load", kind: "udf" } } });
    expect(await ask).toEqual({ name: "load", kind: "udf" });
    expect(chat.listeners.size).toBe(0);
  });

  test("a page that never answers costs one wait, then is not asked again until its document is new", async () => {
    const chat = fakeWin();
    const page = fakeWin();
    const asker = createNodeAtAsker({ win: chat.win, timeoutMs: 5 });
    const doc = docOf(page.win);
    expect(await asker.ask(doc, 1, 1)).toBeNull();
    expect(page.posted).toHaveLength(1);
    expect(await asker.ask(doc, 2, 2)).toBeNull();
    expect(page.posted).toHaveLength(1); // remembered: not asked
    // A reload is a new document over the same window: asked afresh.
    void asker.ask(docOf(page.win), 3, 3);
    expect(page.posted).toHaveLength(2);
  });

  test("a page that answered null is still asked next time", async () => {
    const chat = fakeWin();
    const page = fakeWin();
    const asker = createNodeAtAsker({ win: chat.win, timeoutMs: 50 });
    const doc = docOf(page.win);
    const first = asker.ask(doc, 1, 1);
    const { req } = page.posted[0].data as { req: number };
    chat.deliver({ origin: ORIGIN, source: page.win, data: { type: CANVAS_NODE_AT_DONE, req, node: null } });
    expect(await first).toBeNull();
    void asker.ask(doc, 2, 2);
    expect(page.posted).toHaveLength(2);
  });

  test("no window, or a point that is not a number: null at once", async () => {
    const chat = fakeWin();
    const asker = createNodeAtAsker({ win: chat.win, timeoutMs: 50 });
    expect(await asker.ask({ defaultView: null } as unknown as Document, 1, 1)).toBeNull();
    expect(await asker.ask(docOf(fakeWin().win), Number.NaN, 1)).toBeNull();
  });
});

describe("answerNodeAtAsks — the canvas page's relay", () => {
  test("answers a same-origin ask to the window that asked, with the validated node", async () => {
    const page = fakeWin();
    const chat = fakeWin();
    const seen: Array<[number, number]> = [];
    const off = answerNodeAtAsks(page.win, async (x, y) => {
      seen.push([x, y]);
      return { name: "load", kind: "udf", folder: "raw" };
    });
    page.deliver({ origin: ORIGIN, source: chat.win, data: { type: CANVAS_NODE_AT, req: 7, x: 4, y: 5 } });
    await tick();
    expect(seen).toEqual([[4, 5]]);
    expect(chat.posted).toEqual([
      { data: { type: CANVAS_NODE_AT_DONE, req: 7, node: { name: "load", kind: "udf", folder: "raw" } }, origin: ORIGIN },
    ]);
    off();
    expect(page.listeners.size).toBe(0);
  });

  test("another origin, a malformed ask or no source is ignored; a lookup that throws answers null", async () => {
    const page = fakeWin();
    const chat = fakeWin();
    let asked = 0;
    answerNodeAtAsks(page.win, async () => {
      asked += 1;
      throw new Error("boom");
    });
    page.deliver({ origin: "http://evil", source: chat.win, data: { type: CANVAS_NODE_AT, req: 1, x: 1, y: 1 } });
    page.deliver({ origin: ORIGIN, source: chat.win, data: { type: CANVAS_NODE_AT, req: "1", x: 1, y: 1 } });
    page.deliver({ origin: ORIGIN, source: chat.win, data: { type: CANVAS_NODE_AT, req: 1, x: "1", y: 1 } });
    page.deliver({ origin: ORIGIN, source: null, data: { type: CANVAS_NODE_AT, req: 1, x: 1, y: 1 } });
    await tick();
    expect(asked).toBe(0);
    page.deliver({ origin: ORIGIN, source: chat.win, data: { type: CANVAS_NODE_AT, req: 2, x: 1, y: 1 } });
    await tick();
    expect(chat.posted).toEqual([{ data: { type: CANVAS_NODE_AT_DONE, req: 2, node: null }, origin: ORIGIN }]);
  });
});

// ── the lookups, per note ───────────────────────────────────────────────────

function fakeStore(initial: Annotation[] = []) {
  let list = initial;
  return {
    list: () => list,
    merge: (notes: readonly Annotation[]) => {
      const by = new Map(notes.map((n) => [n.id, n]));
      list = list.map((a) => by.get(a.id) ?? a);
    },
    set: (next: Annotation[]) => {
      list = next;
    },
  };
}

const NOW = 1_700_000_000_000;
const PAGE = "/canvases/prod/sales";
const note = (over: Partial<Annotation> = {}): Annotation => ({
  id: "n1",
  content: "slow",
  createdAt: NOW,
  kind: "point",
  x: 30,
  y: 40,
  page: PAGE,
  pageKind: "canvas",
  ...over,
});

function harness(answers: Array<CanvasNodeAt | null | "never"> = []) {
  const store = fakeStore();
  const asks: Array<{ x: number; y: number; resolve: (n: CanvasNodeAt | null) => void }> = [];
  const doc = {} as Document;
  const frame = { clientLeft: 2, clientTop: 3 } as HTMLIFrameElement;
  let where: { page: string; doc: Document; frame: HTMLIFrameElement } | null = { page: PAGE, doc, frame };
  const lookups = createNodeAtLookups({
    store,
    now: () => NOW,
    waitMs: 30,
    where: () => where,
    ask: (_d, x, y) =>
      new Promise((resolve) => {
        asks.push({ x, y, resolve });
        const a = answers.shift();
        if (a !== undefined && a !== "never") resolve(a);
      }),
  });
  return {
    store,
    asks,
    lookups,
    setWhere: (w: typeof where) => {
      where = w;
    },
    add: (n: Annotation) => {
      store.set(store.list().concat([n]));
      lookups.see(store.list());
    },
  };
}

describe("createNodeAtLookups — asked per note, patched when the answer lands", () => {
  test("a fresh canvas point note asks in the frame's viewport px and is patched on", async () => {
    const h = harness([{ name: "load_orders", kind: "udf" }]);
    h.add(note());
    expect(h.asks.map((a) => [a.x, a.y])).toEqual([[28, 37]]);
    await h.lookups.settled(["n1"]);
    expect(h.store.list()[0]).toMatchObject({ pageNodeAt: "load_orders", pageNodeAtKind: "udf" });
    expect(h.store.list()[0].pageNodeAtFolder).toBeUndefined();
    // The patch's own notification asks nothing again.
    h.lookups.see(h.store.list());
    expect(h.asks).toHaveLength(1);
  });

  test("a folder answer carries its folder; a null answer writes nothing", async () => {
    const h = harness([{ name: "inputs", kind: "folder", folder: "raw" }, null]);
    h.add(note());
    h.add(note({ id: "n2", x: 1, y: 1 }));
    await h.lookups.settled(["n1", "n2"]);
    expect(h.store.list()[0]).toMatchObject({ pageNodeAt: "inputs", pageNodeAtKind: "folder", pageNodeAtFolder: "raw" });
    expect("pageNodeAt" in h.store.list()[1]).toBe(false);
  });

  test("never asked: not a canvas, not a point, sent, another page, or a note handed back (not fresh)", () => {
    const h = harness();
    h.add(note({ id: "a", pageKind: "file" }));
    h.add(note({ id: "b", kind: undefined }));
    h.add(note({ id: "c", sent: 1 }));
    h.add(note({ id: "d", page: "/canvases/prod/other" }));
    h.add(note({ id: "e", createdAt: NOW - 60_000 }));
    h.add(note({ id: "f", page: undefined }));
    expect(h.asks).toHaveLength(0);
    h.setWhere(null);
    h.add(note({ id: "g" }));
    expect(h.asks).toHaveLength(0);
  });

  test("a fresh note made before its canvas view is known asks once the view is there", () => {
    const h = harness();
    h.setWhere(null);
    h.add(note());
    expect(h.asks).toHaveLength(0);
    h.setWhere({ page: PAGE, doc: {} as Document, frame: { clientLeft: 0, clientTop: 0 } as HTMLIFrameElement });
    h.lookups.see(h.store.list());
    expect(h.asks.map((a) => [a.x, a.y])).toEqual([[30, 40]]);
    // …and once asked, not again at the same point.
    h.lookups.see(h.store.list());
    expect(h.asks).toHaveLength(1);
  });

  test("the answer is dropped when the note went, was sent, or moved meanwhile", async () => {
    const h = harness(["never", "never", "never"]);
    h.add(note({ id: "gone" }));
    h.add(note({ id: "sent", x: 2 }));
    h.add(note({ id: "moved", x: 3 }));
    expect(h.asks).toHaveLength(3);
    h.store.set(
      h.store
        .list()
        .filter((n) => n.id !== "gone")
        .map((n) => (n.id === "sent" ? { ...n, sent: 1 as const } : n.id === "moved" ? { ...n, x: 99 } : n)),
    );
    for (const a of h.asks.slice(0, 3)) a.resolve({ name: "late", kind: "udf" });
    await tick();
    expect(h.store.list().some((n) => n.pageNodeAt)).toBe(false);
  });

  test("a note moved to a new point asks again, and the new answer replaces the old", async () => {
    const h = harness([{ name: "first", kind: "udf" }, { name: "second", kind: "folder" }]);
    h.add(note());
    await h.lookups.settled(["n1"]);
    h.store.set(h.store.list().map((n) => ({ ...n, x: 50 })));
    h.lookups.see(h.store.list());
    expect(h.asks).toHaveLength(2);
    await h.lookups.settled(["n1"]);
    expect(h.store.list()[0]).toMatchObject({ pageNodeAt: "second", pageNodeAtKind: "folder" });
  });

  test("settled waits for the lookups in flight, bounded; nothing in flight resolves at once", async () => {
    const h = harness(["never"]);
    h.add(note());
    const t0 = Date.now();
    await h.lookups.settled(["n1"]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    const t1 = Date.now();
    await h.lookups.settled(["other"]);
    expect(Date.now() - t1).toBeLessThan(20);
  });
});
