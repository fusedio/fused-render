import { describe, expect, test } from "bun:test";
import { rightOfShownTab } from "./place-tab";

const A = "/explorer/view/w/Fused";
const B = "/explorer/view/w/other";

describe("a place on screen in the left of two tabs (D1656): the right-most shows (D1657)", () => {
  test("a duplicate right of the shown tab is the place's tab", () => {
    const tabs = [{ url: "/home" }, { url: A, active: true }, { url: B }, { url: A + "?sort=name" }];
    expect(rightOfShownTab(tabs, A)).toBe(A + "?sort=name");
  });
  test("the shown tab is the right-most on the page: nothing to do", () => {
    expect(rightOfShownTab([{ url: "/home" }, { url: A }, { url: B }, { url: A, active: true }], A)).toBeNull();
    expect(rightOfShownTab([{ url: "/home" }, { url: A, active: true }, { url: B }], A)).toBeNull();
  });
  test("no tab marked on screen: nothing", () => {
    expect(rightOfShownTab([{ url: A }, { url: A }], A)).toBeNull();
  });
});
