import { describe, expect, test } from "bun:test";
import { placeCopyRight, rightOfShownTab } from "./place-tab";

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

describe("the place chip's copy (D1656): a door only where its press lands on one", () => {
  test("a duplicate in Code mode, or of a sorted folder, is found by its own address", () => {
    const code = "/explorer/view/w/a.py?_mode=code";
    expect(placeCopyRight([{ url: code, active: true }, { url: B }, { url: code }], "/explorer/view/w/a.py")).toBe(code);
    expect(placeCopyRight([{ url: A + "?sort=name", active: true }, { url: A + "?sort=name" }], A)).toBe(A + "?sort=name");
  });
  test("another view of the page further right is not a copy: the chip reads here", () => {
    const app = "/explorer/view/w/app.html";
    expect(placeCopyRight([{ url: app + "?_mode=code", active: true }, { url: app + "?d=1" }], app)).toBeNull();
    expect(placeCopyRight([{ url: A, active: true }, { url: A + "?_mode=git" }], A)).toBeNull();
  });
  test("the shown tab is on another page: no copy, whatever stands right of it", () => {
    expect(placeCopyRight([{ url: B, active: true }, { url: B }, { url: A }], A)).toBeNull();
  });
  test("the right-most tab on the place's own address is the place's tab (D1657)", () => {
    expect(placeCopyRight([{ url: A + "?sort=name", active: true }, { url: A }], A)).toBe(A);
  });
});
