// The occlusion scan's pure half (SPEC §58): which computed styles paint a box,
// what a box over the slot is (a hole, a scrim, an opaque cover), its corner
// radius, and the safety net's points.
import { describe, expect, test } from "bun:test";
import {
  backgroundAlpha,
  boxRole,
  childClips,
  clipBox,
  clipsEmpty,
  NET_EDGE,
  NET_GRID,
  NET_MAX_POINTS,
  NO_CLIPS,
  ownClip,
  paintsBox,
  parseRgba,
  pointIn,
  radiusOf,
  samplePoints,
  scanOcclusion,
  ScanScheduler,
  SCAN_SETTLE_FRAMES,
  shouldScan,
  walksInto,
  type ClipStyle,
  type PaintStyle,
} from "./occluders";

const PLAIN: PaintStyle = {
  backgroundColor: "rgba(0, 0, 0, 0)",
  backgroundImage: "none",
  borderTopWidth: "0px",
  borderRightWidth: "0px",
  borderBottomWidth: "0px",
  borderLeftWidth: "0px",
  borderTopStyle: "none",
  borderRightStyle: "none",
  borderBottomStyle: "none",
  borderLeftStyle: "none",
  boxShadow: "none",
  backdropFilter: "none",
};

describe("parseRgba", () => {
  test("the spellings a computed colour comes in", () => {
    expect(parseRgba("rgb(10, 20, 30)")).toEqual([10, 20, 30, 1]);
    expect(parseRgba("rgba(0, 0, 0, 0.4)")).toEqual([0, 0, 0, 0.4]);
    expect(parseRgba("rgb(10 20 30 / 50%)")).toEqual([10, 20, 30, 0.5]);
    expect(parseRgba("color(srgb 1 0.5 0 / 0.25)")).toEqual([255, 128, 0, 0.25]);
    expect(parseRgba("transparent")).toEqual([0, 0, 0, 0]);
  });

  test("oklab / oklch: a shadcn scrim (`bg-black/10` computes to oklab) is a see-through black, not an opaque cover", () => {
    expect(parseRgba("oklab(0 0 0 / 0.1)")).toEqual([0, 0, 0, 0.1]);
    expect(parseRgba("oklab(1 0 0)")).toEqual([255, 255, 255, 1]);
    expect(parseRgba("oklch(1 0 0 / 0.1)")).toEqual([255, 255, 255, 0.1]);
    expect(parseRgba("oklch(0.205 0 0)")).toEqual([23, 23, 23, 1]);
    expect(parseRgba("oklab(50% none none / 40%)")?.[3]).toBe(0.4);
  });

  test("what it cannot read is null", () => {
    expect(parseRgba("")).toBeNull();
    expect(parseRgba("lab(50 10 10)")).toBeNull();
    expect(parseRgba("oklab(0 0)")).toBeNull();
  });
});

describe("paintsBox", () => {
  test("nothing painted: a wrapper, a portal root, a positioner", () => {
    expect(paintsBox(PLAIN, "DIV")).toBe(false);
  });

  test("a background, a border, a shadow, a blur", () => {
    expect(paintsBox({ ...PLAIN, backgroundColor: "rgb(255, 255, 255)" }, "DIV")).toBe(true);
    expect(paintsBox({ ...PLAIN, backgroundImage: "linear-gradient(red, blue)" }, "DIV")).toBe(true);
    expect(paintsBox({ ...PLAIN, borderLeftWidth: "1px", borderLeftStyle: "solid" }, "DIV")).toBe(true);
    expect(paintsBox({ ...PLAIN, boxShadow: "rgba(0, 0, 0, 0.2) 0px 4px 12px 0px" }, "DIV")).toBe(true);
    expect(paintsBox({ ...PLAIN, backdropFilter: "blur(20px)" }, "DIV")).toBe(true);
  });

  test("a border that draws nothing does not count", () => {
    expect(paintsBox({ ...PLAIN, borderTopWidth: "1px", borderTopStyle: "none" }, "DIV")).toBe(false);
    expect(paintsBox({ ...PLAIN, borderTopWidth: "1px", borderTopStyle: "hidden" }, "DIV")).toBe(false);
  });

  test("media paints whatever its style says", () => {
    expect(paintsBox(PLAIN, "IMG")).toBe(true);
    expect(paintsBox(PLAIN, "svg")).toBe(true);
    expect(paintsBox(PLAIN, "canvas")).toBe(true);
  });

  test("and is never walked into: what is inside it is no box of the app's", () => {
    expect(walksInto("svg")).toBe(false);
    expect(walksInto("VIDEO")).toBe(false);
    expect(walksInto("DIV")).toBe(true);
  });

  test("backgroundAlpha: a colour's alpha, an image opaque", () => {
    expect(backgroundAlpha({ ...PLAIN, backgroundColor: "rgba(0, 0, 0, 0.4)" })).toBe(0.4);
    expect(backgroundAlpha({ ...PLAIN, backgroundImage: "url(x.png)" })).toBe(1);
    expect(backgroundAlpha(PLAIN)).toBe(0);
  });
});

