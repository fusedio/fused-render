import { describe, expect, it } from "bun:test";
import type { Task } from "@platform/lib/api";
import {
  leadTrim,
  matchRanges,
  parseSearch,
  serverQuery,
  MAX_QUERY_CHARS,
} from "@platform/lib/search-query";
import { highlightRuns } from "./search-highlight";
import { matchCountLabel, transcriptOnly, WhyStore, type TranscriptHit } from "./task-transcript-search";

function row(key: string, title: string): Task {
  return {
    key, task_id: "", project: "/p", target: "/p", session_id: key, title,
    title_source: "ai", description: "", model: "", effort: "", status: "done",
    failed: false, live: false, unread: 0, last_active: 0, message_count: 0, messages: [],
  } as Task;
}

const hit = (snippet: string, tokens: string[], count = 1): TranscriptHit => ({
  snippet, count, tokens: new Set(tokens),
});

describe("the search's tokens", () => {
  it("splits words, keeps quoted phrases, folds, dedupes and caps", () => {
    expect(parseSearch('  Deploy   "the CAFÉ  menu" deploy ').tokens.map((t) => [t.text, t.phrase])).toEqual([
      ["deploy", false],
      ["the cafe menu", true],
    ]);
    // An unclosed quote runs to the end, so typing reads sensibly.
    expect(parseSearch('"half typed').tokens.map((t) => t.text)).toEqual(["half typed"]);
    expect(parseSearch('""').tokens).toEqual([]);
    expect(parseSearch("x".repeat(MAX_QUERY_CHARS + 50)).tokens[0]!.text.length).toBe(MAX_QUERY_CHARS);
  });

  it("names ids by number", () => {
    const ids = (q: string) => parseSearch(q).tokens.map((t) => t.id ?? null);
    expect(ids("T001 t1 task-001 001 #123 msg-3 1")).toEqual([
      { kind: "task", n: 1 }, { kind: "task", n: 1 }, { kind: "task", n: 1 }, { kind: "task", n: 1 },
      { kind: "pr", n: 123 }, { kind: "message", n: 3 }, null,
    ]);
  });

  it("asks the server only the long, non-id tokens, phrases quoted", () => {
    expect(serverQuery(parseSearch('ab deploy #123 T001 "two words" xyz'))).toBe('deploy "two words" xyz');
    expect(serverQuery(parseSearch("ab #1234"))).toBe("");
  });
});

describe("the marks", () => {
  it("marks every token, merged, case- and accent-blind, in the original text", () => {
    const q = parseSearch("deploy café");
    expect(highlightRuns("Deploy the CAFE and the Café", q)).toEqual([
      { text: "Deploy", hit: true },
      { text: " the ", hit: false },
      { text: "CAFE", hit: true },
      { text: " and the ", hit: false },
      { text: "Café", hit: true },
    ]);
    // A decomposed accent (e + U+0301) is one folded letter: the range covers both.
    const decomposed = "café ok";
    expect(matchRanges(decomposed, parseSearch("café"))).toEqual([[0, 5]]);
    // `#123` never marks inside "#1234".
    expect(matchRanges("see #1234 and #123", parseSearch("#123"))).toEqual([[14, 18]]);
    expect(highlightRuns("nothing", parseSearch("zzz"))).toEqual([{ text: "nothing", hit: false }]);
  });

  it("starts the why line near the first match, so the end's ellipsis never hides it", () => {
    const text = "…the quick brown fox jumps over the lazy dog and then finally the worktree was removed";
    const out = leadTrim(text, parseSearch("worktree"));
    expect(out.startsWith("…")).toBe(true);
    const at = out.toLowerCase().indexOf("worktree");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThanOrEqual(25);
    expect(out[1]).not.toBe(" ");
    expect(leadTrim("a worktree here", parseSearch("worktree"))).toBe("a worktree here");
  });
});

describe("transcript search", () => {
  it("gives the why line only to rows some token found ONLY in their conversation", () => {
    const hits = new Map([
      ["a", hit("…said worktree here…", ["worktree"], 3)],
      ["b", hit("…worktree…", ["worktree"])],
      ["c", hit("…cleanup worktree…", ["cleanup"])],
    ]);
    const search = { query: "worktree cleanup", hits, building: false, busy: false };
    const why = transcriptOnly(
      [row("a", "Unrelated"), row("b", "Worktree cleanup"), row("c", "worktree")],
      search,
      parseSearch("worktree cleanup"),
    );
    // a: worktree only in the thread; b: both on the row; c: cleanup only in the thread.
    expect([...why.keys()]).toEqual(["a", "c"]);
    expect(why.get("a")).toEqual({ snippet: "…said worktree here…", count: 3 });
    expect(transcriptOnly([row("a", "x")], { query: "", hits: null, building: false, busy: false },
      parseSearch("")).size).toBe(0);
    expect(matchCountLabel(1)).toBe("1 match");
    expect(matchCountLabel(4)).toBe("4 matches");
  });

  it("wakes only when a line changed", () => {
    const store = new WhyStore();
    let woke = 0;
    store.subscribe(() => woke++);
    store.set(new Map([["a", { snippet: "x abc", count: 2 }]]));
    expect(store.line("a")).toBe("2\u0000x abc");
    expect(store.line("b")).toBe("");
    store.set(new Map([["a", { snippet: "x abc", count: 2 }]]));
    expect(woke).toBe(1); // identical answer: nobody notified
    store.set(new Map([["a", { snippet: "x abc", count: 3 }]]));
    expect(woke).toBe(2); // the count moved
    store.set(new Map());
    store.set(new Map());
    expect(woke).toBe(3); // empty stays empty
  });
});
