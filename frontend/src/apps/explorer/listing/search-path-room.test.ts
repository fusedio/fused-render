import { describe, expect, test } from "bun:test";
import { MODE_VIEW_HYSTERESIS_PX, pickModeView, rowFreeFromRects } from "./search-path-room";

const need = { roomy: 300, compact: 180 };
const H = MODE_VIEW_HYSTERESIS_PX;

describe("pickModeView", () => {
  test("the widest view that fits wins", () => {
    expect(pickModeView(need, 400, "roomy")).toBe("roomy");
    expect(pickModeView(need, 250, "roomy")).toBe("compact");
    expect(pickModeView(need, 100, "roomy")).toBe("menu");
  });

  test("staying, or stepping down, needs only a fit", () => {
    expect(pickModeView(need, 300, "roomy")).toBe("roomy");
    expect(pickModeView(need, 299, "roomy")).toBe("compact");
    expect(pickModeView(need, 180, "compact")).toBe("compact");
    expect(pickModeView(need, 179, "compact")).toBe("menu");
    // Sub-pixel rounding is not a reason to step down.
    expect(pickModeView(need, 299.6, "roomy")).toBe("roomy");
  });

  test("stepping up needs the hysteresis margin on top", () => {
    expect(pickModeView(need, 300 + H - 1, "compact")).toBe("compact");
    expect(pickModeView(need, 300 + H, "compact")).toBe("roomy");
    expect(pickModeView(need, 180 + H - 1, "menu")).toBe("menu");
    expect(pickModeView(need, 180 + H, "menu")).toBe("compact");
    expect(pickModeView(need, 300 + H, "menu")).toBe("roomy");
  });

  test("a resize back and forth across one threshold flips once each way", () => {
    let view = pickModeView(need, 320, "menu");
    const seen = [view];
    for (const w of [305, 299, 302, 306, 309, 300]) {
      view = pickModeView(need, w, view);
      seen.push(view);
    }
    expect(seen).toEqual(["roomy", "roomy", "compact", "compact", "compact", "roomy", "roomy"]);
  });

  test("an unmeasured view never fits", () => {
    expect(pickModeView({ roomy: 0, compact: 0 }, 1000, "menu")).toBe("menu");
    expect(pickModeView({ roomy: 0, compact: 180 }, 1000, "menu")).toBe("compact");
  });
});

describe("rowFreeFromRects", () => {
  test("a row whose growing item fills it has nothing free", () => {
    expect(rowFreeFromRects(0, 500, 10, [{ left: 0, right: 390 }, { left: 400, right: 500 }])).toBe(0);
  });

  test("leading, trailing and auto-margin space all count", () => {
    expect(rowFreeFromRects(0, 500, 10, [{ left: 20, right: 100 }, { left: 200, right: 480 }])).toBe(20 + 90 + 20);
  });

  test("a gap narrower than the row gap (a negative margin) is not negative room", () => {
    expect(rowFreeFromRects(0, 300, 10, [{ left: 0, right: 100 }, { left: 104, right: 300 }])).toBe(0);
  });

  test("an empty row is all free", () => {
    expect(rowFreeFromRects(10, 210, 10, [])).toBe(200);
  });

  // The tab-frame bar on every page: the growing box, then the actions slot
  // holding the mode control and the `⋮` (one flex item — the kebab's place
  // inside it, before or after the control, is not the row's business).
  test("box, then control and kebab in one slot: nothing free while the box grows", () => {
    expect(rowFreeFromRects(16, 984, 10, [{ left: 16, right: 700 }, { left: 710, right: 984 }])).toBe(0);
  });
});
