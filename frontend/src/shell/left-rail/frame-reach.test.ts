// Reaching into a shielded preview's page, the parts that need no DOM
// (frame-reach).
import { describe, expect, it } from "bun:test";
import { canScroll, wheelPixels, type ScrollFacts } from "./frame-reach";

const box = (o: Partial<ScrollFacts> = {}): ScrollFacts => ({
  scrollTop: 0,
  scrollLeft: 0,
  scrollHeight: 1000,
  scrollWidth: 300,
  clientHeight: 400,
  clientWidth: 300,
  overflowX: "hidden",
  overflowY: "auto",
  root: false,
  ...o,
});

describe("canScroll", () => {
  it("a list with more below scrolls down, not up, at its top", () => {
    expect(canScroll(box(), 0, 40)).toBe(true);
    expect(canScroll(box(), 0, -40)).toBe(false);
  });
  it("at its end it scrolls up, not down", () => {
    const end = box({ scrollTop: 600 });
    expect(canScroll(end, 0, 40)).toBe(false);
    expect(canScroll(end, 0, -40)).toBe(true);
  });
  it("a box whose overflow does not scroll never takes the wheel", () => {
    expect(canScroll(box({ overflowY: "visible" }), 0, 40)).toBe(false);
    expect(canScroll(box({ overflowY: "hidden" }), 0, 40)).toBe(false);
    expect(canScroll(box({ overflowY: "scroll" }), 0, 40)).toBe(true);
  });
  it("a box with nothing past its edge never takes the wheel", () => {
    expect(canScroll(box({ scrollHeight: 400 }), 0, 40)).toBe(false);
  });
  it("the document's own scroller scrolls unless hidden", () => {
    expect(canScroll(box({ root: true, overflowY: "visible" }), 0, 40)).toBe(true);
    expect(canScroll(box({ root: true, overflowY: "hidden" }), 0, 40)).toBe(false);
  });
  it("sideways is its own axis", () => {
    const wide = box({ scrollWidth: 900, overflowX: "auto", scrollHeight: 400 });
    expect(canScroll(wide, 40, 0)).toBe(true);
    expect(canScroll(wide, -40, 0)).toBe(false);
    expect(canScroll(wide, 0, 40)).toBe(false);
  });
});

describe("wheelPixels", () => {
  it("pixels, lines and pages", () => {
    expect(wheelPixels(30, 0, 400)).toBe(30);
    expect(wheelPixels(3, 1, 400)).toBe(48);
    expect(wheelPixels(1, 2, 400)).toBe(400);
  });
});
