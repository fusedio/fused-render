import { describe, expect, test } from "bun:test";
import { quickActionsFor, WEB_QUICK_ACTIONS } from "./quick-actions";

describe("quick actions on a web tab (D1745)", () => {
  test("only on a web tab with a page, in a Claude chat", () => {
    expect(quickActionsFor("example.com", "claude")).toBe(WEB_QUICK_ACTIONS);
    expect(quickActionsFor(null, "claude")).toEqual([]);
    expect(quickActionsFor("example.com", "codex")).toEqual([]);
  });

  test("every action is one tap: a label and a ready prompt about the tab", () => {
    for (const a of WEB_QUICK_ACTIONS) {
      expect(a.label.length).toBeGreaterThan(0);
      expect(a.prompt).toContain("browser tab");
    }
  });
});