describe("boxRole", () => {
  const slot = { x: 0, y: 48, width: 800, height: 600 };
  const all = { x: 0, y: 0, width: 1200, height: 900 };

  test("over the whole slot: see-through is a scrim, opaque a cover", () => {
    expect(boxRole(all, slot, 0.4)).toBe("scrim");
    expect(boxRole(all, slot, 1)).toBe("cover");
  });

  test("anything smaller is a box (a hole)", () => {
    expect(boxRole({ x: 100, y: 100, width: 200, height: 100 }, slot, 0.4)).toBe("box");
    expect(boxRole({ x: 100, y: 100, width: 200, height: 100 }, slot, 1)).toBe("box");
  });

  test("a whole-slot box with no background (a border, a shadow) is no scrim", () => {
    expect(boxRole(all, slot, 0)).toBe("box");
  });
});

describe("radiusOf", () => {
  const box = { x: 0, y: 0, width: 40, height: 24 };
  test("px and %, capped at half the short side", () => {
    expect(radiusOf("8px", box)).toBe(8);
    expect(radiusOf("8px 4px", box)).toBe(8);
    expect(radiusOf("50%", box)).toBe(12);
    expect(radiusOf("999px", box)).toBe(12);
    expect(radiusOf("0px", box)).toBe(0);
    expect(radiusOf("", box)).toBe(0);
  });
});

describe("samplePoints", () => {
  test("edges every ~48px at 2px and 16px in, a ~96px grid inside, all inside the slot", () => {
    const slot = { x: 10, y: 48, width: 800, height: 600 };
    const pts = samplePoints(slot);
    expect(pts.length).toBeLessThanOrEqual(NET_MAX_POINTS);
    expect(pts.every((p) => pointIn(p, slot))).toBe(true);
    // The corners at both insets.
    expect(pts).toContainEqual({ x: 12, y: 50 });
    expect(pts).toContainEqual({ x: 26, y: 64 });
    expect(pts).toContainEqual({ x: 808, y: 646 });
    // Along the top edge, 2px in: end to end, no gap wider than the edge step.
    const top = pts
      .filter((p) => p.y === 50)
      .map((p) => p.x)
      .sort((a, b) => a - b);
    expect(top[0]).toBe(12);
    expect(top[top.length - 1]).toBe(808);
    for (let i = 1; i < top.length; i += 1) expect(top[i] - top[i - 1]).toBeLessThanOrEqual(NET_EDGE);
    // The interior grid (cells of about NET_GRID): one near the centre.
    expect(pts.some((p) => Math.abs(p.x - 410) <= NET_GRID * 0.6 && Math.abs(p.y - 348) <= NET_GRID * 0.6)).toBe(true);
    expect(new Set(pts.map((p) => p.x + "," + p.y)).size).toBe(pts.length);
  });

  test("a huge slot is thinned to the cap; a tiny one still sampled inside", () => {
    const huge = { x: 0, y: 0, width: 5000, height: 3000 };
    const many = samplePoints(huge);
    expect(many.length).toBeLessThanOrEqual(NET_MAX_POINTS);
    expect(many.length).toBeGreaterThan(100);
    expect(many.every((p) => pointIn(p, huge))).toBe(true);
    const tiny = { x: 5, y: 5, width: 2, height: 10 };
    const few = samplePoints(tiny);
    expect(few.length).toBeGreaterThan(0);
    expect(few.every((p) => pointIn(p, tiny))).toBe(true);
  });

  test("a slot too small to sample has none", () => {
    expect(samplePoints({ x: 0, y: 0, width: 1, height: 100 })).toEqual([]);
  });
});

