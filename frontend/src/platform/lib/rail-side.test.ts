// Which side the task rail stands on, and the mirror its geometry is asked
// in (platform/lib/rail-side).
import { afterEach, describe, expect, test } from "bun:test";
import { flipBox, flipGrip, flipX, railBackKey, railIntoKey, railOnLeft, railOpensTo, setRailOnLeft } from "./rail-side";

afterEach(() => setRailOnLeft(false));

describe("the rail's side", () => {
  test("right until told otherwise: its windows open to the left, ArrowLeft steps in, ArrowRight back out", () => {
    expect(railOnLeft()).toBe(false);
    expect(railOpensTo()).toBe("left");
    expect(railIntoKey()).toBe("ArrowLeft");
    expect(railBackKey()).toBe("ArrowRight");
  });

  test("on the left everything that names a direction is the other one", () => {
    setRailOnLeft(true);
    expect(railOnLeft()).toBe(true);
    expect(railOpensTo()).toBe("right");
    expect(railIntoKey()).toBe("ArrowRight");
    expect(railBackKey()).toBe("ArrowLeft");
  });
});

describe("the mirror", () => {
  test("a box keeps its size and its height; its distance from one edge becomes its distance from the other", () => {
    const box = { left: 100, top: 40, width: 300, height: 200 };
    expect(flipBox(box, 1440)).toEqual({ left: 1040, top: 40, width: 300, height: 200 });
  });

  test("turning twice is no turn at all", () => {
    const box = { left: 56, top: 12, width: 420, height: 640 };
    expect(flipBox(flipBox(box, 1280), 1280)).toEqual(box);
    expect(flipX(flipX(333, 1280), 1280)).toBe(333);
  });

  test("a DOMRect-like box (its fields on the prototype) comes back as a plain box with all four", () => {
    class Rect {
      get left() {
        return 10;
      }
      get top() {
        return 20;
      }
      get width() {
        return 30;
      }
      get height() {
        return 40;
      }
    }
    expect(flipBox(new Rect(), 100)).toEqual({ left: 60, top: 20, width: 30, height: 40 });
  });

  test("extra fields ride along untouched", () => {
    expect(flipBox({ left: 0, width: 48, key: "a" }, 1000)).toEqual({ left: 952, width: 48, key: "a" });
  });

  test("a grip's name: left and right swap, top and bottom are themselves", () => {
    expect((["l", "r", "tl", "tr", "bl", "br", "t", "b"] as const).map(flipGrip)).toEqual(["r", "l", "tr", "tl", "br", "bl", "t", "b"]);
  });
});
