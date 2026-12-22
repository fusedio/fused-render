import { describe, expect, test } from "bun:test";
import {
  addToChatMessage,
  addToChatText,
  answerLine,
  askedLine,
  callLiveOf,
  cleanAnswerText,
  confWord,
  mentionLine,
  sourceLabel,
  sourceTarget,
  taskLine,
  dismissKey,
  flashKey,
  freshKeys,
  insteadOptions,
  listeningOf,
  liveQuestions,
  PAGER0,
  pagerOnAsked,
  pagerOnList,
  pagerStep,
  pagerView,
  questionsOf,
  shownAnswer,
  type AnswerSource,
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
    expect(got[0].approaches).toEqual([{ kind: "files", label: "Look" }, { kind: "web", label: "Web" }]);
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
    expect(answerLine(ans("files", "looking"))).toBe("Looking…");
    expect(answerLine({ ...ans("github", "looking"), status: "Searching GitHub…" })).toBe("Searching GitHub…");
    expect(answerLine(ans("chats", "queued"))).toBe("Looking…");
    expect(answerLine(ans("expand", "looking"))).toBe("Adding detail…");
    expect(answerLine(ans("files", "slow"))).toBe("Still looking…");
    expect(answerLine(ans("instant", "answered"))).toBe("From the call");
    expect(answerLine(ans("chats", "answered"))).toBe("From your past chats");
    expect(answerLine(ans("files", "none"))).toBe("Nothing in your files on this");
    expect(answerLine(ans("code", "none", "", "Looked in the repo and GitHub: nothing"))).toBe("Looked in the repo and GitHub: nothing");
    expect(answerLine(ans("quick", "answered", "Probably Tuesday"))).toBe("Quick take");
    expect(answerLine(ans("code", "answered", "x"))).toBe("From the code");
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

  test("a question typed in the card (D1802): shown once it is on the list, following when newest", () => {
    expect(pagerOnAsked([A], "b")).toBe(null);
    expect(pagerOnAsked([A], "")).toBe(null);
    expect(pagerOnAsked([A, B], "b")).toEqual({ view: "b", follow: true });
    expect(pagerOnAsked([A, B, C], "b")).toEqual({ view: "b", follow: false });
  });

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

describe("trustworthy answers (D1800)", () => {
  test("the new fields are read; old rows still parse; bad ones are dropped", () => {
    const [x] = questionsOf({
      questions: [
        {
          id: "t1",
          question: "Can you send the deck?",
          state: "ready",
          kind: "task",
          mode: "plan",
          quiet: true,
          task: { what: "Send the deck", due: "Friday", for_whom: "Sina", artifacts: ["deck.pdf", 3] },
          resolved: "resolved on the call",
          task_chat: "e-9",
          remind: true,
          breakout: { session: "brk", file: "/w" },
          approaches: [{ kind: "code", label: "Read the repo" }, { kind: "code", label: "Again" }, { kind: "github", label: "Search GitHub" }],
          answers: [
            {
              kind: "quick",
              state: "answered",
              text: "Tuesday",
              status: "",
              steps: ["Read a.md", 4],
              conf: "likely",
              conf_why: "One note says so",
              sources: [{ kind: "file", ref: "/w/a.md", read: "a.md", date: "" }, { kind: "evil", ref: "x" }, { kind: "pr", ref: "" }],
            },
            { kind: "github", state: "looking", conf: "sure" },
          ],
        },
      ],
    });
    expect(x).toMatchObject({ kind: "task", mode: "plan", quiet: true, resolved: "resolved on the call", taskChat: "e-9", remind: true, breakout: { session: "brk", file: "/w" } });
    expect(x.task).toEqual({ what: "Send the deck", due: "Friday", forWhom: "Sina", artifacts: ["deck.pdf"] });
    // Each way a different source.
    expect(x.approaches.map((a) => a.kind)).toEqual(["code", "github"]);
    expect(x.answers[0]).toMatchObject({ conf: "likely", confWhy: "One note says so", steps: ["Read a.md"] });
    expect(x.answers[0].sources).toEqual([{ kind: "file", ref: "/w/a.md", read: "a.md", date: "" }]);
    expect(x.answers[1].conf).toBe("");
    const [old] = questionsOf({ questions: [{ id: "o", question: "Q?", state: "ready" }] });
    expect(old).toMatchObject({ kind: "question", quiet: false, task: null, breakout: null, resolved: "" });
    // An offer raised from the shared screen: a ready question with ways, no answer.
    const [offer] = questionsOf({ questions: [{ id: "f", who: "On screen", question: "Build failed in X. Want me to check?", state: "ready", mode: "offer", approaches: [{ kind: "code", label: "Check the build" }] }] });
    expect(offer.mode).toBe("offer");
    expect(askedLine(offer)).toBe("On screen");
    expect(askedLine({ who: "Sina", quiet: true })).toBe("You asked");
  });

  test("NO ANSWER is never shown, as the text or a line of it", () => {
    const [x] = questionsOf({
      questions: [
        {
          id: "n",
          question: "Q?",
          state: "ready",
          answers: [
            { kind: "files", state: "none", text: "NO ANSWER", note: "NO ANSWER" },
            { kind: "code", state: "answered", text: "It ships Tuesday.\nNO_ANSWER\n" },
            { kind: "web", state: "answered", text: "**No answer.**" },
          ],
        },
      ],
    });
    expect(x.answers.map((a) => a.text)).toEqual(["", "It ships Tuesday.", ""]);
    expect(answerLine(x.answers[0])).toBe("Nothing in your files on this");
    for (const a of x.answers) expect(answerLine(a).toUpperCase()).not.toContain("NO ANSWER");
    expect(addToChatMessage(x, ans("files", "answered", "NO ANSWER"))).toContain("Help me answer it.");
    expect(cleanAnswerText("There is no answer in the docs.")).toBe("There is no answer in the docs.");
  });

  test("do this instead: only sources other than the answer shown, de-duped; none hides", () => {
    const base = q("a", {
      approaches: [
        { kind: "code", label: "Read the repo" },
        { kind: "github", label: "Search GitHub" },
        { kind: "notes", label: "Check my notes" },
      ],
    });
    const shown = ans("code", "none", "", "Looked in the repo: nothing");
    expect(insteadOptions({ ...base, answers: [shown] }, shown).map((o) => o.label)).toEqual(["Search GitHub instead", "Check my notes instead"]);
    // Picking an older answer: the way on view is not offered either.
    const gh = ans("github", "answered", "x");
    expect(insteadOptions({ ...base, answers: [shown, gh] }, gh).map((o) => o.index)).toEqual([2]);
    const only = q("b", { approaches: [{ kind: "code", label: "Read the repo" }] });
    const a = ans("code", "answered", "x");
    expect(insteadOptions({ ...only, answers: [a] }, a)).toEqual([]);
  });

  test("confidence words, source names and where they open", () => {
    expect(confWord("solid")).toBe("Solid");
    expect(confWord("likely")).toBe("Likely");
    expect(confWord("research")).toBe("Needs more research");
    expect(confWord("guess")).toBe("My guess");
    expect(confWord("")).toBe("");
    const src = (kind: AnswerSource["kind"], ref: string): AnswerSource => ({ kind, ref, read: "", date: "" });
    expect(sourceLabel(src("file", "/w/docs/plan.md"))).toBe("plan.md");
    expect(sourceLabel(src("pr", "https://github.com/o/r/pull/123"))).toBe("#123");
    expect(sourceLabel(src("issue", "#45"))).toBe("#45");
    expect(sourceLabel(src("web", "https://www.example.com/a"))).toBe("example.com");
    expect(sourceTarget(src("file", "/w/a.md"))).toEqual({ path: "/w/a.md" });
    expect(sourceTarget(src("file", "a.md"))).toBe(null);
    expect(sourceTarget(src("pr", "o/r#12"))).toEqual({ href: "https://github.com/o/r/pull/12" });
    expect(sourceTarget(src("issue", "#12"))).toBe(null);
    expect(sourceTarget(src("web", "https://x.y/z"))).toEqual({ href: "https://x.y/z" });
    expect(sourceTarget(src("chat", "abc"))).toBe(null);
    // D1802: a value the app worked out itself (its clock, arithmetic) names no file.
    expect(sourceLabel(src("computed", "Arithmetic"))).toBe("Computed");
    expect(sourceTarget(src("computed", "Arithmetic"))).toBe(null);
    expect(questionsOf({ questions: [{ id: "a", question: "12 x 7?", state: "ready", answers: [{ kind: "quick", state: "answered", text: "84", conf: "solid", sources: [{ kind: "computed", ref: "Arithmetic", read: true }] }] }] })[0].answers[0].sources).toEqual([
      { kind: "computed", ref: "Arithmetic", read: "", date: "" },
    ]);
  });

  test("Add to chat carries the source and the confidence; a task's line", () => {
    const a: CallAnswer = { ...ans("code", "answered", "It ships Tuesday."), conf: "solid", sources: [{ kind: "file", ref: "/w/plan.md", read: "", date: "" }] };
    expect(addToChatMessage(q("a"), a)).toBe("From the call — Sina asked: “What's our Q3 number?”\nAnswer: It ships Tuesday.\nSource: plan.md · Solid");
    expect(addToChatText({ question: "Q?", answer: "A", conf: "guess" })).toBe("From the call: “Q?”\nAnswer: A\nMy guess");
    const t = q("t", { kind: "task", task: { what: "Send the deck", due: "Friday", forWhom: "", artifacts: [] } });
    expect(taskLine(t)).toBe("Send the deck · Sina asked · due Friday");
  });

  test("the live view's extras", () => {
    const live = callLiveOf({ call_live: { mentions: [{ who: "Sina", text: "Akshil, can you check?", t: 3 }, { text: "" }], sensitivity: "quiet", screen: { title: "Build log", t: 4 } } });
    expect(live).toEqual({ mentions: [{ who: "Sina", text: "Akshil, can you check?", t: 3 }], sensitivity: "quiet", screen: { title: "Build log", t: 4 } });
    expect(mentionLine(live)).toBe("You were mentioned: Sina: Akshil, can you check?");
    expect(callLiveOf({ call_live: null })).toBe(null);
    expect(callLiveOf({ call_live: { sensitivity: "loud" } })).toEqual({ mentions: [], sensitivity: "normal", screen: null });
  });
});
