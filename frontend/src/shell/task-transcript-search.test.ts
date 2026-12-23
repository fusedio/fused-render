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
import { joinAnchor, splitAnchor } from "@platform/lib/msg-anchor";
import {
  landingAnchor,
  matchRank,
  matchReason,
  previewRepeats,
  roleWord,
  transcriptPending,
  TranscriptStore,
  type TranscriptHit,
} from "./task-transcript-search";
import { filterTasks } from "./tasks-lib";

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
  const why = (task: Task, q: string, h: TranscriptHit | null = null, compact = false) =>
    matchReason(task, parseSearch(q), h, [task.title ?? "", task.last_reply ?? ""], { compact });

  it("quotes the conversation, and labels a field no row prints", () => {
    expect(why(row({ title: "Fix the rail" }), "rail")).toEqual({ hit: null, field: null });
    const h = hit("…the encryption is off…", ["encryption"], 3);
    expect(why(row({ title: "rail" }), "rail encryption", h).hit).toBe(h);
    expect(why(row({ branches: ["fix/rail-2"] }), "rail-2").field).toEqual({ label: "Branch", text: "fix/rail-2" });
    expect(why(row({ session_id: "3f2a9c1e-77aa" }), "3f2a9c1e").field?.label).toBe("Session");
    // A printed field is marked in place: no line.
    expect(why(row({ last_reply: "Deployed to staging" }), "staging")).toEqual({ hit: null, field: null });
    expect(why(row({}), "T808")).toEqual({ hit: null, field: null });
  });

  it("skips a preview that only repeats the title", () => {
    expect(previewRepeats("helo", "helo")).toBe(true);
    expect(previewRepeats("…of cartography in markdown.", "Write about cartography in markdown.")).toBe(true);
    expect(previewRepeats("helo there", "helo")).toBe(false);
    expect(why(row({ title: "helo" }), "helo", hit("helo", ["helo"], 2)).hit).toBeNull();
    // …or the printed reply, markdown and all.
    const reply = 'Message garbled ("helo wuankjsd") — I read it as hello.';
    expect(why(row({ title: "x", last_reply: reply }), "helo", hit('Message garbled ("helo wuankjsd")…', ["helo"])).hit)
      .toBeNull();
  });

  it("labels a PR the row does not print", () => {
    const pr = row({ prs: [{ repo: "o/r", number: 2797, url: "" }] });
    expect(why(pr, "#2797").field).toEqual({ label: "PR", text: "#2797" });
    expect(matchReason(pr, parseSearch("#2797"), null, ["Untold"], { also: ["pr"] }).field).toBeNull();
  });

  it("on a card, quotes the conversation only when the title says nothing", () => {
    const h = hit("…the rail fix…", ["rail"], 2);
    expect(why(row({ title: "rail" }), "rail", h, true).hit).toBeNull();
    expect(why(row({ title: "Untold" }), "rail", h, true).hit).toBe(h);
  });

  it("lands a chat on the matched words, with the tokens to mark", () => {
    const anchor = landingAnchor("u1", "…so the worktree was removed", parseSearch("worktree removed"));
    expect(splitAnchor(anchor)).toEqual({ uuid: "u1", words: "worktree was removed", marks: ["worktree", "removed"] });
    expect(splitAnchor("u1")).toEqual({ uuid: "u1", words: "", marks: [] });
    expect(splitAnchor(joinAnchor("u1", "a ~ b"))).toEqual({ uuid: "u1", words: "a ~ b", marks: [] });
  });

  it("ranks id and title matches before other fields, before the conversation", () => {
    const q = parseSearch("rail");
    expect(matchRank(row({ title: "rail fix" }), q)).toBe(0);
    expect(matchRank(row({ last_reply: "the rail" }), q)).toBe(1);
    expect(matchRank(row({}), q)).toBe(2);
    expect(matchRank(row({}), parseSearch("T808"))).toBe(0);
  });

  it("speaks of speakers plainly", () => {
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

describe("review round (PR #2797)", () => {
  const empty = { statuses: [], projects: [], draft: false };

  it("never satisfies a PR token from its quoted twin's transcript hit", () => {
    // `"#123"` is asked (and finds "#1234" by substring); `#123` is not.
    const t = row({ key: "a", title: "Unrelated" });
    const said = { get: (k: string) => (k === "a" ? new Set(["#123"]) : undefined) };
    expect(filterTasks([t], { ...empty, search: '"#123" #123' }, said)).toEqual([]);
    expect(filterTasks([t], { ...empty, search: '"#123"' }, said)).toEqual([t]);
  });

  it("matches a message id by number, never as a substring of another id", () => {
    const t = row({
      key: "a",
      messages: [{ message_id: "MSG-001", body: "hello there" } as unknown as NonNullable<Task["messages"]>[number]],
    });
    expect(filterTasks([t], { ...empty, search: "msg-0" })).toEqual([]);
    expect(filterTasks([t], { ...empty, search: "msg-1" })).toEqual([t]);
    // The message's own words still answer the token as text.
    const said = row({
      key: "b",
      messages: [{ message_id: "MSG-001", body: "see msg-0 notes" } as unknown as NonNullable<Task["messages"]>[number]],
    });
    expect(filterTasks([said], { ...empty, search: "msg-0" })).toEqual([said]);
  });

  it("names the Draft match when the peek has hidden the chip", () => {
    const t = row({ key: "a", title: "Plan", draft: { preview: "hello" } as Task["draft"] });
    const q = parseSearch("draft");
    expect(matchReason(t, q, null, ["Plan"]).field).toBeNull();
    expect(matchReason(t, q, null, ["Plan"], { hidden: ["draftchip"] }).field).toEqual({ label: "Draft", text: "hello" });
  });

  it("names a web chat's site only where its place pill is not drawn (D1816)", () => {
    const dir = "/ws/browser/Personal";
    const web = { profile: "bp_1", profile_name: "Personal", site: "reddit.com", sites: [] } as unknown as Task["web"];
    const t = row({ key: "a", title: "Plan", project: dir, target: `${dir}/reddit.com.fusedsite`, web });
    const q = parseSearch("reddit");
    for (const compact of [false, true]) {
      expect(matchReason(t, q, null, ["Plan"], { compact }).field).toBeNull();
      expect(matchReason(t, q, null, ["Plan"], { compact, hidden: ["site"] }).field).toEqual({ label: "Site", text: "reddit.com" });
    }
  });
});
