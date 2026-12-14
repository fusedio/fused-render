import { describe, expect, test } from "bun:test";
import { rightOfShownTab } from "./place-tab";

const A = "/explorer/view/w/Fused";
const B = "/explorer/view/w/other";

describe("a place on screen in the left of two tabs (D1656): the right-most shows (D1657)", () => {
  test("a duplicate right of the shown tab is the place's tab", () => {
    const tabs = [{ url: "/home" }, { url: A, active: true }, { url: B }, { url: A }];
    expect(rightOfShownTab(tabs, A)).toBe(A);
  });
  test("a copy of the shown tab's own address counts, whatever the place's bare address", () => {
    const tabs = [{ url: A + "?sort=name", active: true }, { url: A + "?sort=name" }];
    expect(rightOfShownTab(tabs, A)).toBe(A + "?sort=name");
  });
  test("of several copies, the right-most", () => {
    const tabs = [{ url: A, active: true }, { url: A + "?x=1" }, { url: A }, { url: B }, { url: A }];
    expect(rightOfShownTab(tabs, A)).toBe(A);
  });
  test("another view of the page further right is not a copy: nothing moves", () => {
    expect(rightOfShownTab([{ url: A, active: true }, { url: A + "?_mode=git" }], A)).toBeNull();
    expect(rightOfShownTab([{ url: A, active: true }, { url: A + "?_mode=code" }], A)).toBeNull();
    expect(rightOfShownTab([{ url: A, active: true }, { url: A + "?sort=name" }], A)).toBeNull();
  });
  test("the shown tab is the right-most on the page: nothing to do", () => {
    expect(rightOfShownTab([{ url: "/home" }, { url: A }, { url: B }, { url: A, active: true }], A)).toBeNull();
    expect(rightOfShownTab([{ url: "/home" }, { url: A, active: true }, { url: B }], A)).toBeNull();
  });
  test("no tab marked on screen: nothing", () => {
    expect(rightOfShownTab([{ url: A }, { url: A }], A)).toBeNull();
  });
});