describe("clipping ancestors", () => {
  const STATIC: ClipStyle = {
    position: "static",
    display: "block",
    overflowX: "visible",
    overflowY: "visible",
    transform: "none",
    filter: "none",
    perspective: "none",
    contain: "none",
    willChange: "auto",
  };
  const HIDDEN: ClipStyle = { ...STATIC, overflowX: "hidden", overflowY: "hidden" };
  // A collapsed panel, and its content that keeps its height.
  const panel = { x: 0, y: 100, width: 300, height: 0 };
  const card = { x: 0, y: 100, width: 300, height: 400 };

  test("content a collapsed panel clips away shows nothing: no hole, nothing below walked", () => {
    const below = childClips(NO_CLIPS, HIDDEN, panel);
    expect(clipBox(card, ownClip(below, "static"))).toBeNull();
    expect(clipsEmpty(below)).toBe(false); // a fixed box would still escape it
    const contained = childClips(NO_CLIPS, { ...HIDDEN, position: "relative", contain: "paint" }, panel);
    expect(clipsEmpty(contained)).toBe(true);
  });

  test("a hole is the box cut to the clip, on the clipping axis only", () => {
    const scroller = { x: 0, y: 100, width: 300, height: 200 };
    expect(clipBox(card, childClips(NO_CLIPS, { ...STATIC, overflowX: "auto", overflowY: "auto" }, scroller).flow)).toEqual(scroller);
    const wide = { x: -50, y: 50, width: 500, height: 500 };
    expect(clipBox(wide, childClips(NO_CLIPS, { ...STATIC, overflowX: "clip" }, scroller).flow)).toEqual({ x: 0, y: 50, width: 300, height: 500 });
    // `visible` clips nothing; nor does overflow on an inline box.
    expect(childClips(NO_CLIPS, STATIC, scroller)).toEqual(NO_CLIPS);
    expect(childClips(NO_CLIPS, { ...HIDDEN, display: "inline" }, scroller)).toEqual(NO_CLIPS);
  });

  test("clips narrow down the tree", () => {
    const a = childClips(NO_CLIPS, HIDDEN, { x: 0, y: 0, width: 100, height: 100 });
    const b = childClips(a, HIDDEN, { x: 50, y: 50, width: 100, height: 100 });
    expect(b.flow).toEqual({ x: 50, y: 50, width: 50, height: 50 });
  });

  test("a positioned box escapes the clippers below its containing block", () => {
    const below = childClips(NO_CLIPS, HIDDEN, panel);
    expect(ownClip(below, "fixed")).toBeNull();
    expect(ownClip(below, "absolute")).toBeNull();
    // A positioned clipper holds its absolute boxes; a transformed one its fixed ones too.
    const positioned = childClips(NO_CLIPS, { ...HIDDEN, position: "relative" }, panel);
    expect(clipBox(card, ownClip(positioned, "absolute"))).toBeNull();
    expect(ownClip(positioned, "fixed")).toBeNull();
    const transformed = childClips(NO_CLIPS, { ...HIDDEN, transform: "matrix(1, 0, 0, 1, 0, 0)" }, panel);
    expect(clipBox(card, ownClip(transformed, "fixed"))).toBeNull();
    expect(clipsEmpty(transformed)).toBe(true);
  });
});

