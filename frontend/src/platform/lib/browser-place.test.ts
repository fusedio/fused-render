import { describe, expect, test } from "bun:test";
import { asPlaceRect, browserPlaceMessage, coversAny, placeRect, samePlace } from "./browser-place";

describe("placeRect", () => {
  const frame = { x: 220, y: 74, w: 900, h: 600 };
  test("moves the page's box by the frame's offset", () => {
    expect(placeRect({ x: 0, y: 40, w: 900, h: 560 }, frame)).toEqual({ x: 220, y: 114, w: 900, h: 560 });
  });
  test("clips to the frame: a box half scrolled out shows its visible half", () => {
    expect(placeRect({ x: 0, y: -100, w: 900, h: 300 }, frame)).toEqual({ x: 220, y: 74, w: 900, h: 200 });
    expect(placeRect({ x: 800, y: 0, w: 300, h: 100 }, frame)).toEqual({ x: 1020, y: 74, w: 100, h: 100 });
  });
  test("nothing visible is null", () => {
    expect(placeRect({ x: 0, y: 700, w: 900, h: 100 }, frame)).toBeNull();
    expect(placeRect({ x: -50, y: 0, w: 50, h: 100 }, frame)).toBeNull();
  });
  test("fractional edges round outward, CSS px, no devicePixelRatio", () => {
    expect(placeRect({ x: 0.5, y: 40.25, w: 899.5, h: 559.5 }, { x: 220.4, y: 74.6, w: 900, h: 600 })).toEqual({
      x: 220,
      y: 114,
      w: 901,
      h: 561,
    });
  });
});

describe("asPlaceRect", () => {
  test("only finite numbers and a positive size", () => {
    expect(asPlaceRect({ x: 1, y: 2, w: 3, h: 4 })).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    expect(asPlaceRect({ x: 1, y: 2, w: 0, h: 4 })).toBeNull();
    expect(asPlaceRect({ x: "1", y: 2, w: 3, h: 4 })).toBeNull();
    expect(asPlaceRect({ x: 1, y: 2, w: Infinity, h: 4 })).toBeNull();
    expect(asPlaceRect(null)).toBeNull();
    expect(asPlaceRect("x")).toBeNull();
  });
});

describe("coversAny", () => {
  const view = { x: 220, y: 114, w: 900, h: 560 };
  test("an overlay inside or overlapping the view is covered; one beside it is not", () => {
    expect(coversAny(view, [{ x: 300, y: 80, w: 200, h: 300 }])).toBe(true);
    expect(coversAny(view, [{ x: 0, y: 0, w: 220, h: 900 }])).toBe(false);
    expect(coversAny(view, [{ x: 1120, y: 114, w: 300, h: 300 }])).toBe(false);
    expect(coversAny(view, [{ x: 300, y: 300, w: 0, h: 0 }])).toBe(false);
    expect(coversAny(view, [])).toBe(false);
  });
});

describe("browserPlaceMessage", () => {
  test("the exact string the native side parses", () => {
    expect(browserPlaceMessage("bt_0123456789ab", { x: 1, y: 2, w: 3, h: 4 })).toBe(
      'browser:{"id":"bt_0123456789ab","rect":{"x":1,"y":2,"w":3,"h":4}}',
    );
    expect(browserPlaceMessage("bt_0123456789ab", null)).toBe('browser:{"id":"bt_0123456789ab","rect":null}');
  });
  test("samePlace", () => {
    expect(samePlace(null, null)).toBe(true);
    expect(samePlace({ x: 1, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 4 })).toBe(true);
    expect(samePlace({ x: 1, y: 2, w: 3, h: 4 }, null)).toBe(false);
  });
});
