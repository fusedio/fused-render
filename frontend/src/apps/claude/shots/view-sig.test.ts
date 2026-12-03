// Which view a picture is of (D1575): the signature read off a frame's
// document, and the one rule that leaves a page's camera screenshot off a send
// whose overview shows the same view.
import { describe, expect, test } from "bun:test";

import { ANN_BAR_PUSH } from "../ann/types";
import { readViewSig, sameView, shotsShownByOverview, viewSigAcross } from "./view-sig";
import type { Attachment } from "./types";

/** A frame over a readable document: scrolled to `sy`, the given viewport and
 *  content size, and (`pushed`) the mode bar's margin on its root, exactly
 *  as `createBarPush` writes it — which lengthens the document by its px. The
 *  root's scroll height never reads below its client height (the viewport).
 *  `inner` are the document's other elements; its window records listeners. */
function frameOf(
  o: {
    sx?: number;
    sy?: number;
    w?: number;
    h?: number;
    sw?: number;
    sh?: number;
    pushed?: boolean;
    inner?: Array<{ tagName?: string; scrollLeft?: number; scrollTop?: number }>;
  } = {},
) {
  const inset = o.pushed ? parseFloat(ANN_BAR_PUSH) : 0;
  const style = {
    getPropertyValue: (n: string) => (o.pushed && n === "margin-top" ? ANN_BAR_PUSH : ""),
    getPropertyPriority: (n: string) => (o.pushed && n === "margin-top" ? "important" : ""),
  };
  const h = o.h ?? 800;
  const root = {
    tagName: "HTML",
    style,
    scrollLeft: 0,
    scrollTop: 0,
    scrollWidth: o.sw ?? 1200,
    scrollHeight: Math.max((o.sh ?? 3000) + inset, h),
    clientHeight: h,
  };
  const inner = (o.inner ?? []).map((e) => ({ tagName: "DIV", scrollLeft: 0, scrollTop: 0, ...e }));
  const listeners = new Map<string, Set<() => void>>();
  const doc = {
    defaultView: {
      scrollX: o.sx ?? 0,
      scrollY: o.sy ?? 0,
      innerWidth: o.w ?? 1200,
      innerHeight: h,
      addEventListener: (t: string, fn: () => void) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t)!.add(fn);
      },
      removeEventListener: (t: string, fn: () => void) => listeners.get(t)?.delete(fn),
      fire: (t: string) => {
        for (const fn of listeners.get(t) ?? []) fn();
      },
      listening: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
    },
    documentElement: root,
    scrollingElement: root,
    getElementsByTagName: () => [root, ...inner],
  };
  return { contentDocument: doc } as unknown as HTMLIFrameElement;
}

/** The frame's window, to move its view in a test. */
const winOf = (f: HTMLIFrameElement) =>
  f.contentDocument!.defaultView as unknown as { scrollY: number; fire(t: string): void; listening(): number };

describe("readViewSig", () => {
  test("scroll offsets, viewport and document size, rounded", () => {
    expect(readViewSig(frameOf({ sx: 0.4, sy: 120.6 }))).toBe("0,121,1200,800,1200,3000");
  });

  test("the mode bar's push is taken back off: armed and unarmed read the same view", () => {
    const unarmed = readViewSig(frameOf({ sy: 200 }));
    const armed = readViewSig(frameOf({ sy: 200, pushed: true }));
    expect(armed).toBe(unarmed);
    // A margin that is not the bar's own (not important) is the page's: kept.
    const own = frameOf({ sy: 200, pushed: true });
    (own.contentDocument!.documentElement.style as unknown as { getPropertyPriority: () => string }).getPropertyPriority = () => "";
    expect(readViewSig(own)).not.toBe(unarmed);
  });

  test("scrolled, resized or a longer document: another view", () => {
    const base = readViewSig(frameOf());
    expect(readViewSig(frameOf({ sy: 1 }))).not.toBe(base);
    expect(readViewSig(frameOf({ w: 1000 }))).not.toBe(base);
    expect(readViewSig(frameOf({ sh: 3100 }))).not.toBe(base);
  });

  test("a short page: the push is taken back off only down to the viewport's floor", () => {
    const unarmed = readViewSig(frameOf({ sh: 500 }));
    expect(unarmed).toBe("0,0,1200,800,1200,800");
    expect(readViewSig(frameOf({ sh: 500, pushed: true }))).toBe(unarmed);
    // Content just short of the viewport, pushed past it: still the same view.
    expect(readViewSig(frameOf({ sh: 780, pushed: true }))).toBe(readViewSig(frameOf({ sh: 780 })));
  });

  test("an inner scroll box is part of the view: moved while the window did not is another view", () => {
    const still = readViewSig(frameOf({ inner: [{}, {}] }));
    const moved = readViewSig(frameOf({ inner: [{}, { scrollTop: 300 }] }));
    expect(moved).toBe("0,0,1200,800,1200,3000;2:0,300");
    expect(moved).not.toBe(still);
    expect(readViewSig(frameOf({ inner: [{ scrollTop: 300 }, {}] }))).not.toBe(moved);
    // Same box, same offset: the same view.
    expect(readViewSig(frameOf({ inner: [{}, { scrollTop: 300 }] }))).toBe(moved);
  });

  test("a nested frame, object or embed: no signature (what scrolled inside it cannot be read)", () => {
    for (const tagName of ["IFRAME", "FRAME", "OBJECT", "EMBED"]) {
      expect(readViewSig(frameOf({ inner: [{ tagName }] }))).toBeNull();
    }
  });

  test("a document that cannot be read has no signature", () => {
    expect(readViewSig(null)).toBeNull();
    // Cross-origin: no contentDocument.
    expect(readViewSig({ contentDocument: null } as unknown as HTMLIFrameElement)).toBeNull();
    // …or one that throws on the read.
    const throws = {
      get contentDocument(): Document {
        throw new Error("SecurityError");
      },
    } as unknown as HTMLIFrameElement;
    expect(readViewSig(throws)).toBeNull();
    // A window with nothing to measure.
    const empty = { contentDocument: { defaultView: {}, documentElement: { style: {} } } } as unknown as HTMLIFrameElement;
    expect(readViewSig(empty)).toBeNull();
  });

  test("sameView: both known and equal", () => {
    expect(sameView("a", "a")).toBe(true);
    expect(sameView("a", "b")).toBe(false);
    expect(sameView(null, null)).toBe(false);
    expect(sameView(undefined, "a")).toBe(false);
  });
});

