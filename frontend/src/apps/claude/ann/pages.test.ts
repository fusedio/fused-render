// NOTES REMEMBER THEIR PAGE (SPEC §56 WS-55): the stamp at creation, the
// per-page pin filter, the chip's caption and the send's split — each asked
// with pages on (the workspace panel's chat) and off (every other host, which
// must not change at all).
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { describe, expect, test } from "bun:test";

const { createMemoryParamsStore } = await import("../params/store");
const { ANN_PARAM, createAnnStore, parseAnnotations } = await import("./store");
const { paintPins } = await import("./layer");
const { chipsOf } = await import("./AnnChips");
const { chipPageLabel, noteOnPage, placeOf, splitByPage } = await import("./pages");
import type { AnnPage, Annotation } from "./types";

const A: AnnPage = { key: "/explorer/view/w/a.html", label: "a.html", path: "/w/a.html", kind: "file" };
const B: AnnPage = { key: "/home", label: "Home", path: null, kind: "page" };

function storeOn(page: () => AnnPage | null) {
  const params = createMemoryParamsStore();
  let n = 0;
  let t = 1000;
  const store = createAnnStore({ params, now: () => t++, newId: () => "id" + ++n, page });
  return { params, store };
}

describe("noteOnPage / splitByPage / chipPageLabel", () => {
  test("without pages every note is on screen — today's behaviour", () => {
    expect(noteOnPage({ page: "x" }, null, false)).toBe(true);
    expect(noteOnPage({}, null, false)).toBe(true);
  });

  test("with pages: a legacy note (no page) belongs to whatever target there is", () => {
    expect(noteOnPage({}, A.key, true)).toBe(true);
    expect(noteOnPage({}, null, true)).toBe(true);
  });

  test("with pages: a note is on screen only while ITS page is", () => {
    expect(noteOnPage({ page: A.key }, A.key, true)).toBe(true);
    expect(noteOnPage({ page: A.key }, B.key, true)).toBe(false);
    expect(noteOnPage({ page: A.key }, null, true)).toBe(false);
  });

  test("the send's split keeps list order and groups the rest by page", () => {
    const notes = [
      { id: "1", page: A.key },
      { id: "2", page: B.key },
      { id: "3" },
      { id: "4", page: B.key },
      { id: "5", page: "/x" },
    ];
    const { here, elsewhere } = splitByPage(notes, A.key, true);
    expect(here.map((n) => n.id)).toEqual(["1", "3"]);
    expect([...elsewhere.keys()]).toEqual([B.key, "/x"]);
    expect(elsewhere.get(B.key)!.map((n) => n.id)).toEqual(["2", "4"]);
    // Off: nothing is elsewhere.
    expect(splitByPage(notes, null, false).elsewhere.size).toBe(0);
  });

  test("a chip names another page by its label, else its path's leaf", () => {
    expect(chipPageLabel({ page: A.key, pageLabel: "a.html" }, B.key, true)).toBe("a.html");
    expect(chipPageLabel({ page: A.key, pagePath: "/w/dash.html" }, B.key, true)).toBe("dash.html");
    expect(chipPageLabel({ page: A.key }, B.key, true)).toBe("another page");
    // On screen, or no pages: no caption.
    expect(chipPageLabel({ page: A.key, pageLabel: "a.html" }, A.key, true)).toBeNull();
    expect(chipPageLabel({ page: A.key, pageLabel: "a.html" }, B.key, false)).toBeNull();
  });
});

describe("the store stamps every new note with the page on screen", () => {
  test("add stamps key, label and path — and the param carries them", () => {
    let page: AnnPage | null = A;
    const { params, store } = storeOn(() => page);
    store.add({ content: "bigger", tag: "h1" });
    page = B;
    store.add({ content: "", kind: "point", x: 1, y: 2 });
    const [a, b] = store.list();
    expect([a.page, a.pageLabel, a.pagePath]).toEqual([A.key, "a.html", "/w/a.html"]);
    // A page with no path stamps no `pagePath` at all.
    expect([b.page, b.pageLabel, "pagePath" in b]).toEqual([B.key, "Home", false]);
    expect(parseAnnotations(params.get(ANN_PARAM)).map((n) => n.page)).toEqual([A.key, B.key]);
  });

  test("add stamps the page's own address as pageUrl when it has one", () => {
    const { store } = storeOn(() => ({ ...A, url: "/explorer/view/w/a.html?x=1" }));
    store.add({ content: "x" });
    expect(store.list()[0].pageUrl).toBe("/explorer/view/w/a.html?x=1");
    const { store: bare } = storeOn(() => A);
    bare.add({ content: "y" });
    expect("pageUrl" in bare.list()[0]).toBe(false);
  });

  test("a note that already names its page keeps it; no page, no stamp", () => {
    let page: AnnPage | null = A;
    const { store } = storeOn(() => page);
    store.add({ content: "x", page: "/kept" });
    page = null;
    store.add({ content: "y" });
    expect(store.list().map((n) => n.page)).toEqual(["/kept", undefined]);
  });

  test("a host lookup that throws costs the stamp, never the note", () => {
    const { store } = storeOn(() => {
      throw new Error("frame gone");
    });
    store.add({ content: "still here" });
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0].page).toBeUndefined();
  });

  test("without a page getter nothing is stamped (every other host)", () => {
    const params = createMemoryParamsStore();
    const store = createAnnStore({ params, now: () => 1, newId: () => "i" });
    store.add({ content: "x" });
    expect("page" in store.list()[0]).toBe(false);
  });
});

