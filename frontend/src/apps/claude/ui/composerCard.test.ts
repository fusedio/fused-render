// D1583: a line typed in the composer while a card is open goes to the card.
import { describe, expect, test } from "bun:test";

import type { ChatState } from "../protocol/controller-api";
import type { PermissionRow } from "../protocol/types";
import {
  composerCard,
  composerCardPlaceholder,
  composerCardRoute,
  runComposerCardRoute,
  type ComposerCardRoute,
} from "./composerCard";
import type { QuestionDraft } from "./questionDrafts";

const row = (over: Partial<PermissionRow> = {}): PermissionRow =>
  ({
    id: "p1",
    tool: "Bash",
    input: { command: "ls" },
    created_at: 0,
    decision: "",
    scope: "",
    mode: "",
    answers: {},
    ...over,
  }) as PermissionRow;

const opt = (label: string) => ({ label, description: "" });
const ask = (...questions: Array<{ question: string; multiSelect?: boolean; labels?: string[] }>) =>
  row({
    id: "q1",
    tool: "AskUserQuestion",
    input: {
      questions: questions.map((q) => ({
        question: q.question,
        header: "",
        multiSelect: !!q.multiSelect,
        options: (q.labels ?? ["A", "B"]).map(opt),
      })),
    },
  });

const draft = (over: Partial<QuestionDraft> & { n: number }): QuestionDraft => ({
  picked: Array.from({ length: over.n }, () => []),
  otherOpen: Array.from({ length: over.n }, () => false),
  otherText: Array.from({ length: over.n }, () => ""),
  skipped: Array.from({ length: over.n }, () => false),
  active: 0,
  ...over,
});

const plain = { draft: null, hasAttachments: false, isCommand: false };

describe("which card a composer line is about", () => {
  test("the newest open card; answered and held ones are not", () => {
    expect(composerCard([])).toBeNull();
    expect(composerCard([row({ decision: "allow" })])).toBeNull();
    const a = row({ id: "a" });
    const b = row({ id: "b", tool: "ExitPlanMode" });
    expect(composerCard([a, b])?.id).toBe("b");
    // The queue holds an answer to `b`: a second one would be thrown away.
    expect(composerCard([a, { ...b, held: true }])?.id).toBe("a");
    expect(composerCard([a, { ...b, queuedAhead: "" }])?.id).toBe("a");
  });
});

describe("the placeholder says what a line does to the card", () => {
  test("per kind, with the agent's name", () => {
    expect(composerCardPlaceholder(null, "Claude")).toBeNull();
    expect(composerCardPlaceholder(ask({ question: "Q?" }), "Claude")).toBe(
      "Type your own answer, or pick an option above",
    );
    expect(composerCardPlaceholder(row(), "Codex")).toBe("Send a message to deny and redirect Codex");
    expect(composerCardPlaceholder(row({ tool: "ExitPlanMode" }), "Claude")).toBe(
      "Type a note to keep planning, or approve the plan above",
    );
    expect(composerCardPlaceholder(row({ tool: "AskUserQuestion", input: {} }), "Claude")).toBe(
      "Send a message to dismiss this question and redirect Claude",
    );
  });
});

describe("a question: the line is the Other answer to the question on screen", () => {
  test("one question, untouched card", () => {
    expect(composerCardRoute(ask({ question: "Which?" }), "  my own  ", plain)).toEqual({
      kind: "answer",
      id: "q1",
      answers: { "Which?": ["my own"] },
      custom: { "Which?": "my own" },
      attachments: false,
    });
    expect(composerCardRoute(ask({ question: "Which?" }), "x", { ...plain, hasAttachments: true })).toMatchObject({
      kind: "answer",
      attachments: true,
    });
  });

  test("a single choice is replaced by the line; a multi choice keeps its ticks", () => {
    const single = composerCardRoute(ask({ question: "S?" }), "typed", {
      ...plain,
      draft: draft({ n: 1, picked: [["A"]] }),
    });
    expect(single).toMatchObject({ answers: { "S?": ["typed"] } });
    const multi = composerCardRoute(ask({ question: "M?", multiSelect: true }), "typed", {
      ...plain,
      draft: draft({ n: 1, picked: [["A", "B"]] }),
    });
    expect(multi).toMatchObject({ answers: { "M?": ["A", "B", "typed"] }, custom: { "M?": "typed" } });
  });

  test("several questions: the active tab takes the line, the rest go as chosen, untouched ones skipped", () => {
    const r = ask({ question: "One?" }, { question: "Two?" }, { question: "Three?" }, { question: "Four?" });
    const route = composerCardRoute(r, "for two", {
      ...plain,
      draft: draft({
        n: 4,
        active: 1,
        picked: [["B"], ["A"], [], []],
        otherOpen: [false, true, false, true],
        otherText: ["", "card's own text", "", "typed on the card"],
        skipped: [false, false, true, false],
      }),
    });
    expect(route).toEqual({
      kind: "answer",
      id: "q1",
      answers: { "One?": ["B"], "Two?": ["for two"], "Four?": ["typed on the card"] },
      custom: { "Two?": "for two", "Four?": "typed on the card" },
      attachments: false,
    });
  });

  test("a draft for a different shape of card is ignored", () => {
    const route = composerCardRoute(ask({ question: "One?" }, { question: "Two?" }), "x", {
      ...plain,
      draft: draft({ n: 3, active: 2, picked: [["A"], ["A"], ["A"]] }),
    });
    expect(route).toMatchObject({ answers: { "One?": ["x"] } });
  });
});

