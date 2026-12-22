import { describe, expect, test } from "bun:test";
import {
  addToChatMessage,
  answerLine,
  dismissKey,
  flashKey,
  freshKeys,
  insteadOptions,
  listeningOf,
  liveQuestions,
  PAGER0,
  pagerOnList,
  pagerStep,
  pagerView,
  questionsOf,
  shownAnswer,
  type CallAnswer,
  type CallQuestion,
} from "./call-questions-lib";

const ans = (kind: CallAnswer["kind"], state: CallAnswer["state"], text = "", note = ""): CallAnswer => ({ kind, label: "", state, text, note });
const q = (id: string, over: Partial<CallQuestion> = {}): CallQuestion => ({
  id,
  who: "Sina",
  question: "What's our Q3 number?",
  t: 1,
  state: "ready",
  forPerson: true,
  approaches: [
    { kind: "files", label: "Look up Q3 revenue in my files" },
    { kind: "chats", label: "Search my past chats for Q3 revenue" },
  ],
  answers: [],
  busy: false,
  added: false,
  ...over,
});

describe("call questions from the pills answer (D1793)", () => {
  test("checked: bad rows, ways and answers dropped; the last eight kept", () => {
    const rows = [
      { id: "a", question: "One?", state: "ready", approaches: [{ kind: "files", label: "Look" }, { kind: "web", label: "Web" }], answers: [{ kind: "files", state: "answered", text: "x" }, { kind: "evil", state: "answered" }] },
      { id: "b", question: "", state: "ready" },
      { id: "c", question: "Two?", state: "pending", who: "", for_person: false },
    ];
    const got = questionsOf({ questions: rows });
    expect(got.map((r) => r.id)).toEqual(["a", "c"]);
    expect(got[0].approaches).toEqual([{ kind: "files", label: "Look" }]);
    expect(got[0].answers.map((a) => a.kind)).toEqual(["files"]);
    expect(got[1]).toMatchObject({ who: "Someone", state: "pending", forPerson: false });
    expect(questionsOf({ questions: Array.from({ length: 12 }, (_, i) => ({ id: "q" + i, question: "Q?", state: "ready" })) }).length).toBe(8);
    expect(questionsOf(null)).toEqual([]);
    expect(listeningOf({ listening: true })).toBe(true);
    expect(listeningOf({ listening: "yes" })).toBe(false);
  });
});

describe("the answer area (D1793)", () => {
  test("what each answer state says", () => {
    expect(answerLine(ans("files", "looking"))).toBe("Looking in your files…");
    expect(answerLine(ans("chats", "queued"))).toBe("Looking in your past chats…");
    expect(answerLine(ans("expand", "looking"))).toBe("Adding detail…");
    expect(answerLine(ans("files", "slow"))).toBe("Still looking…");
    expect(answerLine(ans("instant", "answered"))).toBe("From the call");
    expect(answerLine(ans("chats", "answered"))).toBe("From your past chats");
    expect(answerLine(ans("files", "none"))).toBe("Nothing in your files on this");
    expect(answerLine(ans("files", "gaveup", "", "No answer in time"))).toBe("No answer in time");
    expect(answerLine(ans("files", "capped"))).toBe("Hourly limit reached");
  });

  test("the newest answer shows; a pick holds; a pick out of range is the newest", () => {
    const x = q("a", { answers: [ans("instant", "answered", "Up 12%"), ans("files", "looking", "Q3 was")] });
    expect(shownAnswer(x, undefined).index).toBe(1);
    expect(shownAnswer(x, 0).answer?.kind).toBe("instant");
    expect(shownAnswer(x, 7).index).toBe(1);
    expect(shownAnswer(q("b"), undefined)).toEqual({ answer: null, index: -1 });
  });

  test("do this instead: the ways not tried yet, worded as instead once an answer exists", () => {
    expect(insteadOptions(q("a"))).toEqual([
      { index: 0, label: "Look up Q3 revenue in my files" },
      { index: 1, label: "Search my past chats for Q3 revenue" },
    ]);
    expect(insteadOptions(q("a", { answers: [ans("files", "answered", "x")] }))).toEqual([{ index: 1, label: "Search my past chats for Q3 revenue instead" }]);
    // A capped run was not a try.
    expect(insteadOptions(q("a", { answers: [ans("files", "capped")] })).length).toBe(2);
  });

  test("Add to chat is one compact message", () => {
    const x = q("a");
    expect(addToChatMessage(x, ans("files", "answered", "Q3 was $4.2M.\nSource: q3.md"))).toBe(
      "From the call — Sina asked: “What's our Q3 number?”\nAnswer: Q3 was $4.2M.\nSource: q3.md",
    );
    expect(addToChatMessage(x, null)).toContain("Help me answer it.");
  });
});

