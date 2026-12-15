// The tab menu's Close other tabs / Close tabs to the right / Close all tabs
// (D1696): workspace-lib `bulkCloseTargets` and `shownAfterBulkClose`.
import { describe, expect, test } from "bun:test";
import { bulkCloseTargets, shownAfterBulkClose } from "./workspace-lib";

// Home, pin, pin, a, b, c, d — `kept` marks Home and the pins.
const STRIP = [true, true, true, false, false, false, false];

describe("bulkCloseTargets: what each row closes", () => {
  test("others: every unpinned tab but the menu's", () => {
    expect(bulkCloseTargets(STRIP, 4, "others")).toEqual([3, 5, 6]);
  });
  test("right: the unpinned tabs after the menu's", () => {
    expect(bulkCloseTargets(STRIP, 4, "right")).toEqual([5, 6]);
    expect(bulkCloseTargets(STRIP, 6, "right")).toEqual([]);
  });
  test("all: every unpinned tab, the menu's too", () => {
    expect(bulkCloseTargets(STRIP, 4, "all")).toEqual([3, 4, 5, 6]);
  });
  test("on a pinned tab every unpinned tab is to its right", () => {
    expect(bulkCloseTargets(STRIP, 1, "right")).toEqual([3, 4, 5, 6]);
    expect(bulkCloseTargets(STRIP, 1, "others")).toEqual([3, 4, 5, 6]);
  });
  test("Home is never closed, even unmarked", () => {
    expect(bulkCloseTargets([false, false, false], 1, "all")).toEqual([1, 2]);
  });
  test("nothing to close: empty (the row is greyed)", () => {
    expect(bulkCloseTargets([true, true], 1, "all")).toEqual([]);
    expect(bulkCloseTargets([true, false], 1, "others")).toEqual([]);
    expect(bulkCloseTargets([true], 0, "all")).toEqual([]);
  });
});

describe("shownAfterBulkClose: the tab shown afterwards", () => {
  test("the shown tab stays when it stays", () => {
    expect(shownAfterBulkClose(7, [5, 6], 2, 4)).toBe(2);
    expect(shownAfterBulkClose(7, [3, 5, 6], 4, 4)).toBe(4);
  });
  test("else the menu's tab, when it stays", () => {
    expect(shownAfterBulkClose(7, [5, 6], 6, 4)).toBe(4);
    expect(shownAfterBulkClose(7, [3, 4, 5, 6], 5, 1)).toBe(1);
  });
  test("else the nearest tab that stays, right then left: a pin, or Home", () => {
    expect(shownAfterBulkClose(7, [3, 4, 5, 6], 5, 4)).toBe(2);
    expect(shownAfterBulkClose(3, [1, 2], 2, 1)).toBe(0);
    expect(shownAfterBulkClose(5, [1, 2], 1, 2)).toBe(3);
  });
});
