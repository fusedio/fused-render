// Which view a picture is of (D1572): the signature read off a frame's
// document, and the one rule that leaves a page's camera screenshot off a send
// whose overview shows the same view.
import { describe, expect, test } from "bun:test";

import { ANN_BAR_PUSH } from "../ann/types";
import { readViewSig, sameView, shotsShownByOverview } from "./view-sig";
import type { Attachment } from "./types";

/** A frame over a readable document: scrolled to `sy`, the given viewport and
 *  document size, and (`pushed`) the mode bar's margin on its root, exactly
 *  as `createBarPush` writes it — which lengthens the document by its px. */
function frameOf(o: { sx?: number; sy?: number; w?: number; h?: number; sw?: number; sh?: number; pushed?: boolean } = {}) {
  const inset = o.pushed ? parseFloat(ANN_BAR_PUSH) : 0;
  const style = {
    getPropertyValue: (n: string) => (o.pushed && n === "margin-top" ? ANN_BAR_PUSH : ""),
    getPropertyPriority: (n: string) => (o.pushed && n === "margin-top" ? "important" : ""),
  };
  const root = { style, scrollLeft: 0, scrollTop: 0, scrollWidth: o.sw ?? 1200, scrollHeight: (o.sh ?? 3000) + inset };
  const doc = {
    defaultView: { scrollX: o.sx ?? 0, scrollY: o.sy ?? 0, innerWidth: o.w ?? 1200, innerHeight: o.h ?? 800 },
    documentElement: root,
    scrollingElement: root,
  };
  return { contentDocument: doc } as unknown as HTMLIFrameElement;
}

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