describe("when to scan", () => {
  const SETTLED = { dirty: false, rectChanged: false, lastCovered: false, quietFrames: SCAN_SETTLE_FRAMES + 1 };

  test("settled, nothing over the page: the last result stands", () => {
    expect(shouldScan(SETTLED)).toBe(false);
  });

  test("a change, a moved slot, or anything over the page: scanned", () => {
    expect(shouldScan({ ...SETTLED, dirty: true })).toBe(true);
    expect(shouldScan({ ...SETTLED, rectChanged: true })).toBe(true);
    expect(shouldScan({ ...SETTLED, lastCovered: true })).toBe(true);
  });

  test("and every frame for SCAN_SETTLE_FRAMES after the last change (a transition)", () => {
    expect(shouldScan({ ...SETTLED, quietFrames: 1 })).toBe(true);
    expect(shouldScan({ ...SETTLED, quietFrames: SCAN_SETTLE_FRAMES })).toBe(true);
  });

  test("while an overlay animates: scanned even when settled and nothing covers yet", () => {
    // A tooltip fading in hasn't covered the view yet, but its hole must follow
    // it each frame, not be cut once and left stale.
    expect(shouldScan({ ...SETTLED, animating: true })).toBe(true);
  });
});

describe("ScanScheduler", () => {
  const EMPTY = { holes: [], block: false, dim: null };
  const fakeDoc = { defaultView: null, documentElement: null, addEventListener() {}, removeEventListener() {} } as unknown as Document;

  test("where it cannot observe the DOM, every frame scans", () => {
    const s = new ScanScheduler(fakeDoc);
    s.watch(null);
    let scans = 0;
    for (let i = 0; i < 5; i += 1)
      s.next("w1 0,0,10,10", () => {
        scans += 1;
        return EMPTY;
      });
    expect(scans).toBe(5);
    s.unwatch();
  });

  test("observing: scans on a change and while settling, then reuses; covered keeps it scanning", () => {
    const g = globalThis as { MutationObserver?: unknown };
    const had = g.MutationObserver;
    let fire: () => void = () => {};
    g.MutationObserver = class {
      constructor(cb: () => void) {
        fire = cb;
      }
      observe() {}
      disconnect() {}
    };
    try {
      const doc = { ...fakeDoc, documentElement: {} } as unknown as Document;
      const s = new ScanScheduler(doc);
      s.watch(null);
      let scans = 0;
      let result: { holes: { x: number; y: number; width: number; height: number; r: number }[]; block: boolean; dim: null } = EMPTY;
      const frame = (key = "w1 0,0,10,10") =>
        s.next(key, () => {
          scans += 1;
          return result;
        });
      for (let i = 0; i < SCAN_SETTLE_FRAMES + 1; i += 1) frame();
      expect(scans).toBe(SCAN_SETTLE_FRAMES + 1);
      for (let i = 0; i < 10; i += 1) frame();
      expect(scans).toBe(SCAN_SETTLE_FRAMES + 1);
      // A mutation: scanned again.
      fire();
      frame();
      expect(scans).toBe(SCAN_SETTLE_FRAMES + 2);
      // A moved slot: scanned.
      frame("w1 0,0,10,20");
      expect(scans).toBe(SCAN_SETTLE_FRAMES + 3);
      // Something over the page: every frame while it lasts.
      result = { holes: [{ x: 0, y: 0, width: 5, height: 5, r: 0 }], block: false, dim: null };
      fire();
      frame("w1 0,0,10,20");
      const before = scans;
      for (let i = 0; i < 50; i += 1) frame("w1 0,0,10,20");
      expect(scans).toBe(before + 50);
      s.unwatch();
    } finally {
      g.MutationObserver = had;
    }
  });
});

