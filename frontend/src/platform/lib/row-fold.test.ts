// The fold's pure half — the band arithmetic the Tasks List and the Claude
// home's Recent chats share (platform/lib/row-fold.ts). Executed, because each rule
// here was a Bugbot round on #1384 or a home-list regression waiting to happen:
// a first report that bails out, a seed that starts in the wrong place, a
// keyboard walk that skips a placeholder.
import { describe, expect, it } from "bun:test";

import {
  REVEAL_ROW_GUESS_PX,
  REVEAL_SEED,
  REVEAL_SEED_ABOVE,
  nextRevealed,
  nextStop,
  outOfBand,
  scrollerOf,
  seedStart,
} from "./row-fold";

describe("seedStart", () => {
  it("starts at the top for a list that opens at the top", () => {
    expect(seedStart(0)).toBe(0);
    // A few rows down is still inside the rows kept above the landing row.
    expect(seedStart(REVEAL_ROW_GUESS_PX * REVEAL_SEED_ABOVE)).toBe(0);
  });

  it("centres a little above the row a restored offset lands on", () => {
    expect(seedStart(REVEAL_ROW_GUESS_PX * 100)).toBe(100 - REVEAL_SEED_ABOVE);
    expect(seedStart(REVEAL_ROW_GUESS_PX * 100 + 37)).toBe(100 - REVEAL_SEED_ABOVE);
  });
});

describe("outOfBand", () => {
  const none = new Set<string>();

  it("before the first report, the seed's index range is the band", () => {
    expect(outOfBand(false, none, "a", 0, 0)).toBe(false);
    expect(outOfBand(false, none, "a", REVEAL_SEED - 1, 0)).toBe(false);
    expect(outOfBand(false, none, "a", REVEAL_SEED, 0)).toBe(true);
    // A seed centred further down folds the rows above it too.
    expect(outOfBand(false, none, "a", 9, 10)).toBe(true);
    expect(outOfBand(false, none, "a", 10, 10)).toBe(false);
  });

  it("after it, the observer's set is the band and the index is ignored", () => {
    const shown = new Set(["b"]);
    expect(outOfBand(true, shown, "b", 500, 0)).toBe(false);
    expect(outOfBand(true, shown, "a", 0, 0)).toBe(true);
  });
});

describe("nextRevealed", () => {
  it("returns the same set when nothing moved, so React bails out", () => {
    const cur = new Set(["a"]);
    expect(nextRevealed(cur, ["a"], ["z"], false)).toBe(cur);
  });

  it("ALWAYS a fresh set on the first report, even one that changes nothing", () => {
    // Bugbot, #1384: `observed` is a ref, so only a new Set re-renders the
    // rows out of the seed paint.
    const cur = new Set(["a"]);
    const next = nextRevealed(cur, ["a"], [], true);
    expect(next).not.toBe(cur);
    expect([...next]).toEqual(["a"]);
  });

  it("adds what came, drops what went, and never mutates the held set", () => {
    const cur = new Set(["a", "b"]);
    const next = nextRevealed(cur, ["c"], ["a"], false);
    expect([...next].sort()).toEqual(["b", "c"]);
    expect([...cur].sort()).toEqual(["a", "b"]);
  });
});

describe("nextStop — the keyboard walk over folded rows", () => {
  // Rows 0..5; row 2 is inert (no press, no link) and has no stop.
  const stops = [0, 1, 3, 4, 5];

  it("steps to the next row with a stop, passing the inert one", () => {
    expect(nextStop(stops, 1, true)).toBe(3);
    expect(nextStop(stops, 3, false)).toBe(1);
  });

  it("wraps at either end, as the drawn-stops walk did", () => {
    expect(nextStop(stops, 5, true)).toBe(0);
    expect(nextStop(stops, 0, false)).toBe(5);
  });

  it("leaves the key alone when the focus is not on a stop, or there is one", () => {
    expect(nextStop(stops, 2, true)).toBeNull();
    expect(nextStop(stops, -1, true)).toBeNull();
    expect(nextStop([4], 4, true)).toBeNull();
  });
});

describe("scrollerOf", () => {
  type Fake = { parentElement: Fake | null; y: string };
  const chain = (...ys: string[]): Fake => {
    let node: Fake | null = null;
    for (const y of ys.reverse()) node = { parentElement: node, y };
    return node as Fake;
  };
  const styleOf = (el: Element) => ({ overflowY: (el as unknown as Fake).y });
  const asEl = (f: Fake) => f as unknown as Element;

  it("finds the nearest ancestor whose vertical overflow scrolls", () => {
    // list → inner (visible) → c-home-scroll (auto) → pane (hidden)
    const list = chain("visible", "visible", "auto", "hidden");
    const found = scrollerOf(asEl(list), styleOf) as unknown as Fake;
    expect(found.y).toBe("auto");
    expect(found).toBe(list.parentElement?.parentElement as Fake);
  });

  it("never answers with the list itself", () => {
    const list = chain("auto", "visible", "scroll");
    expect((scrollerOf(asEl(list), styleOf) as unknown as Fake).y).toBe("scroll");
  });

  it("answers null — the viewport — when nothing above scrolls", () => {
    expect(scrollerOf(asEl(chain("visible", "hidden", "visible")), styleOf)).toBeNull();
  });
});
