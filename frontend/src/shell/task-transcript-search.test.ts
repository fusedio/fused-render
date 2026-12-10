import { describe, expect, it } from "bun:test";
import type { Task } from "@platform/lib/api";
import {
  leadTrim,
  matchRanges,
  parseSearch,
  queryKey,
  serverQuery,
  MAX_QUERY_CHARS,
} from "@platform/lib/search-query";
import { highlightRuns } from "./search-highlight";
import {
  matchChips,
  matchRank,
  messageCountLabel,
  roleWord,
  transcriptPending,
  TranscriptStore,
  type TranscriptHit,
} from "./task-transcript-search";

function row(over: Partial<Task>): Task {
  return {
    key: "k", task_id: "TASK-808", project: "/p", target: "/p", session_id: "s", title: "Untold",
    title_source: "ai", description: "", model: "", effort: "", status: "done",
    failed: false, live: false, unread: 0, last_active: 0, message_count: 0, messages: [],
    ...over,
  } as Task;
}

const hit = (snippet: string, tokens: string[], count = 1): TranscriptHit => ({
  snippet, count, tokens: new Set(tokens), role: "assistant", at: 1, anchor: "u1",
});

describe("the search's tokens", () => {
  it("splits words, keeps quoted phrases, folds, dedupes and caps", () => {
    expect(parseSearch('  Deploy   "the CAFÉ  menu" deploy ').tokens.map((t) => [t.text, t.phrase])).toEqual([
      ["deploy", false],
      ["the cafe menu", true],
    ]);
    expect(parseSearch('"half typed').tokens.map((t) => t.text)).toEqual(["half typed"]);
    expect(parseSearch('""').tokens).toEqual([]);
    expect(parseSearch("x".repeat(MAX_QUERY_CHARS + 50)).tokens[0]!.text.length).toBe(MAX_QUERY_CHARS);
    // The page memoises on the meaning: a trailing or doubled space spells the same.
    expect(queryKey(parseSearch("a  b "))).toBe(queryKey(parseSearch("a b")));
  });

  it("names ids by number", () => {
    const ids = (q: string) => parseSearch(q).tokens.map((t) => t.id ?? null);
    expect(ids("T001 t1 task-001 001 #123 msg-3 1")).toEqual([
      { kind: "task", n: 1 }, { kind: "task", n: 1 }, { kind: "task", n: 1 }, { kind: "task", n: 1 },
      { kind: "pr", n: 123 }, { kind: "message", n: 3 }, null,
    ]);
  });

  it("asks the server the long tokens as typed (ids too, never #PR), phrases quoted", () => {
    expect(serverQuery(parseSearch('ab deploy #123 T800 "two words" Café'))).toBe('deploy t800 "two words" café');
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
    expect(matchRanges("café ok", parseSearch("café"))).toEqual([[0, 5]]);
    expect(matchRanges("see #1234 and #123", parseSearch("#123"))).toEqual([[14, 18]]);
    expect(highlightRuns("nothing", parseSearch("zzz"))).toEqual([{ text: "nothing", hit: false }]);
  });

  it("marks a short token at word starts only, exactly as the filter matches", () => {
    expect(matchRanges("cleanup updated pop-up Up", parseSearch("up"))).toEqual([[8, 10], [20, 22], [23, 25]]);
    expect(matchRanges("fix the fig", parseSearch("fi"))).toEqual([[0, 2], [8, 10]]);
    expect(matchRanges("cleanup", parseSearch("lea"))).toEqual([[1, 4]]);
  });

  it("starts an excerpt near its first match, so the end's ellipsis never hides it", () => {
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

describe("what a result matched", () => {
  const labels = (task: Task, q: string, h: TranscriptHit | null = null) =>
    matchChips(task, parseSearch(q), h).map((c) => c.label);

  it("names every field a token was found in, the conversation first", () => {
    expect(labels(row({ title: "Fix the rail" }), "rail")).toEqual(["Title"]);
    expect(labels(row({ last_reply: "Deployed to staging" }), "staging")).toEqual(["Reply"]);
    expect(labels(row({ branches: ["fix/rail-2"] }), "rail-2")).toEqual(["Branch fix/rail-2"]);
    expect(labels(row({ prs: [{ repo: "o/r", number: 2797, url: "" }] }), "#2797")).toEqual(["PR #2797"]);
    expect(labels(row({ draft: { preview: "half a thought", updated_at: 1 } }), "thought")).toEqual(["Draft"]);
    expect(labels(row({ session_id: "3f2a9c1e-77aa" }), "3f2a9c1e")).toEqual(["Session"]);
    expect(labels(row({ title: "rail" }), "rail encryption", hit("…encryption…", ["encryption"], 3)))
      .toEqual(["3 messages", "Title"]);
    // The id and the folder are chips already: marked in place, no chip.
    expect(labels(row({}), "T808")).toEqual([]);
    expect(labels(row({ title: "x" }), "")).toEqual([]);
  });

  it("ranks id and title matches before other fields, before the conversation", () => {
    const q = parseSearch("rail");
    expect(matchRank(row({ title: "rail fix" }), q)).toBe(0);
    expect(matchRank(row({ last_reply: "the rail" }), q)).toBe(1);
    expect(matchRank(row({}), q)).toBe(2);
    expect(matchRank(row({}), parseSearch("T808"))).toBe(0);
  });

  it("speaks of messages and speakers plainly", () => {
    expect(messageCountLabel(1)).toBe("1 message");
    expect(messageCountLabel(4)).toBe("4 messages");
    expect(roleWord("assistant")).toBe("Claude");
    expect(roleWord("user")).toBe("You");
  });

  it("knows when the server's answer for these tokens is still to come", () => {
    const q = parseSearch("encryption off");
    expect(transcriptPending(q, { query: "", hits: null, building: false, inFlight: false })).toBe(true);
    expect(transcriptPending(q, { query: "encryption", hits: null, building: false, inFlight: true })).toBe(true);
    expect(transcriptPending(q, { query: serverQuery(q), hits: new Map(), building: false, inFlight: false })).toBe(false);
    // Nothing the server is asked (two short words): never pending.
    expect(transcriptPending(parseSearch("ab c"), { query: "", hits: null, building: false, inFlight: false })).toBe(false);
  });
});

describe("the answers store", () => {
  it("wakes only when an answer changed", () => {
    const store = new TranscriptStore();
    let woke = 0;
    store.subscribe(() => woke++);
    store.set(new Map([["a", hit("x abc", ["abc"], 2)]]));
    expect(JSON.parse(store.line("a"))).toEqual([2, "x abc", ["abc"], "assistant", 1, "u1"]);
    expect(store.line("b")).toBe("");
    store.set(new Map([["a", hit("x abc", ["abc"], 2)]]));
    expect(woke).toBe(1);
    store.set(new Map([["a", hit("x abc", ["abc"], 3)]]));
    expect(woke).toBe(2);
    store.set(null);
    store.set(new Map());
    expect(woke).toBe(3);
  });
});
