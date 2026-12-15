// The strip keeping its shown tab in view when the tabs overflow (D1687):
// workspace-lib `revealDelta`.
import { describe, expect, test } from "bun:test";
import { revealDelta } from "./workspace-lib";

describe("revealDelta: how far the strip scrolls to show the shown tab", () => {
  const view = { left: 100, right: 500 };
  test("in view: no scroll", () => {
    expect(revealDelta(view, { left: 120, right: 200 })).toBe(0);
    expect(revealDelta(view, { left: 100, right: 500 })).toBe(0);
    expect(revealDelta(view, { left: 130, right: 470 }, 20)).toBe(0);
  });
  test("past the right edge: forward by the overhang, plus the margin", () => {
    expect(revealDelta(view, { left: 480, right: 540 })).toBe(40);
    expect(revealDelta(view, { left: 480, right: 540 }, 20)).toBe(60);
  });
  test("wholly past the right edge (off screen): forward until it is in", () => {
    expect(revealDelta(view, { left: 900, right: 956 }, 20)).toBe(476);
  });
  test("before the left edge: back by the overhang, plus the margin", () => {
    expect(revealDelta(view, { left: 60, right: 120 })).toBe(-40);
    expect(revealDelta(view, { left: 60, right: 120 }, 20)).toBe(-60);
  });
  test("wider than the run: its start lines up", () => {
    expect(revealDelta(view, { left: 300, right: 900 })).toBe(200);
  });
});
