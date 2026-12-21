// A browser profile's history, its pure half (D1743, SPEC §58 BT-17).
import { describe, expect, test } from "bun:test";
import { browserPageUrl } from "./browser-lib";
import { BROWSER_URL, isBrowserUrl, samePath, tabKind, tabLabel } from "../workspace-lib";
import {
  appendPage,
  CLEAR_RANGES,
  dayLabel,
  groupByDay,
  HISTORY_PAGE,
  historyPageUrl,
  historyProfileOf,
  historyTitle,
  isHistoryKey,
  isSiteFileRow,
  shownAddress,
  sinceOf,
  tabsOfProfile,
} from "./history-lib";

const P1 = "bp_000000000001";
const P2 = "bp_000000000002";

describe("the History page's address", () => {
  test("is the app's own page, never a web tab", () => {
    const url = historyPageUrl(P2);
    expect(url).toBe("/browser-history?profile=" + P2);
    expect(HISTORY_PAGE).not.toBe(BROWSER_URL);
    expect(isBrowserUrl(url)).toBe(false);
    expect(tabKind(url)).toBe("page");
    expect(historyProfileOf(url)).toBe(P2);
    expect(historyProfileOf("http://127.0.0.1:1777" + url)).toBe(P2);
    expect(historyProfileOf("/browser-history?profile=../x")).toBeNull();
    expect(historyProfileOf(browserPageUrl("https://a.com/", { profile: P2 }))).toBeNull();
    expect(historyPageUrl("nope")).toBe(HISTORY_PAGE);
  });

  test("one tab per profile", () => {
    expect(samePath(historyPageUrl(P1), historyPageUrl(P1))).toBe(true);
    expect(samePath(historyPageUrl(P1), historyPageUrl(P2))).toBe(false);
  });

  test("its title names the profile", () => {
    expect(historyTitle("Work")).toBe("History · Work");
    expect(historyTitle(null)).toBe("History");
    expect(tabLabel(historyPageUrl(P1), "", "Fused")).toBe("History");
  });
});

describe("⌘Y", () => {
  const key = (o: Partial<{ key: string; code: string; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean }>) => ({
    key: "y",
    code: "KeyY",
    altKey: false,
    shiftKey: false,
    ...o,
  });
  test("by physical key, the platform's primary key held, nothing else", () => {
    expect(isHistoryKey(key({}), true)).toBe(true);
    expect(isHistoryKey(key({ key: "z" }), true)).toBe(true); // a layout whose Y types z
    expect(isHistoryKey(key({}), false)).toBe(false);
    expect(isHistoryKey(key({ shiftKey: true }), true)).toBe(false);
    expect(isHistoryKey(key({ altKey: true }), true)).toBe(false);
    expect(isHistoryKey(key({ repeat: true }), true)).toBe(false);
    expect(isHistoryKey(key({ code: "KeyU", key: "u" }), true)).toBe(false);
  });
});

describe("Switch to tab: only the tab's own profile", () => {
  const tabs = [
    { id: "a", url: browserPageUrl("https://a.com/", { profile: P1 }) },
    { id: "b", url: browserPageUrl("https://b.com/", { profile: P2 }) },
    { id: "c", url: browserPageUrl("https://c.com/") }, // names none: the default's
    { id: "d", url: "/apps/x" },
    { id: "e", url: historyPageUrl(P1) },
  ];
  test("web tabs of another profile are left out; app pages stay", () => {
    expect(tabsOfProfile(tabs, P2, P1).map((t) => t.id)).toEqual(["b", "d", "e"]);
    expect(tabsOfProfile(tabs, P1, P1).map((t) => t.id)).toEqual(["a", "c", "d", "e"]);
  });
  test("profiles off: every tab, as before", () => {
    expect(tabsOfProfile(tabs, null, null).map((t) => t.id)).toEqual(["a", "b", "c", "d", "e"]);
  });
});

describe("Clear browsing data's ranges", () => {
  test("five, Chrome's words, all time last", () => {
    expect(CLEAR_RANGES.map((r) => r.label)).toEqual(["Last hour", "Last 24 hours", "Last 7 days", "Last 4 weeks", "All time"]);
  });
  test("a range is a since; all time is none", () => {
    const now = 1_800_000_000;
    expect(sinceOf("hour", now)).toBe(now - 3600);
    expect(sinceOf("day", now)).toBe(now - 86400);
    expect(sinceOf("week", now)).toBe(now - 7 * 86400);
    expect(sinceOf("month", now)).toBe(now - 28 * 86400);
    expect(sinceOf("all", now)).toBeNull();
  });
});

describe("the list", () => {
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m, d, h).getTime();
  const now = at(2026, 11, 21, 15);

  test("rows group by local day, newest first, Today and Yesterday by name", () => {
    const rows = [
      { url: "a", last: at(2026, 11, 21, 14) / 1000 },
      { url: "b", last: at(2026, 11, 21, 9) / 1000 },
      { url: "c", last: at(2026, 11, 20, 23) / 1000 },
      { url: "d", last: at(2026, 11, 14, 10) / 1000 },
    ];
    const groups = groupByDay(rows, now, "en-GB");
    // The weekday's comma is the runtime's own (ICU versions differ on en-GB): not ours to pin.
    expect(groups.map((g) => g.label.replace(",", ""))).toEqual(["Today", "Yesterday", "Monday 14 December"]);
    expect(groups.map((g) => g.rows.map((r) => r.url))).toEqual([["a", "b"], ["c"], ["d"]]);
  });

  test("another year says its year", () => {
    expect(dayLabel(at(2025, 0, 2, 0), now, "en-GB")).toContain("2025");
  });

  test("a next page joins without repeating an address", () => {
    const have = [{ url: "a" }, { url: "b" }];
    expect(appendPage(have, [{ url: "b" }, { url: "c" }]).map((r) => r.url)).toEqual(["a", "b", "c"]);
  });

  test("an address shows without its scheme", () => {
    expect(shownAddress("https://github.com/")).toBe("github.com");
    expect(shownAddress("https://github.com/a/b?q=1")).toBe("github.com/a/b?q=1");
    expect(shownAddress("http://localhost:8080/")).toBe("localhost:8080");
  });
});

describe("the address field never lists a site file", () => {
  test("a .fusedsite file row is one; a folder of that name or another file is not", () => {
    expect(isSiteFileRow({ kind: "file", path: "/w/browser/Personal/github.com.fusedsite" })).toBe(true);
    expect(isSiteFileRow({ kind: "file", path: "/w/browser/Personal/GITHUB.COM.FUSEDSITE" })).toBe(true);
    expect(isSiteFileRow({ kind: "folder", path: "/w/x.fusedsite" })).toBe(false);
    expect(isSiteFileRow({ kind: "file", path: "/w/notes.md" })).toBe(false);
    expect(isSiteFileRow({ kind: "app", path: null })).toBe(false);
  });
});