describe("approvals and plans: decline, and the line still reaches the agent", () => {
  test("an approval is denied and the line goes on as a message", () => {
    expect(composerCardRoute(row(), "do it differently", plain)).toEqual({
      kind: "decline",
      id: "p1",
      card: "permission",
    });
  });

  test("a plan goes back with the line as its note — or, with pictures or past the limit, with the line after it", () => {
    const p = row({ tool: "ExitPlanMode" });
    expect(composerCardRoute(p, " use sqlite ", plain)).toEqual({ kind: "plan", id: "p1", note: "use sqlite" });
    expect(composerCardRoute(p, "x", { ...plain, hasAttachments: true })).toEqual({
      kind: "decline",
      id: "p1",
      card: "plan",
    });
    expect(composerCardRoute(p, "y".repeat(2001), plain)).toMatchObject({ kind: "decline", card: "plan" });
  });

  test("a question this window cannot answer is dismissed and the line sent", () => {
    expect(composerCardRoute(row({ tool: "AskUserQuestion", input: {} }), "hi", plain)).toEqual({
      kind: "decline",
      id: "p1",
      card: "question",
    });
  });
});

describe("an ordinary send", () => {
  test("no card, no words, or a slash command", () => {
    expect(composerCardRoute(null, "hi", plain)).toBeNull();
    expect(composerCardRoute(row(), "   ", plain)).toBeNull();
    expect(composerCardRoute(row(), "/compact", { ...plain, isCommand: true })).toBeNull();
  });
});

describe("carrying a route out", () => {
  function rig(settle: Partial<PermissionRow> | null, status: ChatState["status"] = "running", landsOwn = true) {
    const calls: unknown[][] = [];
    const strands: string[] = [];
    const sends: (boolean | "tray")[] = [];
    const rows: PermissionRow[] = [row({ id: "p1" })];
    // `settle` null = the post failed; otherwise it is what LANDED, which may
    // be someone else's decision (`landsOwn: false`, the race a click wins).
    const land = async (...args: unknown[]) => {
      calls.push(args);
      if (settle) rows[0] = { ...rows[0], ...settle };
    };
    const deps = {
      controller: {
        answerQuestion: (...a: unknown[]) => land("answer", ...a),
        decidePlan: (...a: unknown[]) => land("plan", ...a),
        decidePermission: (...a: unknown[]) => land("permission", ...a),
        lastPostLanded: () => !!settle && landsOwn,
        getState: () => ({ permissions: rows, status }) as unknown as ChatState,
      },
      strand: (t: string) => strands.push(t),
      send: (followUp: boolean, attachmentsOnly?: boolean) => sends.push(attachmentsOnly ? "tray" : followUp),
    };
    return { calls, strands, sends, deps };
  }
  const run = (route: ComposerCardRoute, r: ReturnType<typeof rig>) =>
    runComposerCardRoute(route, "words", r.deps as never);

  test("an answer posts through answerQuestion and sends nothing else", async () => {
    const r = rig({ decision: "allow" });
    await run({ kind: "answer", id: "p1", answers: { "Q?": ["words"] }, custom: { "Q?": "words" }, attachments: false }, r);
    expect(r.calls).toEqual([["answer", "p1", { "Q?": ["words"] }, { "Q?": "words" }]]);
    expect(r.sends).toEqual([]);
    expect(r.strands).toEqual([]);
  });

  test("a plan note is the card's Keep planning", async () => {
    const r = rig({ decision: "deny" });
    await run({ kind: "plan", id: "p1", note: "words" }, r);
    expect(r.calls).toEqual([["plan", "p1", "deny", undefined, "words"]]);
    expect(r.sends).toEqual([]);
  });

  test("a decline denies FIRST, then sends — into the run, or as a new turn once it ended", async () => {
    const live = rig({ decision: "deny" });
    await run({ kind: "decline", id: "p1", card: "permission" }, live);
    expect(live.calls).toEqual([["permission", "p1", "deny", "once"]]);
    expect(live.sends).toEqual([true]);
    const ended = rig({ decision: "deny" }, "idle");
    await run({ kind: "decline", id: "p1", card: "plan" }, ended);
    expect(ended.calls).toEqual([["plan", "p1", "deny"]]);
    expect(ended.sends).toEqual([false]);
  });

  test("a post that did not settle the card hands the words back and sends nothing", async () => {
    const r = rig(null);
    await run({ kind: "decline", id: "p1", card: "permission" }, r);
    expect(r.strands).toEqual(["words"]);
    expect(r.sends).toEqual([]);
    const q = rig(null);
    await run({ kind: "answer", id: "p1", answers: {}, custom: {}, attachments: false }, q);
    expect(q.strands).toEqual(["words"]);
  });

  test("a decision that is not this post's (a click won the race) hands the words back", async () => {
    const r = rig({ decision: "allow" }, "running", false);
    await run({ kind: "decline", id: "p1", card: "permission" }, r);
    expect(r.strands).toEqual(["words"]);
    expect(r.sends).toEqual([]);
    const q = rig({ decision: "allow" }, "running", false);
    await run({ kind: "answer", id: "p1", answers: { "Q?": ["words"] }, custom: {}, attachments: true }, q);
    expect(q.strands).toEqual(["words"]);
    expect(q.sends).toEqual([]);
  });

  test("a question answered with pictures staged sends the tray as the next message", async () => {
    const r = rig({ decision: "allow" });
    await run({ kind: "answer", id: "p1", answers: { "Q?": ["words"] }, custom: {}, attachments: true }, r);
    expect(r.calls).toHaveLength(1);
    expect(r.sends).toEqual(["tray"]);
  });
});
