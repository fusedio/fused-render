import { describe, expect, test } from "bun:test";
import { MODE_VIEW_HYSTERESIS_PX, pickModeView, rowFreeFromRects, type ModeView as ModeViewName } from "./search-path-room";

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
});

// THE SEARCH BUTTON'S COLLAPSE (SearchField.tsx `boxWide`, 340px): under that
// box width the button drops its word for a glyph and the crumbs' reservation
// (`--pin-right-hint`) shrinks by ~30px. The switcher's own steps move the box
// across that line, so the room it reads changes with the view it picks. The
// sign is what keeps it still: a WIDER view narrows the box, which can only
// collapse the button and GIVE room back; a narrower view widens the box,
// which can only take room away. So a step is never undone by the collapse it
// causes. Modelled as the row is: the box takes what the switcher leaves.
describe("pickModeView across the Search button's 340px collapse", () => {
  const HINT_WIDE_PX = 340;
  const COLLAPSE_PX = 30;
  const views = { roomy: 300, compact: 180, menu: 110 };
  const needs = { roomy: views.roomy, compact: views.compact };
  // The row's width for box + switcher, and the resting crumbs' own width.
  const settle = (row: number, crumbs: number, start: ModeViewName): ModeViewName[] => {
    const seen: ModeViewName[] = [start];
    let view = start;
    for (let i = 0; i < 12; i += 1) {
      const box = row - views[view];
      const reservation = 40 + (box >= HINT_WIDE_PX ? COLLAPSE_PX : 0);
      // available = the switcher's width + the crumbs' spare in the box.
      const available = views[view] + (box - reservation - crumbs);
      view = pickModeView(needs, available, view);
      seen.push(view);
    }
    return seen;
  };
  test("no view is ever left and then taken again (no A→B→A)", () => {
    for (let row = 400; row <= 900; row += 1) {
      for (const crumbs of [0, 40, 120, 200]) {
        for (const start of ["roomy", "compact", "menu"] as const) {
          const seen = settle(row, crumbs, start);
          const changes = seen.filter((v, i) => i > 0 && v !== seen[i - 1]);
          // At most two steps (menu → compact → roomy, or down), and once
          // settled it stays: the last half of the run is one view.
          expect(changes.length).toBeLessThanOrEqual(2);
          const left = new Set<ModeViewName>();
          for (let i = 1; i < seen.length; i += 1) {
            if (seen[i] !== seen[i - 1]) {
              expect(left.has(seen[i])).toBe(false);
              left.add(seen[i - 1]);
            }
          }
        }
      }
    }
  });
});
