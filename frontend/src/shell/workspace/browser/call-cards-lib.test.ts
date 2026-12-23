import { describe, expect, test } from "bun:test";
import { cardsAnchor } from "./call-cards-lib";

describe("the question card over the page (D1793)", () => {
  test("sits at the slot's top-right corner, 320 px at most, 220 at least", () => {
    expect(cardsAnchor({ left: 100, top: 50, width: 900, height: 600 }, 1100)).toEqual({ top: 62, right: 112, width: 320 });
    expect(cardsAnchor({ left: 0, top: 0, width: 150, height: 600 }, 150).width).toBe(220);
  });
});
