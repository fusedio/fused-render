import { describe, expect, test } from "bun:test";
import { moreListBox } from "./RailMoreList";

describe("moreListBox: where the count item's list stands", () => {
  const view = { width: 1400, height: 900 };
  test("left of the rail's column by 8, its first row level with the count item", () => {
    const box = moreListBox({ top: 148, height: 28 }, 1352, { height: 200 }, view);
    expect(box).toEqual({ top: 144, right: 56, maxWidth: 420, maxHeight: 420 });
  });
  test("pushed up by the window's bottom edge, never past its top", () => {
    expect(moreListBox({ top: 800, height: 28 }, 1352, { height: 300 }, view).top).toBe(900 - 8 - 300);
    // Taller than its cap: it stands at its cap and scrolls.
    expect(moreListBox({ top: 800, height: 28 }, 1352, { height: 7000 }, view).top).toBe(900 - 8 - 420);
    // A short window: as tall as the window allows, from its top edge.
    const short = moreListBox({ top: 200, height: 28 }, 1352, { height: 7000 }, { width: 1400, height: 300 });
    expect(short).toMatchObject({ top: 8, maxHeight: 284 });
  });
  test("as wide as the room left of the rail, up to its cap, never under 160", () => {
    expect(moreListBox({ top: 100, height: 28 }, 300, { height: 100 }, view).maxWidth).toBe(284);
    expect(moreListBox({ top: 100, height: 28 }, 100, { height: 100 }, view).maxWidth).toBe(160);
  });
});