describe("viewSigAcross — the view a capture's pixels are of", () => {
  test("nothing moved: the signature read as the capture started, and the watch is let go", () => {
    const f = frameOf({ sy: 200 });
    const end = viewSigAcross(f);
    expect(winOf(f).listening()).toBe(2);
    expect(end()).toBe(readViewSig(frameOf({ sy: 200 })));
    expect(winOf(f).listening()).toBe(0);
  });

  test("scrolled during the capture and still there: unknown", () => {
    const f = frameOf({ sy: 200 });
    const end = viewSigAcross(f);
    winOf(f).scrollY = 900;
    expect(end()).toBeNull();
  });

  test("scrolled there and back during the capture (a scroll or resize was seen): unknown", () => {
    for (const type of ["scroll", "resize"]) {
      const f = frameOf({ sy: 200 });
      const end = viewSigAcross(f);
      winOf(f).fire(type);
      expect(end()).toBeNull();
    }
  });

  test("a view that cannot be read stays unknown", () => {
    expect(viewSigAcross(null)()).toBeNull();
    expect(viewSigAcross({ contentDocument: null } as unknown as HTMLIFrameElement)()).toBeNull();
  });
});

describe("shotsShownByOverview — which screenshots a send leaves off", () => {
  const SIG = readViewSig(frameOf({ sy: 200 }))!;
  const overview = (over: Partial<Attachment> = {}): Attachment => ({
    id: "ov",
    kind: "overview",
    view: "/shots/ov.png",
    page: "/w/a.html",
    viewSig: SIG,
    ...over,
  });
  const shot = (over: Partial<Attachment> = {}): Attachment => ({
    id: "s1",
    kind: "pane",
    seat: "pane",
    view: "/shots/s1.png",
    page: "/w/a.html",
    viewSig: SIG,
    ...over,
  });

  test("same page, same view: the screenshot is shown by the overview", () => {
    expect([...shotsShownByOverview([overview()], [shot()])]).toEqual(["s1"]);
  });

  test("scrolled since: both kept", () => {
    const scrolled = readViewSig(frameOf({ sy: 900 }))!;
    expect(shotsShownByOverview([overview()], [shot({ viewSig: scrolled })]).size).toBe(0);
  });

  test("another view mode is another page key: both kept", () => {
    expect(shotsShownByOverview([overview()], [shot({ page: "/w/a.html?_mode=code" })]).size).toBe(0);
  });

  test("a view that could not be read (cross-origin, a throw): both kept", () => {
    expect(shotsShownByOverview([overview({ viewSig: undefined })], [shot()]).size).toBe(0);
    expect(shotsShownByOverview([overview()], [shot({ viewSig: undefined })]).size).toBe(0);
  });

  test("an overview with no picture (failed or refused): the screenshot is kept", () => {
    expect(shotsShownByOverview([overview({ view: null })], [shot()]).size).toBe(0);
  });

  test("only a page's screenshot with a picture: a refused one, an image, a file or a page-less one stay", () => {
    const keep = [
      shot({ id: "refused", view: null }),
      shot({ id: "img", kind: "image" }),
      shot({ id: "file", kind: "file" }),
      shot({ id: "nopage", page: undefined }),
    ];
    expect(shotsShownByOverview([overview()], keep).size).toBe(0);
  });

  test("no overview at all (a page with no notes): nothing is left off", () => {
    expect(shotsShownByOverview([], [shot()]).size).toBe(0);
    expect(shotsShownByOverview([{ ...overview(), kind: "crop" }], [shot()]).size).toBe(0);
  });
});
