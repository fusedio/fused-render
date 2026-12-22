import { describe, expect, test } from "bun:test";
import { hasBrowserTools, webActionsOf } from "./WebActions";

describe("web tab quick actions (D1748)", () => {
  test("keeps well-formed rows, at most four", () => {
    const row = (n: number) => ({ label: "A" + n, icon: "summary", prompt: "p" + n });
    expect(webActionsOf({ actions: [row(1), { label: 3 }, row(2), row(3), row(4), row(5)] }).map((a) => a.label)).toEqual(["A1", "A2", "A3", "A4"]);
    expect(webActionsOf(null)).toEqual([]);
    expect(webActionsOf({ actions: "x" })).toEqual([]);
  });

  test("only agents with the browser tools draw them (D1765)", () => {
    expect(["claude", "copilot", "cursor", "codex", "gemini", "opencode"].filter(hasBrowserTools)).toEqual(["claude", "copilot", "cursor"]);
  });
});
