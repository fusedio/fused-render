import { describe, expect, it } from "bun:test";
import type { Task } from "@platform/lib/api";
import { leadTrim, markRuns, transcriptOnly, transcriptQuery, WhyStore, WHY_LEAD_CHARS } from "./task-transcript-search";

function row(key: string, title: string): Task {
  return {
    key, task_id: "", project: "/p", target: "/p", session_id: key, title,
    title_source: "ai", description: "", model: "", effort: "", status: "done",
    failed: false, live: false, unread: 0, last_active: 0, message_count: 0, messages: [],
  } as Task;
}

describe("transcript search", () => {
  it("asks the server only from three characters, and never for a bare PR number", () => {
    expect(transcriptQuery("  ab ")).toBe("");
    expect(transcriptQuery(" Worktree ")).toBe("worktree");
    expect(transcriptQuery("#1234")).toBe("");
    expect(transcriptQuery("fix #1234")).toBe("fix #1234");
  });

  it("gives the why line only to rows whose own fields do not hold the words", () => {
    const hits = new Map([["a", "…said worktree here…"], ["b", "…worktree…"]]);
    const why = transcriptOnly([row("a", "Unrelated"), row("b", "Worktree cleanup"), row("c", "x")], {
      query: "worktree", hits, building: false,
    });
    expect([...why.keys()]).toEqual(["a"]);
    expect(transcriptOnly([row("a", "x")], { query: "", hits: null, building: false }).size).toBe(0);
  });

  it("marks every case-folded match in the snippet", () => {
    expect(markRuns("A Worktree, a worktree", "worktree")).toEqual([
      { text: "A ", hit: false },
      { text: "Worktree", hit: true },
      { text: ", a ", hit: false },
      { text: "worktree", hit: true },
    ]);
    expect(markRuns("nothing", "zzz")).toEqual([{ text: "nothing", hit: false }]);
  });

  it("starts the line near the first match, so the end's ellipsis never hides it", () => {
    const text = "…the quick brown fox jumps over the lazy dog and then finally the worktree was removed";
    const out = leadTrim(text, "worktree");
    expect(out.startsWith("…")).toBe(true);
    const at = out.toLowerCase().indexOf("worktree");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThanOrEqual(WHY_LEAD_CHARS + 1);
    // From a word boundary, not mid-word.
    expect(out[1]).not.toBe(" ");
    expect(text.includes(out.slice(1))).toBe(true);
    expect(" " + text).toContain(" " + out.slice(1).split(" ")[0]);
    // A match already near the left is left alone.
    expect(leadTrim("a worktree here", "worktree")).toBe("a worktree here");
  });

  it("wakes only the rows whose line changed", () => {
    const store = new WhyStore();
    let woke = 0;
    store.subscribe(() => woke++);
    store.set("abc", new Map([["a", "x abc"]]));
    expect(store.line("a")).toBe("abc\u0000x abc");
    expect(store.line("b")).toBe("");
    store.set("abc", new Map([["a", "x abc"]]));
    expect(woke).toBe(1); // identical answer: nobody notified
    store.set("abcd", new Map());
    store.set("abcde", new Map());
    expect(woke).toBe(2); // empty stays empty across queries
  });
});
