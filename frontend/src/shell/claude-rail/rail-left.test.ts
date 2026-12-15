// THE RAIL ON THE LEFT ("Tasks on the left", platform/lib/rail-side): every
// rule that knows the rail's side gives, beside a rail on the left, the
// MIRROR of what it gives beside one on the right — the same gaps, clamps and
// magnets — and the concrete answers a left rail needs (a card to the rail's
// right, grips on the card's right, a drag to the right growing it).
//
// The right-hand answers themselves are proved in each lib's own tests; here
// the left is held to them.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LEFT_BAR_GAP, flipBox, setRailOnLeft } from "@platform/lib/rail-side";
import { POPOVER_GAP, popoverDrag, popoverPlacement } from "@platform/ui/modal/popover-place";
import { dockEdge, dockGrips, dockedBAxes, isDockEdge } from "./rail-move-lib";
import {
  PEEK_GAP,
  PEEK_INSET,
  PEEK_MAX_WIDTH,
  PEEK_WIDTH,
  bridgeBox,
  dragMaxWidth,
  dragResize,
  inSafeCone,
  peekPlacement,
  railNearEdge,
  snapWidth,
  type Box,
} from "./rail-peek-lib";
import { defaultPinBox, pushedPos } from "./rail-slots-lib";

/** The window the mirror turns about. */
const W = 1440;
const H = 900;
const flip = <T extends { left: number; width: number }>(b: T): T => flipBox(b, W);

// A right-hand layout: the left bar, the row, the rail on the window's right
// edge — and its mirror, which is the left-hand layout turned over.
const RAIL_R: Box = { left: 1392, top: 0, width: 48, height: H };
const ROW_R: Box = { left: 48, top: 0, width: 1344, height: 878 };
const ring = (top: number): Box => ({ left: 1402, top, width: 28, height: 28 });

// The left-hand layout as the app draws it: the rail in the left bar's
// column, the row beside it reaching the window's right edge.
const RAIL_L: Box = { left: 0, top: 192, width: 48, height: 662 };
const ROW_L: Box = { left: 48, top: 0, width: 1392, height: 878 };

const g = globalThis as { window?: unknown };
let hadWindow = false;
let oldWindow: unknown;
beforeEach(() => {
  // The mirror's axis is the viewport's width (rail-side `mirrorWidth`).
  hadWindow = "window" in g;
  oldWindow = g.window;
  g.window = { innerWidth: W, innerHeight: H };
});
afterEach(() => {
  setRailOnLeft(false);
  if (hadWindow) g.window = oldWindow;
  else delete g.window;
});

/** `fn` asked beside a rail on the left. */
function onLeft<T>(fn: () => T): T {
  setRailOnLeft(true);
  try {
    return fn();
  } finally {
    setRailOnLeft(false);
  }
}

describe("where a card stands (peekPlacement)", () => {
  test("beside a left rail: to its right, the left bar's 4px gap away (D1645), at its ring's height", () => {
    const box = onLeft(() => peekPlacement({ left: 10, top: 100, width: 28, height: 28 }, RAIL_L, ROW_L))!;
    expect(LEFT_BAR_GAP).toBe(4);
    expect(box.left).toBe(RAIL_L.left + RAIL_L.width + LEFT_BAR_GAP);
    expect(box.width).toBe(PEEK_WIDTH);
    expect(box.top).toBe(100);
  });

  test("the mirror of the right-hand answer, at the left bar's smaller gap, for every ring height", () => {
    for (const top of [42, 60, 300, 700, 860]) {
      const right = peekPlacement(ring(top), RAIL_R, ROW_R)!;
      const left = onLeft(() => peekPlacement(flip(ring(top)), flip(RAIL_R), flip(ROW_R)))!;
      const mirror = flip(right);
      expect(left).toEqual({ ...mirror, left: mirror.left - (PEEK_GAP - LEFT_BAR_GAP) });
    }
  });

  test("no room is no card on either side", () => {
    const narrowRow: Box = { left: 48, top: 0, width: 300, height: 878 };
    const rail: Box = { left: 348, top: 0, width: 48, height: H };
    expect(peekPlacement(ring(100), rail, narrowRow)).toBeNull();
    expect(onLeft(() => peekPlacement(flip(ring(100)), flip(rail), flip(narrowRow)))).toBeNull();
  });
});

