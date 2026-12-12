// The carry a hand-off starts (typing-carry.ts): what a field that stands
// while it runs is given, and what ends it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { applyCarriedKeys, carriedText, carryingTyping, carryTyping, resetTypingCarry } from "./typing-carry";

type Handler = (e: Record<string, unknown>) => void;
const handlers = new Map<string, Handler>();
const G = globalThis as Record<string, unknown>;
const had = { document: G.document, window: G.window };

beforeEach(() => {
  resetTypingCarry();
  handlers.clear();
  G.document = {
    addEventListener: (type: string, h: Handler) => handlers.set(type, h),
    removeEventListener: (type: string) => handlers.delete(type),
  };
  G.window = { setTimeout: () => 1, clearTimeout: () => {} };
});

afterEach(() => {
  resetTypingCarry();
  G.document = had.document;
  G.window = had.window;
});

const key = (k: string, target: unknown = { tagName: "INPUT" }) =>
  handlers.get("keydown")?.({ key: k, target, preventDefault: () => {}, stopPropagation: () => {} });

describe("typing carried across a hand-off", () => {
  test("keys apply in order, Backspace taking the last character", () => {
    expect(applyCarriedKeys("re", ["p", "o", "Backspace", "o"])).toBe("repo");
  });

  test("a field that did not start the hand-off holds the base and every key since", () => {
    const from = {};
    carryTyping(from, "re");
    key("p");
    key("o");
    expect(carriedText({})).toBe("repo");
    expect(carriedText(from)).toBeNull();
  });

  test("the carry outlives the first field: a second one is given the same text, with what was typed since", () => {
    carryTyping({}, "re");
    key("p");
    expect(carriedText({})).toBe("rep");
    key("o");
    key("r");
    expect(carriedText({})).toBe("repor");
  });

  test("a modifier alone ends nothing; any other editing key, a paste or a pointer press ends it", () => {
    for (const end of [() => key("ArrowLeft"), () => key("Escape"), () => handlers.get("paste")?.({}), () => handlers.get("pointerdown")?.({})]) {
      carryTyping({}, "re");
      key("Shift");
      expect(carryingTyping({})).toBe(true);
      end();
      expect(carryingTyping({})).toBe(false);
      expect(carriedText({})).toBeNull();
    }
  });
});