// The walk itself, on a stand-in DOM holding just what the scan reads.
describe("scanOcclusion: one big root never hides the roots after it", () => {
  const STYLE = {
    ...PLAIN,
    display: "block",
    visibility: "visible",
    opacity: "1",
    position: "static",
    pointerEvents: "auto",
    borderTopLeftRadius: "0px",
    overflowX: "visible",
    overflowY: "visible",
    transform: "none",
    filter: "none",
    perspective: "none",
    contain: "none",
    willChange: "auto",
  };
  type Fake = {
    tagName: string;
    style: typeof STYLE;
    children: Fake[];
    contains(other: unknown): boolean;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  };
  const el = (tagName: string, box: [number, number, number, number], style: Partial<typeof STYLE> = {}, children: Fake[] = []): Fake => {
    const self: Fake = {
      tagName,
      style: { ...STYLE, ...style },
      children,
      contains: (other) => other === self || children.some((c) => c.contains(other)),
      getBoundingClientRect: () => ({ left: box[0], top: box[1], width: box[2], height: box[3] }),
    };
    return self;
  };
  const SLOT = { x: 50, y: 90, width: 1000, height: 700 };
  const scan = (...roots: Fake[]) => {
    const iframe = el("IFRAME", [50, 40, 1000, 750]);
    const body = el("BODY", [0, 0, 1100, 800], {}, [el("DIV", [0, 0, 1100, 800], { display: "contents" }, [iframe]), ...roots]);
    const doc = {
      body,
      defaultView: { getComputedStyle: (e: Fake) => e.style },
      // Nothing takes the pointer over the slot but the frame: the net finds nothing.
      elementFromPoint: () => iframe,
      querySelectorAll: () => [],
    };
    return scanOcclusion({
      doc: doc as unknown as Document,
      iframe: iframe as unknown as HTMLIFrameElement,
      slot: SLOT,
      frameOrigin: { x: 50, y: 40 },
      slotEl: null,
    });
  };
  // The rail's hover row: fixed over the page, painted, passing the pointer through.
  const caption = () => el("DIV", [55, 118, 737, 56], { position: "fixed", pointerEvents: "none", backgroundColor: "rgb(38, 40, 44)", borderTopLeftRadius: "8px" });
  const shapes = (tag: string) => Array.from({ length: 1000 }, () => el(tag, [0, 0, 0, 0], { display: "inline" }));

  test("the inlined task sprite (a thousand shapes) ahead of a caption: the caption is still a hole", () => {
    const sprite = el("svg", [0, 800, 0, 0], { position: "absolute" }, shapes("path"));
    expect(scan(sprite, caption()).holes).toEqual([{ x: 55, y: 118, width: 737, height: 56, r: 8 }]);
  });

  test("a root past its node budget stops there, and the next root is walked afresh", () => {
    const big = el("DIV", [0, 0, 0, 0], {}, shapes("SPAN"));
    expect(scan(big, caption()).holes).toEqual([{ x: 55, y: 118, width: 737, height: 56, r: 8 }]);
  });

  // The address field's suggestions (BT-14, D1740): portaled to the frame
  // document's body, beside the root that holds the slot.
  test("a painted list that is a child of the frame's body, over the slot, is one hole", () => {
    const iframe = el("IFRAME", [50, 40, 1000, 750]);
    const hostBody = el("BODY", [0, 0, 1100, 800], {}, [el("DIV", [0, 0, 1100, 800], { display: "contents" }, [iframe])]);
    const slotEl: Fake & { ownerDocument?: unknown } = el("DIV", [0, 50, 1000, 700]);
    const root = el("DIV", [0, 0, 1000, 750], {}, [slotEl]);
    // The selected row paints too: inside the list, never a hole of its own.
    const row = el("DIV", [204, 50, 592, 32], { backgroundColor: "rgba(255, 255, 255, 0.08)" });
    const list = el("DIV", [200, 46, 600, 260], { position: "fixed", backgroundColor: "rgb(30, 31, 34)", borderTopLeftRadius: "8px" }, [row]);
    slotEl.ownerDocument = {
      body: el("BODY", [0, 0, 1000, 750], {}, [root, list]),
      defaultView: { getComputedStyle: (e: Fake) => e.style },
      elementFromPoint: () => slotEl,
    };
    const doc = { body: hostBody, defaultView: { getComputedStyle: (e: Fake) => e.style }, elementFromPoint: () => iframe, querySelectorAll: () => [] };
    const out = scanOcclusion({
      doc: doc as unknown as Document,
      iframe: iframe as unknown as HTMLIFrameElement,
      slot: SLOT,
      frameOrigin: { x: 50, y: 40 },
      slotEl: slotEl as unknown as Element,
    });
    // In host px: the frame's origin added; whole, its radius kept.
    expect(out.holes).toEqual([{ x: 250, y: 86, width: 600, height: 260, r: 8 }]);
    expect(out.block).toBe(false);
  });
});
