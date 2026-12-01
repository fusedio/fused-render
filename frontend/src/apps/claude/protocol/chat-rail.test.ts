import { describe, expect, test } from "bun:test";

import type { Turn } from "./controller-api";
import { activeTick, plainSnippet, railTicks } from "./chat-rail";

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
  test("snippet is the first assistant text after that user turn only", () => {
    const t = railTicks([u("u1", "q1"), a("a1", "", [{ kind: "tool" }, { kind: "text", text: "## Hi\n**bold** reply" }]), u("u2", "q2")]);
    expect(t[0]!.snippet).toBe("Hi bold reply");
    expect(t[1]!.snippet).toBe("");
  });
  test("falls back to the turn text when there are no segments", () => {
    expect(railTicks([u("u1", "q"), a("a1", "plain answer")])[0]!.snippet).toBe("plain answer");
  });
});

describe("plainSnippet", () => {
  test("strips headings, emphasis, backticks and link syntax", () => {
    expect(plainSnippet("# Title\n*a* _b_ `c` [link](http://x.y) ![img](p.png)")).toBe("Title a b c link img");
  });
});

describe("activeTick", () => {
  // tops are offsets within the scroll content; viewport 900 -> upper third = scrollTop + 300
  const tops = [0, 1000, 2000];
  test("top", () => expect(activeTick(tops, 0, 900)).toBe(0));
  test("middle", () => expect(activeTick(tops, 1000, 900)).toBe(1));
  test("just before the next one crosses the third", () => expect(activeTick(tops, 600, 900)).toBe(0));
  test("bottom", () => expect(activeTick(tops, 5000, 900)).toBe(2));
  test("empty", () => expect(activeTick([], 0, 900)).toBe(-1));
  test("before the first user turn clamps to 0", () => expect(activeTick([500, 1500], 0, 900)).toBe(0));
});
