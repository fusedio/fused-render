import { describe, expect, test } from "bun:test";

import { ago, historyToTurns, sessionTitle } from "./history";
import type { HistoryResponse } from "./types";
import { parseTerminalAsk } from "../../../platform/lib/terminalFocus";
import {
  composeOutgoing,
  formatAnnotations,
  MARKER_VIEW,
  markerWord,
  paneShotBlock,
} from "./wire";

const stat = { path: "/t.jsonl", mtime: 1, size: 2 };

describe("historyToTurns", () => {
  test("a user turn shows what was TYPED and keeps the raw wire", () => {
    const raw = composeOutgoing("fix it", [paneShotBlock([{ kind: "pane", view: "/p.png" }], "app")]);
    const turns = historyToTurns({ turns: [{ role: "user", text: raw, uuid: "u-1" }], transcript: stat });
    expect(turns[0]).toEqual({ role: "user", key: "u-1", text: "fix it", raw, uuid: "u-1" });
  });

  test("a terminal ask sent with a screenshot restores as words parseTerminalAsk reads", () => {
    // The server strips the hint from behind the pane-shot; the wire that
    // arrives here is pane-shot -> terminal-ask words.
    const raw = composeOutgoing("[terminal abc: zsh \u2014 /tmp]\nhi", [
      paneShotBlock([{ kind: "pane", view: "/p.png" }], "app"),
    ]);
    const turns = historyToTurns({ turns: [{ role: "user", text: raw, uuid: "u-2" }], transcript: stat });
    const text = (turns[0] as { text: string }).text;
    expect(text).toBe("[terminal abc: zsh \u2014 /tmp]\nhi");
    expect(parseTerminalAsk(text)).toMatchObject({ id: "abc", label: "zsh", cwd: "/tmp", body: "hi" });
  });

  test("a payload with no uuid still renders, it just cannot be anchored to", () => {
    const turns = historyToTurns({
      turns: [{ role: "user", text: "hi" } as HistoryResponse["turns"][number]],
      transcript: stat,
    });
    expect(turns[0].key).toBe("h:0");
    expect((turns[0] as { uuid?: string }).uuid).toBeUndefined();
  });

  test("an assistant turn is keyed by its own record id, not by its position", () => {
    // A positional key is not an identity: a re-read that gained or lost a row
    // moved every fold the reader had set one turn down the log (the fold map
    // in `ui/Transcript` is keyed by `foldKey`, which is this key).
    const turns = historyToTurns({
      turns: [
        { role: "assistant", text: "one", uuid: "r1" },
        { role: "assistant", text: "two" },
      ],
      transcript: stat,
    });
    expect(turns[0].key).toBe("r1");
    expect((turns[0] as { uuid?: string }).uuid).toBe("r1");
    // …and an older server that sends none falls back exactly as before.
    expect(turns[1].key).toBe("h:1");
    expect((turns[1] as { uuid?: string }).uuid).toBeUndefined();
  });

  test("a compact row becomes a compact turn, not a user or assistant one", () => {
    const turns = historyToTurns({
      turns: [
        { role: "compact", text: "sum", uuid: "c1", trigger: "auto", pre_tokens: 167165, post_tokens: 16130 },
        { role: "compact", text: "bare" },
      ],
      transcript: stat,
    });
    expect(turns[0]).toEqual({
      role: "compact",
      key: "c1",
      text: "sum",
      trigger: "auto",
      preTokens: 167165,
      postTokens: 16130,
    });
    expect(turns[1]).toEqual({ role: "compact", key: "h:1", text: "bare" });
  });

  test("a call row becomes a markdown ☎ note, never an assistant turn", () => {
    const line = "Call on meet.google.com · 12 min · [Transcript](/Users/a/call%201.md) · [Notes](/Users/a/call%201-notes.md)";
    const turns = historyToTurns({
      turns: [
        { role: "call", text: line, at: 1700000000, uuid: "call:abc" },
        { role: "call", text: "Call on zoom.us · 1 min" },
      ],
      transcript: stat,
    });
    expect(turns[0]).toEqual({ role: "note", key: "call:abc", text: line, glyph: "\u260e", md: true });
    expect(turns[1]).toEqual({ role: "note", key: "h:1", text: "Call on zoom.us · 1 min", glyph: "\u260e", md: true });
  });

  test("segments ride along only when the turn had any (agent.py:5041)", () => {
    const turns = historyToTurns({
      turns: [
        { role: "assistant", text: "plain" },
        { role: "assistant", text: "tail", segments: [{ kind: "text", text: "tail" }] },
      ],
      transcript: stat,
    });
    expect("segments" in turns[0]).toBe(false);
    expect((turns[1] as { segments?: unknown[] }).segments?.length).toBe(1);
  });

  // R2-3/R2-14: the assistant fallback is unconditional, so a role this mapper
  // did not know became an assistant turn — a failed turn rendered as the
  // model's own prose after a reload, in normal type, while the live run had
  // shown the same failure in red.
  test("a failed turn restores as a red error turn, not as prose", () => {
    const turns = historyToTurns({
      turns: [
        { role: "user", text: "go", uuid: "u1" },
        { role: "error", text: "API Error: Can't reach the API server (ENOTFOUND)" },
      ],
      transcript: stat,
    });
    expect(turns[1].role).toBe("error");
    expect((turns[1] as { text: string }).text).toContain("ENOTFOUND");
    // `kind` is required on an ErrorTurn and comes from the same classifier the
    // live path runs the poll's `error` through.
    expect(typeof (turns[1] as { kind: string }).kind).toBe("string");
  });

  test("an error turn does not swallow the reply before it", () => {
    const turns = historyToTurns({
      turns: [
        { role: "assistant", text: "here is half an answer" },
        { role: "error", text: "You've hit your session limit" },
      ],
      transcript: stat,
    });
    expect(turns.map((t) => t.role)).toEqual(["assistant", "error"]);
    expect((turns[0] as { text: string }).text).toBe("here is half an answer");
  });

  test("`stopped` lands on the LAST turn only (agent.py:5049)", () => {
    const turns = historyToTurns({
      turns: [
        { role: "user", text: "go", uuid: "u1" },
        { role: "assistant", text: "half a thought", stopped: true },
      ],
      transcript: stat,
    });
    expect((turns[1] as { stopped?: boolean }).stopped).toBe(true);
  });

  test("a call line after a stopped reply keeps the reply's stop note", () => {
    const turns = historyToTurns({
      turns: [
        { role: "user", text: "go", uuid: "u1" },
        { role: "assistant", text: "half a thought", stopped: true },
        { role: "call", text: "Call on meet.google.com · 2 min", uuid: "call:a" },
      ],
      transcript: stat,
    });
    expect((turns[1] as { stopped?: boolean }).stopped).toBe(true);
    expect(turns[2]?.role).toBe("note");
  });

  test("a `stopped` flag on a NON-last turn is ignored", () => {
    const turns = historyToTurns({
      turns: [
        { role: "assistant", text: "one", stopped: true },
        { role: "assistant", text: "two" },
      ],
      transcript: stat,
    });
    expect((turns[0] as { stopped?: boolean }).stopped).toBeUndefined();
    expect((turns[1] as { stopped?: boolean }).stopped).toBeUndefined();
  });

  test("a user turn carries `ts` through, untouched (agent.py `_row_ts`)", () => {
    const ts = 1789516743.5;
    const turns = historyToTurns({
      turns: [
        { role: "user", text: "fix the header", uuid: "u-1", ts },
        { role: "assistant", text: "done" },
      ],
      transcript: stat,
    });
    expect(turns[0]).toEqual({ role: "user", key: "u-1", text: "fix the header", raw: "fix the header", uuid: "u-1", ts });
    // The assistant side is dated by the message it answers; no second clock.
    expect("ts" in turns[1]).toBe(false);
  });

  test("no `ts` on the wire means no `ts` on the turn — never a zeroed 1970", () => {
    const turns = historyToTurns({
      turns: [{ role: "user", text: "hi", uuid: "u-1" }],
      transcript: stat,
    });
    expect("ts" in turns[0]).toBe(false);
  });

  test("a legitimate 0 survives the passthrough (the guard is not truthiness)", () => {
    const turns = historyToTurns({
      turns: [{ role: "user", text: "hi", uuid: "u-1", ts: 0 }],
      transcript: stat,
    });
    expect((turns[0] as { ts?: number }).ts).toBe(0);
  });

  test("an empty or malformed payload is an empty transcript, never a throw", () => {
    expect(historyToTurns({ turns: [], transcript: stat })).toEqual([]);
    expect(historyToTurns({} as HistoryResponse)).toEqual([]);
  });
});

