import { describe, expect, test } from "bun:test";
import { addDismissed, dismissKey, pagePillsAsk, pagePillsShown, readDismissed, stackAnchor, unfoldsFor, DISMISS_STORAGE_KEY } from "./page-pills-lib";

function store(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}

describe("page pills (D1784)", () => {
  const base = { on: true, panelOpen: false, fullscreen: false, dismissed: false, count: 2 };
  test("shown only with the panel closed, no full screen, not dismissed, pills there", () => {
    expect(pagePillsShown(base)).toBe(true);
    expect(pagePillsShown({ ...base, panelOpen: true })).toBe(false);
    expect(pagePillsShown({ ...base, fullscreen: true })).toBe(false);
    expect(pagePillsShown({ ...base, dismissed: true })).toBe(false);
    expect(pagePillsShown({ ...base, on: false })).toBe(false);
    expect(pagePillsShown({ ...base, count: 0 })).toBe(false);
  });
  test("asks for nothing while hidden by the panel, full screen or a dismissal", () => {
    expect(pagePillsAsk(base)).toBe(true);
    expect(pagePillsAsk({ ...base, panelOpen: true })).toBe(false);
    expect(pagePillsAsk({ ...base, fullscreen: true })).toBe(false);
  });
  test("a dismissal is kept per site, the start page apart", () => {
    expect(dismissKey("https://www.example.com/a?b=1", false)).toBe("example.com");
    expect(dismissKey("https://www.google.com/", true)).toBe("start");
    expect(dismissKey("about:blank", false)).toBe("");
    expect(dismissKey(null, false)).toBe("");
    const s = store();
    expect(readDismissed(s).size).toBe(0);
    addDismissed(s, "example.com");
    addDismissed(s, "example.com");
    expect(Array.from(readDismissed(s))).toEqual(["example.com"]);
    expect(readDismissed(store({ [DISMISS_STORAGE_KEY]: "not json" })).size).toBe(0);
    expect(readDismissed(null).size).toBe(0);
  });
  test("anchored at the slot's right edge, vertically centred", () => {
    expect(stackAnchor({ left: 0, top: 40, width: 1000, height: 600 }, 1000)).toEqual({ top: 340, right: 12 });
    expect(stackAnchor({ left: 0, top: 40, width: 700, height: 600 }, 1000)).toEqual({ top: 340, right: 312 });
  });
  test("a new call pill leading unfolds once; other sources never", () => {
    expect(unfoldsFor({ label: "Find the Q3 numbers", source: "call" }, "")).toBe(true);
    expect(unfoldsFor({ label: "Find the Q3 numbers", source: "call" }, "Find the Q3 numbers")).toBe(false);
    expect(unfoldsFor({ label: "Summarise", source: "kind" }, "")).toBe(false);
    expect(unfoldsFor(undefined, "")).toBe(false);
  });
});
