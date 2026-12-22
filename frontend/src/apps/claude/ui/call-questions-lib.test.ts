import { describe, expect, test } from "bun:test";
import {
  anyUnseen,
  answerLines,
  askedLine,
  blockView,
  chipMark,
  dismissKey,
  earlierLabel,
  flashKey,
  freshKeys,
  handoffPrompt,
  listeningOf,
  questionsOf,
  sayMorePrompt,
  stateLine,
  type CallQuestion,
  type CallQState,
} from "./call-questions-lib";

const q = (id: string, state: CallQState, over: Partial<CallQuestion> = {}): CallQuestion => ({
  id,
  who: "Sina",
  question: "What's our Q3 number?",
  t: 1,
  state,
  chips:
    state === "pending"
      ? []
      : [
          { kind: "answer", label: "Up 12 percent", text: "Up 12 percent, as Sam said." },
          { kind: "prompt", label: "Look up Q3 revenue", prompt: "Look up Q3 revenue" },
        ],
  chip: -1,
  answer: "",
  note: "",
  ...over,
});

describe("call questions from the pills answer (D1793)", () => {
  test("checked: bad rows and chips dropped, the last four kept, who defaults", () => {
    const rows = [
      { id: "a", question: "One?", state: "ready", chips: [{ kind: "answer", label: "Yes", text: "Yes." }, { kind: "evil", label: "x" }] },
      { id: "b", question: "", state: "ready" },
      { id: "c", question: "Two?", state: "odd" },
      { id: "d", question: "Three?", state: "pending", who: "" },
      { id: "e", question: "Four?", state: "looking", chip: 1, answer: "so far" },
      { id: "f", question: "Five?", state: "answered", answer: "done" },
    ];
    const got = questionsOf({ questions: rows });
    expect(got.map((r) => r.id)).toEqual(["d", "e", "f"]);
    expect(got[0].who).toBe("Someone");
    expect(questionsOf({ questions: rows.slice(0, 1) })[0].chips).toEqual([{ kind: "answer", label: "Yes", text: "Yes." }]);
    expect(questionsOf({ questions: "no" })).toEqual([]);
    expect(questionsOf(null)).toEqual([]);
    expect(listeningOf({ listening: true })).toBe(true);
    expect(listeningOf({ listening: "yes" })).toBe(false);
  });
});

describe("the block's states (D1793)", () => {
  test("each state's line under the chips", () => {
    expect(stateLine(q("pending", "pending"))).toBe("");
    expect(stateLine(q("r", "ready"))).toBe("");
    expect(stateLine(q("f", "failed"))).toBe("");
    expect(stateLine(q("l", "queued"))).toBe("Looking in your files…");
    expect(stateLine(q("l", "looking"))).toBe("Looking in your files…");
    expect(stateLine(q("s", "slow"))).toBe("Still looking…");
    expect(stateLine(q("n", "none"))).toBe("Nothing in your files on this");
    expect(stateLine(q("g", "gaveup", { note: "No answer in time" }))).toBe("No answer in time");
    expect(stateLine(q("g", "gaveup"))).toBe("No answer found");
    expect(askedLine({ who: "" })).toBe("Someone asked");
  });

  test("the looked-up chip spins, then shows a check; the others stay plain", () => {
    expect(chipMark(q("a", "looking", { chip: 1 }), 1)).toBe("running");
    expect(chipMark(q("a", "slow", { chip: 1 }), 1)).toBe("running");
    expect(chipMark(q("a", "answered", { chip: 1, answer: "x" }), 1)).toBe("done");
    expect(chipMark(q("a", "answered", { chip: 1, answer: "x" }), 0)).toBe("");
    expect(chipMark(q("a", "none", { chip: 1 }), 1)).toBe("");
  });
});

describe("new to the eye: the highlight, the handle's dot, the tab's mark (D1793)", () => {
  test("a new question, an instant answer and a landed answer each make a new key; streaming words do not", () => {
    const pending = q("a", "pending");
    const ready = q("a", "ready");
    const noInstant = q("a", "ready", { chips: [{ kind: "prompt", label: "Look", prompt: "Look" }] });
    const streaming1 = q("a", "looking", { chip: 1, answer: "Q3 was" });
    const streaming2 = q("a", "looking", { chip: 1, answer: "Q3 was $4.2M" });
    const landed = q("a", "answered", { chip: 1, answer: "Q3 was $4.2M (notes)" });
    const changed = q("a", "answered", { chip: 1, answer: "Q3 was $4.3M (notes)" });
    expect(flashKey(pending)).toBe("a@1");
    expect(flashKey(noInstant)).toBe("a@1");
    expect(flashKey(ready)).toBe("a@1:instant");
    expect(flashKey({ ...pending, t: 2 })).not.toBe(flashKey(pending));        // asked again
    expect(flashKey(streaming1)).toBe(flashKey(streaming2));
    expect(flashKey(landed)).not.toBe(flashKey(streaming2));
    expect(flashKey(changed)).not.toBe(flashKey(landed));
  });

  test("fresh keys and the unseen dot", () => {
    const qs = [q("a", "ready"), q("b", "pending")];
    expect(freshKeys(qs, new Set())).toEqual(["a@1:instant", "b@1"]);
    expect(freshKeys(qs, new Set(["a@1:instant", "b@1"]))).toEqual([]);
    expect(anyUnseen(qs, new Set(["a@1:instant"]))).toBe(true);
    expect(anyUnseen(qs, new Set(["a@1:instant", "b@1"]))).toBe(false);
  });
});

describe("the panel's picture (D1793)", () => {
  test("the newest open, the rest earlier newest first; a dismissed one gone at once", () => {
    const qs = [q("a", "answered", { answer: "x" }), q("b", "ready"), q("c", "pending")];
    const v = blockView(qs, new Set());
    expect(v.current?.id).toBe("c");
    expect(v.earlier.map((r) => r.id)).toEqual(["b", "a"]);
    expect(blockView(qs, new Set([dismissKey(qs[2])])).current?.id).toBe("b");
    // Asked again: the server brings it back with a new time, and it shows.
    expect(blockView([...qs.slice(0, 2), { ...qs[2], t: 9 }], new Set([dismissKey(qs[2])])).current?.id).toBe("c");
    expect(blockView([], new Set()).current).toBeNull();
    expect(earlierLabel(1)).toBe("1 earlier question");
    expect(earlierLabel(3)).toBe("3 earlier questions");
  });
});

describe("what goes to the chat (D1793)", () => {
  test("Open in chat carries the question and the answer; Say more the instant one", () => {
    const answered = q("a", "answered", { answer: "Q3 was $4.2M\nnotes/q3.md" });
    expect(handoffPrompt(answered)).toContain("Sina asked: \u201cWhat's our Q3 number?\u201d");
    expect(handoffPrompt(answered)).toContain("Q3 was $4.2M\nnotes/q3.md");
    const ready = q("b", "ready");
    expect(handoffPrompt(ready)).toContain("Up 12 percent, as Sam said.");
    expect(sayMorePrompt(ready, ready.chips[0])).toContain("Say more");
    const bare = q("c", "gaveup", { chips: [{ kind: "prompt", label: "Find this in my files", prompt: "Find this in my files" }] });
    expect(handoffPrompt(bare)).toContain("Find this in my files");
  });

  test("an answer as plain lines", () => {
    expect(answerLines("- **Q3** was $4.2M\n\n1. from `notes`\n")).toEqual(["Q3 was $4.2M", "from notes"]);
  });
});