describe("a docked card's grips", () => {
  test("the five away from the rail: left ones beside a right rail, right ones beside a left rail", () => {
    expect([...dockGrips()].sort()).toEqual(["b", "bl", "l", "t", "tl"]);
    expect(onLeft(() => [...dockGrips()].sort())).toEqual(["b", "br", "r", "t", "tr"]);
  });

  test("a held grip is named for the rule as on a right rail; top and bottom are themselves", () => {
    expect(dockEdge("l")).toBe("l");
    expect(onLeft(() => (["r", "tr", "br", "t", "b"] as const).map(dockEdge))).toEqual(["l", "tl", "bl", "t", "b"]);
  });

  test("the edge against the rail is no dock grip", () => {
    expect(isDockEdge("r")).toBe(false);
    expect(isDockEdge("l")).toBe(true);
    expect(onLeft(() => isDockEdge("l"))).toBe(false);
    expect(onLeft(() => isDockEdge("r"))).toBe(true);
  });
});

describe("a docked card's resize (dragResize)", () => {
  const start: Box = { left: 56, top: 100, width: 420, height: 500 };

  test("beside a left rail a drag to the RIGHT widens it; the edge against the rail stays put", () => {
    const box = onLeft(() => dragResize(dockEdge("r"), start, 100, 0, ROW_L));
    expect(box).toEqual({ left: 56, top: 100, width: 520, height: 500 });
  });

  test("its outer top corner: wider to the right, shorter from the top, the bottom held", () => {
    const box = onLeft(() => dragResize(dockEdge("tr"), start, 50, 30, ROW_L));
    expect(box).toEqual({ left: 56, top: 130, width: 470, height: 470 });
  });

  test("it never grows past the row's far edge or the card's widest", () => {
    const box = onLeft(() => dragResize(dockEdge("r"), start, 5000, 0, ROW_L));
    expect(box.left).toBe(56);
    expect(box.width).toBe(Math.min(PEEK_MAX_WIDTH, ROW_L.left + ROW_L.width - PEEK_INSET - 56));
  });

  test("the mirror of the right-hand drag, grip for grip", () => {
    const startR: Box = { left: 964, top: 100, width: 420, height: 500 };
    for (const [edge, dx, dy] of [
      ["l", -120, 0],
      ["l", 90, 0],
      ["tl", -60, 40],
      ["bl", -30, -80],
      ["t", 0, 55],
      ["b", 0, 200],
    ] as const) {
      const right = dragResize(edge, startR, dx, dy, ROW_R);
      const left = onLeft(() => dragResize(edge, flip(startR), -dx, dy, flip(ROW_R)));
      expect(left).toEqual(flip(right));
    }
  });

  test("the widest a drag may make it is the same on both sides", () => {
    const startR: Box = { left: 964, top: 100, width: 420, height: 500 };
    expect(onLeft(() => dragMaxWidth(flip(startR), flip(ROW_R)))).toBe(dragMaxWidth(startR, ROW_R));
  });
});

describe("the width magnet (snapWidth)", () => {
  test("two stacked cards snap level on their outer edge, and the guide runs along it", () => {
    const next: Box = { left: 961, top: 60, width: 423, height: 300 };
    const other: Box = { left: 964, top: 420, width: 420, height: 450 };
    const right = snapWidth(next, "l", other, 300, 900);
    expect(right.guide).not.toBeNull();
    const left = onLeft(() => snapWidth(flip(next), "l", flip(other), 300, 900));
    expect(left.box).toEqual(flip(right.box));
    expect(left.guide).toEqual({ ...right.guide!, x: W - right.guide!.x });
  });
});

describe("the gap between a card and the rail", () => {
  test("the rail's edge its cards stand beside", () => {
    expect(railNearEdge(RAIL_R)).toBe(1392);
    expect(onLeft(() => railNearEdge(RAIL_L))).toBe(48);
  });

  test("the bridge covers the gap, 3px short of the rail", () => {
    const cardR: Box = { left: 964, top: 60, width: 420, height: 300 };
    expect(bridgeBox(cardR, 1392)).toEqual({ left: 1384, top: 60, width: 5, height: 300 });
    const cardL: Box = { left: 56, top: 60, width: 420, height: 300 };
    expect(onLeft(() => bridgeBox(cardL, 48))).toEqual({ left: 51, top: 60, width: 5, height: 300 });
  });

  test("none when the card already touches the rail", () => {
    expect(onLeft(() => bridgeBox({ left: 48, top: 0, width: 100, height: 100 }, 48))).toBeNull();
  });

  test("none before the rail's edge is measured (0), on either side", () => {
    const card: Box = { left: 56, top: 60, width: 420, height: 300 };
    expect(bridgeBox(card, 0)).toBeNull();
    expect(onLeft(() => bridgeBox(card, 0))).toBeNull();
  });

  test("the safe cone widens from the ring toward the card, whichever side the card is on", () => {
    const cardR: Box = { left: 964, top: 200, width: 420, height: 400 };
    const apexR = { x: 1416, y: 300 };
    const insideR = { x: 1400, y: 310 };
    expect(inSafeCone(insideR, apexR, cardR)).toBe(true);
    const turn = (p: { x: number; y: number }) => ({ x: W - p.x, y: p.y });
    expect(onLeft(() => inSafeCone(turn(insideR), turn(apexR), flip(cardR)))).toBe(true);
    // The same point un-turned is on the rail's far side of the apex: out.
    expect(onLeft(() => inSafeCone(insideR, turn(apexR), flip(cardR)))).toBe(false);
  });
});