describe("new to the eye (D1793)", () => {
  test("a new question, asked again, and a landed answer make new keys; streaming does not", () => {
    const base = q("a");
    const streaming = q("a", { answers: [ans("files", "looking", "Q3 was")] });
    const more = q("a", { answers: [ans("files", "looking", "Q3 was $4.2M")] });
    const landed = q("a", { answers: [ans("files", "answered", "Q3 was $4.2M.")] });
    expect(flashKey(base)).toBe("a@1");
    expect(flashKey(streaming)).toBe(flashKey(more));
    expect(flashKey(landed)).not.toBe(flashKey(more));
    expect(flashKey({ ...base, t: 2 })).not.toBe(flashKey(base));
    expect(freshKeys([base, landed], new Set([flashKey(base)]))).toEqual([flashKey(landed)]);
  });
});

describe("the question pager (D1793)", () => {
  const A = q("a", { t: 1 });
  const B = q("b", { t: 2 });
  const C = q("c", { t: 3 });

  test("following: the newest is on view", () => {
    let p = pagerOnList(PAGER0, [A], false);
    expect(p).toEqual({ view: "a", follow: true });
    p = pagerOnList(p, [A, B], false);
    expect(p).toEqual({ view: "b", follow: true });
  });

  test("a new question never takes the view while held; a dot says it is there", () => {
    let p = pagerOnList(PAGER0, [A], false);
    p = pagerOnList(p, [A, B], true);
    expect(p).toEqual({ view: "a", follow: false });
    const v = pagerView(p, [A, B], new Set([flashKey(A)]));
    expect(v).toMatchObject({ index: 0, total: 2, newerUnseen: true, olderUnseen: false });
    // Let go, it still stays: the person goes to it.
    expect(pagerOnList(p, [A, B, C], false)).toEqual({ view: "a", follow: false });
  });

  test("paging away stops following; back on the newest follows again", () => {
    let p = pagerOnList(PAGER0, [A, B], false);
    p = pagerStep(p, [A, B], -1);
    expect(p).toEqual({ view: "a", follow: false });
    expect(pagerOnList(p, [A, B, C], false).view).toBe("a");
    p = pagerStep(p, [A, B, C], 5);
    expect(p).toEqual({ view: "c", follow: true });
  });

  test("an unseen answer on an older question puts a dot that way", () => {
    const landed = { ...A, answers: [ans("files", "answered", "x")] };
    const v = pagerView({ view: "b", follow: true }, [landed, B], new Set([flashKey(A), flashKey(B)]));
    expect(v.olderUnseen).toBe(true);
    expect(v.newerUnseen).toBe(false);
  });

  test("dismiss removes only the shown one and moves to the newest", () => {
    const dismissed = new Set([dismissKey(B)]);
    const live = liveQuestions([A, B, C], dismissed);
    expect(live.map((x) => x.id)).toEqual(["a", "c"]);
    expect(pagerOnList({ view: "b", follow: false }, live, false)).toEqual({ view: "c", follow: true });
    // Asked again (a new time), it is back.
    expect(liveQuestions([A, { ...B, t: 9 }, C], dismissed).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });
});
