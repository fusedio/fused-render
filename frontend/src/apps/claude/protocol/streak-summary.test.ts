import { describe, expect, test } from "bun:test";

import { mcpServerOf, streakParts, streakSummary } from "./streak-summary";
import type { Segment } from "./types";

const tool = (name: string, status = "ok") => ({ kind: "tool", id: name, name, input: {}, status, output: "" }) as unknown as Segment;
const think = () => ({ kind: "thinking", text: "hm" }) as Segment;

describe("streakSummary", () => {
  test("buckets, singular and plural", () => {
    expect(streakSummary([tool("Read"), tool("Read"), tool("Read"), tool("Edit"), tool("Bash"), tool("Bash")])).toBe(
      "Read 3 files, edited 1 file and ran 2 commands",
    );
    expect(streakSummary([tool("Grep"), tool("Glob")])).toBe("Searched 2 times");
    expect(streakSummary([tool("Grep"), tool("Bash")])).toBe("Searched 1 time and ran 1 command");
    expect(streakSummary([tool("WebFetch"), tool("WebSearch")])).toBe("Fetched 2 pages");
    expect(streakSummary([tool("Write"), tool("MultiEdit"), tool("NotebookEdit")])).toBe("Edited 3 files");
    expect(streakSummary([tool("TodoWrite"), tool("Skill")])).toBe("Used 2 tools");
    expect(streakSummary([tool("BashOutput"), tool("Bash")])).toBe("Ran 2 commands");
  });
  test("buckets keep their first-appearance order", () => {
    expect(streakSummary([tool("Bash"), tool("Read")])).toBe("Ran 1 command and read 1 file");
  });
  test("mcp: one bucket per server, no count", () => {
    expect(
      streakSummary([
        tool("mcp__plugin_context-mode_context-mode__ctx_execute"),
        tool("mcp__plugin_context-mode_context-mode__ctx_search"),
        tool("Bash"),
      ]),
    ).toBe("Used context-mode and ran 1 command");
    expect(streakSummary([tool("mcp__fused_render__s3_read")])).toBe("Used fused render");
    expect(mcpServerOf("mcp__github__list_prs")).toBe("github");
    expect(mcpServerOf("mcp__plugin_context-mode_context-mode__ctx_execute")).toBe("context-mode");
  });
  test("thinking is a member but never counted", () => {
    expect(streakSummary([think(), tool("Read"), think(), tool("Read")])).toBe("Read 2 files");
    expect(streakParts([think(), tool("Read")]).tools).toBe(1);
  });
  test("a failed call appends the suffix and is exposed separately", () => {
    expect(streakSummary([tool("Read"), tool("Bash", "error")])).toBe("Read 1 file and ran 1 command · 1 failed");
    expect(streakParts([tool("Read"), tool("Bash", "error")])).toMatchObject({ label: "Read 1 file and ran 1 command", failed: 1 });
  });
  test("the icon is the most frequent bucket's (first on a tie)", () => {
    expect(streakParts([tool("Read"), tool("Bash"), tool("Bash")]).icon).toBe("terminal");
    expect(streakParts([tool("Read"), tool("Bash")]).icon).toBe("read");
    expect(streakParts([tool("mcp__a__b"), tool("mcp__a__c")]).icon).toBe("tool");
  });
});