describe("pinned windows", () => {
  test("a first pin stands beside the left rail, the same gap away", () => {
    const box = onLeft(() => defaultPinBox("a", RAIL_L, { width: W, height: H }));
    expect(box.left).toBe(RAIL_L.left + RAIL_L.width + PEEK_GAP);
    const right = defaultPinBox("a", RAIL_R, { width: W, height: H });
    expect(onLeft(() => defaultPinBox("a", flip(RAIL_R), { width: W, height: H }))).toEqual(flip(right));
  });

  test("a non-pin pushes a pin AWAY from the rail: to the right beside a left rail", () => {
    const size = { width: 420, height: 400 };
    const homeR = { left: 900, top: 100 };
    const dockR: Box = { left: 964, top: 60, width: 420, height: 500 };
    const right = pushedPos(homeR, size, [dockR]);
    expect(right.left).toBeLessThan(homeR.left);
    const homeL = { left: W - homeR.left - size.width, top: homeR.top };
    const left = onLeft(() => pushedPos(homeL, size, [flip(dockR)]));
    expect(left.left).toBeGreaterThan(homeL.left);
    expect(left.left).toBe(W - right.left - size.width);
    expect(left.top).toBe(right.top);
  });

  test("a pin nothing stands in the way of comes back as itself", () => {
    const home = { left: 700, top: 100 };
    expect(onLeft(() => pushedPos(home, { width: 300, height: 200 }, []))).toBe(home);
  });

  test("window B beside window A: which of its axes a docked resize may move reads the rail's side", () => {
    const mineR: Box = { left: 1004, top: 420, width: 380, height: 450 };
    const otherR: Box = { left: 964, top: 60, width: 420, height: 340 };
    const right = dockedBAxes({ floating: false, mine: mineR, other: otherR });
    const left = onLeft(() => dockedBAxes({ floating: false, mine: flip(mineR), other: flip(otherR) }));
    expect(left).toEqual(right);
  });
});

describe("the New task card (Modal popover)", () => {
  const view = { width: W, height: H };

  test("beside a left rail: to the right of the rail's right edge, the gap away", () => {
    const box = onLeft(() => popoverPlacement({ left: 10, top: 192 }, { left: 0, top: 192, width: 48 }, { width: 420, height: 640 }, view, true));
    expect(box.left).toBe(48 + POPOVER_GAP);
    expect(box.width).toBe(420);
    expect(box.top).toBe(192);
  });

  test("the mirror of the right-hand placement", () => {
    const right = popoverPlacement({ left: 1402, top: 50 }, { left: 1392, top: 0 }, { width: 420, height: 640 }, view, true);
    const left = onLeft(() => popoverPlacement({ left: 10, top: 50 }, { left: 0, top: 0, width: 48 }, { width: 420, height: 640 }, view, true));
    expect(left).toEqual(flip(right as Box));
  });

  test("a drag to the right widens it and the edge against the rail stays; the mirror of the right-hand drag", () => {
    const limits = { minWidth: 320, minHeight: 240, maxWidth: 900 };
    const startL = { left: 56, top: 100, width: 420, height: 500 };
    const left = onLeft(() => popoverDrag("l", startL, 80, 0, view, limits, undefined, ROW_L));
    expect(left).toEqual({ left: 56, top: 100, width: 500, height: 500 });
    const startR = flip(startL);
    const right = popoverDrag("l", startR, -80, 0, view, limits, undefined, flip(ROW_L));
    expect(left).toEqual(flip(right));
  });
});