describe("sessionTitle (T:18088)", () => {
  test("plain words are the title", () => {
    expect(sessionTitle({ id: "s1", preview: "make the header sticky" })).toBe("make the header sticky");
  });

  test("a TRUNCATED block opener is cut even with no closing tag", () => {
    // What the store actually holds: the head of the wire, 80 chars, so the
    // `</pane-shot>` the strip matches on is not in the string at all.
    const preview = "<pane-shot>\nThe user attached a pi";
    // A LABEL, so the marker arrives as its WORDS: the sigil that tells a
    // marker apart from a typed "pane screenshot" is the bubble's detector, and
    // a row title carrying an invisible format character is a title nothing
    // else can match (Bugbot, PR #1064).
    expect(sessionTitle({ id: "s1", preview })).toBe(markerWord(MARKER_VIEW));
    expect(sessionTitle({ id: "s1", preview })).toBe("pane screenshot");
  });

  test("the annotation preamble is tag-less by construction and still cut", () => {
    expect(sessionTitle({ id: "s1", preview: "The user annotated 1 element in the l" })).toBe(
      "annotations",
    );
  });

  test("words before a block win over the marker", () => {
    const preview = composeOutgoing("centre this", [
      formatAnnotations([{ label: "A", tag: "p", content: "x" }], "file"),
    ]);
    expect(sessionTitle({ id: "s1", preview })).toBe("centre this");
  });

  test("a TRUNCATED <annotations> tag is cut too, and never leaks as the title", () => {
    // The tagged shape is what the wire writes TODAY (`stripAnnBlock` keeps the
    // legacy preamble only for old transcripts), and the opener table had only
    // the preamble — so a preview truncated inside the tag showed the literal
    // `<annotations>` as the row's title, and named the snapshot run heading
    // with it. Exactly the regression T:18070 documents (P4-04).
    const preview = "<annotations>\nThe user annotated 2 el";
    expect(sessionTitle({ id: "s1", preview })).toBe("annotations");
    expect(sessionTitle({ id: "s1", preview })).not.toContain("<");
  });

  test("a truncated app-state block is machinery, so the id stands in", () => {
    // `<live-app-state>` carries no marker at all — it is not something the
    // user sent, it is what the page was doing — so there is nothing to name
    // the row with and the id is the honest answer.
    expect(sessionTitle({ id: "s7", preview: "<live-app-state>\n{\"route\"" })).toBe("s7");
  });

  test("ONE marker each, however many openers matched", () => {
    // The tagged block and its legacy preamble both carry `MARKER_ANN`, and a
    // title reading "annotations + annotations" is the wrong kind of wrong.
    const preview = "<annotations>\nThe user annotated 2 el";
    expect(sessionTitle({ id: "s1", preview })).toBe("annotations");
  });

  test("never blank: the id is the last resort", () => {
    expect(sessionTitle({ id: "sess-9", preview: "" })).toBe("sess-9");
    expect(sessionTitle(null)).toBe("");
  });
});

describe("ago (T:17945)", () => {
  const at = (secondsAgo: number) => ago(1_000_000 - secondsAgo, () => 1_000_000 * 1000);
  test("the five buckets", () => {
    expect(at(0)).toBe("now");
    expect(at(59)).toBe("now");
    expect(at(60)).toBe("1m ago");
    expect(at(3599)).toBe("59m ago");
    expect(at(3600)).toBe("1h ago");
    expect(at(86_400)).toBe("yesterday");
    expect(at(172_800)).toBe("2d ago");
  });
  test("a future timestamp clamps to \"now\" rather than going negative", () => {
    expect(ago(2_000_000, () => 1_000_000 * 1000)).toBe("now");
  });
});
