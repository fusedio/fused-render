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
  BOARD_FIELDS,
  LIST_FIELDS,
  messageCountLabel,
  searchStatusWidth,
  transcriptPending,
  TranscriptStore,
  whyLine,
  withFields,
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
  snippet, count, tokens: new Set(tokens),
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

describe("why a row is here", () => {
  it("says nothing when the view marks every token", () => {
    expect(whyLine(row({ title: "Fix the rail" }), parseSearch("rail"), LIST_FIELDS, null)).toBeNull();
    expect(whyLine(row({}), parseSearch("T808"), LIST_FIELDS, null)).toBeNull();
  });

  it("names the printed field a view leaves out", () => {
    const task = row({ last_reply: "Deployed it to staging" });
    // The List prints the reply; the Board does not.
    expect(whyLine(task, parseSearch("staging"), LIST_FIELDS, null)).toBeNull();
    expect(whyLine(task, parseSearch("staging"), BOARD_FIELDS, null)).toEqual({
      label: "Reply", text: "Deployed it to staging",
    });
    // A reply match past its first 60 characters is off the List row's edge.
    const long = row({ last_reply: "x".repeat(70) + " staging" });
    expect(whyLine(long, parseSearch("staging"), LIST_FIELDS, null)?.label).toBe("Reply");
    // A PR chip the List does not draw (outside the PR view), and one it does.
    const pr = row({ prs: [{ repo: "o/r", number: 2797, url: "" }] });
    expect(whyLine(pr, parseSearch("#2797"), LIST_FIELDS, null)).toEqual({ label: "PR", text: "#2797" });
    expect(whyLine(pr, parseSearch("#2797"), withFields(LIST_FIELDS, { pr: true }), null)).toBeNull();
    // Branch, message and a pasted session id.
    expect(whyLine(row({ branches: ["fix/rail-2"] }), parseSearch("rail-2"), LIST_FIELDS, null))
      .toEqual({ label: "Branch", text: "fix/rail-2" });
    expect(whyLine(row({ session_id: "3f2a9c1e-77aa" }), parseSearch("3f2a9c1e"), LIST_FIELDS, null))
      .toEqual({ label: "Session", text: "3f2a9c1e-77aa" });
  });

  it("falls back to the conversation, with how many messages hold its tokens", () => {
    const task = row({ title: "Unrelated" });
    expect(whyLine(task, parseSearch("encryption off"), LIST_FIELDS, hit("…turn encryption off…", ["encryption"], 3)))
      .toEqual({ label: "In conversation", text: "…turn encryption off…", count: 3 });
    expect(messageCountLabel(1)).toBe("1 message");
    expect(messageCountLabel(4)).toBe("4 messages");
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
    expect(store.line("a")).toBe("2\u0000x abc\u0000abc");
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

describe("the field's status seat", () => {
  it("pads the input to exactly what the seat holds", () => {
    expect(searchStatusWidth(null, false, false)).toBe(8);
    expect(searchStatusWidth(12, false, true)).toBeGreaterThan(searchStatusWidth(12, false, false));
    expect(searchStatusWidth(1234, true, true)).toBeGreaterThan(searchStatusWidth(1, false, true));
  });
});
