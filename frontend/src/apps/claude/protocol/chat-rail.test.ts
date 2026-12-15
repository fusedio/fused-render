import { describe, expect, test } from "bun:test";

import type { Turn } from "./controller-api";
import { currentIndex, indexFromPointer, landing, markCount, markIndex, navTargets, plainSnippet, railHeightPx, railShown, railTicks, topPercent, turnVisible } from "./chat-rail";

const u = (key: string, text: string): Turn => ({ role: "user", key, text }) as Turn;
const a = (key: string, text: string, segments?: unknown[]): Turn =>
  ({ role: "assistant", key, text, ...(segments ? { segments } : {}) }) as Turn;
const note = (key: string): Turn => ({ role: "note", key, text: "n" }) as unknown as Turn;

describe("railTicks", () => {
  test("one tick per user turn, in order; other roles skipped", () => {
    const t = railTicks([u("u1", "one"), a("a1", "r1"), note("n1"), u("u2", "two"), a("a2", "r2")]);
    expect(t.map((x) => x.key)).toEqual(["u1", "u2"]);
    expect(t.map((x) => x.userIndex)).toEqual([0, 1]);
    expect(t[0]!.title).toBe("one");
  });
  test("snippet is the LAST assistant reply text of that turn only", () => {
    const t = railTicks([
      u("u1", "q1"),
      a("a1", "", [{ kind: "tool" }, { kind: "text", text: "let me look" }, { kind: "text", text: "## Hi\n**bold** reply" }]),
      a("a2", "first"),
      a("a3", "final answer"),
      u("u2", "q2"),
    ]);
    expect(t[0]!.snippet).toBe("final answer");
    expect(t[1]!.snippet).toBe("");
    expect(railTicks([u("u", "q"), a("a", "", [{ kind: "text", text: "one" }, { kind: "text", text: "## Hi\n**bold** reply" }])])[0]!.snippet).toBe("Hi bold reply");
  });
  test("falls back to the turn text when there are no segments", () => {
    expect(railTicks([u("u1", "q"), a("a1", "plain answer")])[0]!.snippet).toBe("plain answer");
  });
});

describe("railTicks and interrupt markers", () => {
  test("an interrupt marker is not a tick and does not cut a reply short", () => {
    const t = railTicks([u("u1", "q1"), a("a1", "answer"), u("x", "[Request interrupted by user]"), u("u2", "q2")]);
    expect(t.map((x) => x.key)).toEqual(["u1", "u2"]);
    expect(t[0]!.snippet).toBe("answer");
    expect(railShown([u("u1", "q"), u("x", "[Request interrupted by user]")], false)).toBe(false);
    expect(railShown([u("u1", "q"), u("x", "[Request interrupted by user]"), u("u2", "q2")], false)).toBe(true);
  });
});

describe("plainSnippet", () => {
  test("strips headings, emphasis, backticks and link syntax", () => {
    expect(plainSnippet("# Title\n*a* _b_ `c` [link](http://x.y) ![img](p.png)")).toBe("Title a b c link img");
  });
});

describe("rail geometry", () => {
  test("railHeightPx", () => {
    expect(railHeightPx(1, 800)).toBe(1);
    expect(railHeightPx(5, 800)).toBe(32);
    expect(railHeightPx(500, 800)).toBe(564);
    expect(railHeightPx(500, 100)).toBe(64);
  });
  test("topPercent", () => {
    expect(topPercent(0, 1)).toBe(0);
    expect(topPercent(1, 5)).toBe(25);
    expect(topPercent(9, 5)).toBe(100);
    expect(topPercent(-2, 5)).toBe(0);
  });
  test("markCount / markIndex", () => {
    expect(markCount(10, 0)).toBe(10);
    expect(markCount(10, 20)).toBe(5);
    expect(markCount(100, 2)).toBe(2);
    expect(markCount(3, 500)).toBe(3);
    expect(markIndex(4, 10, 10)).toBe(4);
    expect(markIndex(0, 10, 4)).toBe(0);
    expect(markIndex(9, 10, 4)).toBe(3);
    expect(markIndex(5, 10, 4)).toBe(2);
  });
  test("indexFromPointer", () => {
    const b = { n: 5, railTop: 100, railH: 40 };
    expect(indexFromPointer({ ...b, y: 100 })).toBe(0);
    expect(indexFromPointer({ ...b, y: 120 })).toBe(2);
    expect(indexFromPointer({ ...b, y: 999 })).toBe(4);
    expect(indexFromPointer({ ...b, y: -5 })).toBe(0);
    expect(indexFromPointer({ ...b, railH: 0, y: 1 })).toBeNull();
    expect(indexFromPointer({ ...b, n: 1, y: 1 })).toBe(0);
  });
  test("turnVisible spans to the next turn", () => {
    expect(turnVisible(0, 1000, 500, 900)).toBe(true);
    expect(turnVisible(0, 400, 500, 900)).toBe(false);
    expect(turnVisible(1000, undefined, 500, 900)).toBe(false);
    expect(turnVisible(800, undefined, 500, 900)).toBe(true);
  });
  test("landing: the top 24px under the port's top, clamped to the scroll range", () => {
    expect(landing(1000, 5000)).toBe(976);
    expect(landing(10, 5000)).toBe(0);
    expect(landing(4900, 4000)).toBe(4000);
    expect(landing(100, -5)).toBe(0);
  });
  test("currentIndex: a turn just jumped to is current (the stuck Previous)", () => {
    const tops = [0, 1000, 1100, 2000];
    expect(currentIndex([], 0, 900)).toBeNull();
    expect(currentIndex(tops, 0, 5000)).toBe(0);
    // Landed on turn 1 (top 1000 → offset 976) with turn 2 also on screen:
    // the old rule reported turn 2, so "Previous" went back to turn 1 again.
    expect(currentIndex(tops, 976, 5000)).toBe(1);
    expect(currentIndex(tops, 1500, 5000)).toBe(2);
    expect(currentIndex(tops, 1700, 1700)).toBe(3);
  });
  test("navTargets: every press moves, from wherever the view is", () => {
    const tops = [0, 1000, 1100, 2000];
    const max = 5000;
    expect(navTargets(tops, 0, max)).toEqual({ prev: null, next: 1 });
    // Sitting on turn 1: previous is turn 0, next is turn 2 — not 1 again, not 3.
    expect(navTargets(tops, 976, max)).toEqual({ prev: 0, next: 2 });
    // Sub-pixel landing still counts as sitting on it.
    expect(navTargets(tops, 977.5, max)).toEqual({ prev: 0, next: 2 });
    // Mid-way through turn 2's long reply: previous is the start of turn 2.
    expect(navTargets(tops, 1500, max)).toEqual({ prev: 2, next: 3 });
    expect(navTargets([], 0, max)).toEqual({ prev: null, next: null });
  });
  test("navTargets at the end: no next; previous skips turns already on screen", () => {
    // max 1500: turns 2 and 3 cannot reach the top, both land on the end.
    const tops = [0, 1000, 1600, 2000];
    expect(navTargets(tops, 1500, 1500)).toEqual({ prev: 1, next: null });
    // From turn 1, next is the end (turn 2's clamped landing), then nothing.
    expect(navTargets(tops, 976, 1500)).toEqual({ prev: 0, next: 2 });
  });
});