/** A pins container with just the surface the painter touches. */
function pinsBox() {
  const kids: Array<Record<string, unknown>> = [];
  const box = {
    innerHTML: "",
    style: {} as Record<string, string>,
    appendChild(n: Record<string, unknown>) {
      kids.push(n);
    },
    ownerDocument: {
      createElement: () => ({ className: "", style: {}, textContent: "", title: "", onclick: null }),
    },
  };
  return { box: box as unknown as Element, kids };
}

const note = (id: string, over: Partial<Annotation> = {}): Annotation =>
  ({ id, content: id, kind: "point", x: 10, y: 10, createdAt: 2000, ...over }) as Annotation;

function paint(list: Annotation[], onPage?: (c: Annotation) => boolean, roundStart = 1000) {
  const p = pinsBox();
  paintPins({
    pins: p.box,
    stage: { clientWidth: 800, clientHeight: 600 },
    armed: true,
    list,
    roundStart,
    doc: { defaultView: { scrollX: 0, scrollY: 0 } } as unknown as Document,
    xo: false,
    resolve: () => null,
    onPinClick: () => {},
    ...(onPage ? { onPage } : {}),
  });
  return p.kids.map((k) => k.textContent);
}

describe("pins are drawn only for the page on screen", () => {
  const list = [
    note("1", { page: A.key }),
    note("2", { page: B.key }),
    note("3"), // legacy: whatever target there is
    note("4", { page: A.key }),
  ];

  test("on A: A's notes and the legacy one, each with its WHOLE-list letter", () => {
    expect(paint(list, (c) => noteOnPage(c, A.key, true))).toEqual(["A", "C", "D"]);
  });

  test("on B: B's note keeps its letter B", () => {
    expect(paint(list, (c) => noteOnPage(c, B.key, true))).toEqual(["B", "C"]);
  });

  test("no filter (every other host): every note pins, as before", () => {
    expect(paint(list)).toEqual(["A", "B", "C", "D"]);
  });

  test("the round gate still holds: A's notes of THIS round show again on coming back to A", () => {
    // Round armed at 1500: note 1 is older, note 4 is this round's. Going to B
    // and back to A moves the target but not the round, so 4 pins again and 1
    // stays a chip.
    const round = [note("1", { page: A.key, createdAt: 1200 }), note("2", { page: B.key }), note("4", { page: A.key, createdAt: 1600 })];
    expect(paint(round, (c) => noteOnPage(c, B.key, true), 1500)).toEqual(["B"]);
    expect(paint(round, (c) => noteOnPage(c, A.key, true), 1500)).toEqual(["C"]);
  });
});

describe("chips name another page's note", () => {
  const list = [note("1", { page: A.key, pageLabel: "a.html" }), note("2", { page: B.key, pageLabel: "Home" }), note("3", { sent: 1 })];

  test("with pages: a chip off this page carries its label; letters stay by whole-list position", () => {
    const chips = chipsOf(list, { current: B.key });
    expect(chips.map((c) => [c.label, c.pageLabel])).toEqual([
      ["A", "a.html"],
      ["B", undefined],
    ]);
  });

  test("without pages: no captions at all", () => {
    expect(chipsOf(list).some((c) => c.pageLabel)).toBe(false);
  });
});

describe("placeOf and a chip of another VIEW of the page on screen", () => {
  test("the key without its view; a snapshot is still another page", () => {
    expect(placeOf("/w/a.html?_mode=code")).toBe("/w/a.html");
    expect(placeOf("/w/a.html?_mode=code&_snapshot=abc")).toBe("/w/a.html?_snapshot=abc");
    expect(placeOf("/w/a.html%3F_mode=code")).toBe("/w/a.html%3F_mode=code");
  });

  test("a note made in the Code view, the Preview on screen: the chip names the view", () => {
    const note = { page: "/w/a.html?_mode=code", pageLabel: "a.html", pageMode: "Code" };
    expect(chipPageLabel(note, "/w/a.html", true)).toBe("Code view");
    expect(chipPageLabel({ ...note, pageMode: undefined }, "/w/a.html", true)).toBe("another view");
    // Another snapshot of the file is another page: its label.
    expect(chipPageLabel(note, "/w/a.html?_snapshot=abc", true)).toBe("a.html");
  });
});
