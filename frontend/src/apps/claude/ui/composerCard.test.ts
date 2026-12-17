// D1583: the composer while a card is open does what T3 Code's does.
import { describe, expect, test } from "bun:test";

import type { ChatState } from "../protocol/controller-api";
import type { PermissionRow } from "../protocol/types";
import {
  FEEDBACK_REFUSED,
  SECRET_REFUSED,
  answerTextOf,
  composerApprovals,
  composerCardPlaceholder,
  composerCardRoute,
  composerQuestion,
  runComposerCardRoute,
  withAnswerText,
  type ComposerCardRoute,
} from "./composerCard";
import { COMPOSER_TYPING_IDLE_MS, createComposerTypingGuardState, updateComposerTypingGuard } from "./composerTypingGuard";
import { blankQuestionDraft } from "./questionDrafts";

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
const ask = (id: string, ...questions: Array<{ question: string; multiSelect?: boolean; labels?: string[] }>) =>
  row({
    id,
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
const plan = (id: string) => row({ id, tool: "ExitPlanMode", input: { plan: "do it" } });
const unreadable = (id: string) => row({ id, tool: "AskUserQuestion", input: {} });

describe("which card the box is about", () => {
  test("the OLDEST open question owns the box (T3 pendingUserInputs[0]); answered, queued and held ones do not", () => {
    const q1 = ask("q1", { question: "One?" });
    const q2 = ask("q2", { question: "Two?" });
    expect(composerQuestion([])).toBeNull();
    expect(composerQuestion([row(), q1, q2])?.id).toBe("q1");
    expect(composerQuestion([{ ...q1, decision: "allow" }, q2])?.id).toBe("q2");
    expect(composerQuestion([{ ...q1, held: true }, q2])?.id).toBe("q2");
    expect(composerQuestion([{ ...q1, queuedAhead: "" }, q2])?.id).toBe("q2");
    // The typing guard holds q1: the box does not see it.
    expect(composerQuestion([q1, q2], new Set(["q1"]))?.id).toBe("q2");
    // A question this window cannot read is not answerable here.
    expect(composerQuestion([unreadable("u")])).toBeNull();
  });

  test("the approvals a send declines: every other open card, oldest first", () => {
    const rows = [row({ id: "a" }), ask("q", { question: "Q?" }), plan("p"), unreadable("u")];
    expect(composerApprovals(rows).map((r) => r.id)).toEqual(["a", "p", "u"]);
    expect(composerApprovals(rows, new Set(["a"])).map((r) => r.id)).toEqual(["p", "u"]);
  });
});

describe("the placeholder is T3's", () => {
  test("a question, then the first approval's kind", () => {
    expect(composerCardPlaceholder([])).toBeNull();
    expect(composerCardPlaceholder([row(), ask("q", { question: "Q?" })])).toBe(
      "Type your own answer, or leave this blank to use the selected option",
    );
    expect(composerCardPlaceholder([plan("p"), row()])).toBe("Send feedback to decline this request");
    expect(composerCardPlaceholder([row(), plan("p")])).toBe("Send a message to decline and redirect the agent");
    expect(composerCardPlaceholder([unreadable("u")])).toBe("Send a message to decline and redirect the agent");
    // Held by the typing guard: the chat's own placeholder.
    expect(composerCardPlaceholder([row({ id: "a" })], new Set(["a"]))).toBeNull();
  });
});

describe("the box is the active question's own typed answer", () => {
  test("it shows the question's Other text, and nothing while an option is picked instead", () => {
    const d = { ...blankQuestionDraft(2), otherOpen: [true, false], otherText: ["mine", "hidden"] };
    expect(answerTextOf(d, 0)).toBe("mine");
    expect(answerTextOf(d, 1)).toBe("");
  });

  test("words replace the picks (multi ticks too) and open Other; emptying the line brings no pick back", () => {
    const d = { ...blankQuestionDraft(2), picked: [["A"], ["A", "B"]], skipped: [false, true] };
    const typed = withAnswerText(d, 1, "my own");
    expect(typed.picked).toEqual([["A"], []]);
    expect(typed.otherOpen).toEqual([false, true]);
    expect(typed.otherText).toEqual(["", "my own"]);
    expect(typed.skipped).toEqual([false, false]);
    const cleared = withAnswerText(typed, 1, "");
    expect(cleared.picked).toEqual([["A"], []]);
    expect(cleared.otherText[1]).toBe("");
    expect(answerTextOf(cleared, 1)).toBe("");
    // Whitespace alone is not an answer: it changes the text and nothing else.
    expect(withAnswerText(d, 0, "  ").picked).toEqual([["A"], ["A", "B"]]);
  });
});

describe("a send while an approval or plan is open", () => {
  const plain = { hasAttachments: false, isCommand: false };
  test("every approval on screen is declined, then the line goes on", () => {
    expect(composerCardRoute([row({ id: "a" }), unreadable("u"), plan("p")], "stop that", plain)).toEqual({
      kind: "decline",
      ids: [
        { id: "a", card: "permission" },
        { id: "u", card: "question" },
        { id: "p", card: "plan" },
      ],
    });
    // Pictures alone are a message, and still decline.
    expect(composerCardRoute([row({ id: "a" })], "", { ...plain, hasAttachments: true })?.kind).toBe("decline");
  });

  test("a plan first in line takes the line as its feedback; with a tray it is refused", () => {
    expect(composerCardRoute([plan("p"), row({ id: "a" })], "smaller steps", plain)).toEqual({
      kind: "feedback",
      id: "p",
      note: "smaller steps",
    });
    expect(composerCardRoute([plan("p")], "x", { ...plain, hasAttachments: true })).toEqual({
      kind: "refuse",
      message: FEEDBACK_REFUSED,
    });
    // Past what agent.py carries as a note: declined, the line follows.
    expect(composerCardRoute([plan("p")], "x".repeat(2001), plain)?.kind).toBe("decline");
  });

  test("not routed: no card, nothing to send, a slash command, a question in the box, a held card", () => {
    expect(composerCardRoute([], "hi", plain)).toBeNull();
    expect(composerCardRoute([row()], "  ", plain)).toBeNull();
    expect(composerCardRoute([row()], "/compact", { ...plain, isCommand: true })).toBeNull();
    expect(composerCardRoute([ask("q", { question: "Q?" }), row()], "hi", plain)).toBeNull();
    expect(composerCardRoute([row({ id: "a" })], "hi", { ...plain, held: new Set(["a"]) })).toBeNull();
  });
});

describe("carrying a route out", () => {
  function rig(settle: Partial<PermissionRow> | null, status: ChatState["status"] = "running", landsOwn = true) {
    const calls: unknown[][] = [];
    const strands: string[] = [];
    const notices: string[] = [];
    const sends: boolean[] = [];
    const deps = {
      controller: {
        decidePlan: async (...a: unknown[]) => void calls.push(["plan", ...a]),
        decidePermission: async (...a: unknown[]) => void calls.push(["permission", ...a]),
        lastPostLanded: () => !!settle && landsOwn,
        getState: () => ({ permissions: [], status }) as unknown as ChatState,
      },
      strand: (t: string) => strands.push(t),
      focusCard: () => {},
      notice: (m: string) => notices.push(m),
      send: (followUp: boolean) => sends.push(followUp),
    };
    return { calls, strands, notices, sends, deps };
  }
  const run = (route: ComposerCardRoute, r: ReturnType<typeof rig>) =>
    runComposerCardRoute(route, "words", r.deps as never);

  test("feedback is the plan's Keep planning with the note, and nothing is sent", async () => {
    const r = rig({ decision: "deny" });
    await run({ kind: "feedback", id: "p1", note: "words" }, r);
    expect(r.calls).toEqual([["plan", "p1", "deny", undefined, "words"]]);
    expect(r.sends).toEqual([]);
    expect(r.strands).toEqual([]);
  });

  test("refused feedback keeps the words and says why", async () => {
    const r = rig(null);
    await run({ kind: "refuse", message: FEEDBACK_REFUSED }, r);
    expect(r.calls).toEqual([]);
    expect(r.strands).toEqual(["words"]);
    expect(r.notices).toEqual([FEEDBACK_REFUSED]);
  });

  test("a decline denies EVERY card first, then sends — into the run, or as a new turn once it ended", async () => {
    const live = rig({ decision: "deny" });
    await run(
      {
        kind: "decline",
        ids: [
          { id: "a", card: "permission" },
          { id: "p", card: "plan" },
        ],
      },
      live,
    );
    expect(live.calls).toEqual([
      ["permission", "a", "deny", "once"],
      ["plan", "p", "deny"],
    ]);
    expect(live.sends).toEqual([true]);
    const ended = rig({ decision: "deny" }, "idle");
    await run({ kind: "decline", ids: [{ id: "a", card: "permission" }] }, ended);
    expect(ended.sends).toEqual([false]);
  });

  test("a post that did not settle its card — or a click that won the race — hands the words back, nothing sent", async () => {
    for (const r of [rig(null), rig({ decision: "allow" }, "running", false)]) {
      await run(
        {
          kind: "decline",
          ids: [
            { id: "a", card: "permission" },
            { id: "b", card: "permission" },
          ],
        },
        r,
      );
      expect(r.calls).toHaveLength(1);
      expect(r.strands).toEqual(["words"]);
      expect(r.sends).toEqual([]);
    }
    const f = rig(null);
    await run({ kind: "feedback", id: "p", note: "words" }, f);
    expect(f.strands).toEqual(["words"]);
  });
});

describe("the typing guard (T3 composerTypingGuard)", () => {
  const typed = (now: number) =>
    updateComposerTypingGuard(updateComposerTypingGuard(createComposerTypingGuardState(), { type: "focus" }), {
      type: "type",
      now,
    });

  test("a card that lands while the box is being typed in is held; one already there, or after a pause, is not", () => {
    const base = updateComposerTypingGuard(createComposerTypingGuardState(), {
      type: "requests",
      requestIds: ["old"],
      now: 0,
    });
    const typing = updateComposerTypingGuard(
      { ...base, focused: true, lastTypedAt: 1000 },
      { type: "requests", requestIds: ["old", "new"], now: 1000 + COMPOSER_TYPING_IDLE_MS - 1 },
    );
    expect([...typing.held]).toEqual(["new"]);
    const paused = updateComposerTypingGuard(typed(1000), {
      type: "requests",
      requestIds: ["late"],
      now: 1000 + COMPOSER_TYPING_IDLE_MS,
    });
    expect(paused.held.size).toBe(0);
    // Not focused: never held.
    const away = updateComposerTypingGuard(
      { ...createComposerTypingGuardState(), lastTypedAt: 1000 },
      { type: "requests", requestIds: ["x"], now: 1001 },
    );
    expect(away.held.size).toBe(0);
  });

  test("blur, send and idle release it; a resolved card drops out; a released card is not held again", () => {
    const held = updateComposerTypingGuard(typed(1000), { type: "requests", requestIds: ["n"], now: 1001 });
    expect(held.held.has("n")).toBe(true);
    for (const type of ["blur", "send", "idle"] as const) {
      expect(updateComposerTypingGuard(held, { type }).held.size).toBe(0);
    }
    expect(updateComposerTypingGuard(held, { type: "blur" }).focused).toBe(false);
    expect(updateComposerTypingGuard(held, { type: "requests", requestIds: [], now: 1002 }).held.size).toBe(0);
    const released = updateComposerTypingGuard(held, { type: "send" });
    const again = updateComposerTypingGuard(
      { ...released, lastTypedAt: 2000 },
      { type: "requests", requestIds: ["n"], now: 2001 },
    );
    expect(again.held.size).toBe(0);
  });
});

describe("a secret card is never answered from the box", () => {
  const secret = (id = "s1") => row({ id, tool: "request_secret", input: { label: "sudo password", reason: "r" } });
  const plain = { hasAttachments: false, isCommand: false };

  test("it is not an approval a send declines, and the placeholder points at the card", () => {
    expect(composerApprovals([secret()])).toEqual([]);
    expect(composerCardPlaceholder([secret()])).toBe("Enter the password in the card above — never here");
  });

  test("a send is its own route: it names the card and the notice, and nothing else", () => {
    const route = composerCardRoute([secret("s9")], "hunter2", plain);
    expect(route).toEqual({ kind: "secret", id: "s9", message: SECRET_REFUSED });
    expect(SECRET_REFUSED).toBe(
      "Removed what you typed. Enter the password in the card above — never in the message box.",
    );
    expect(composerCardRoute([secret()], "", plain)).toBeNull();
    // A slash-led line is a line: it may be the password.
    expect(composerCardRoute([secret("s9")], "/abc123", { ...plain, isCommand: true })).toEqual({
      kind: "secret",
      id: "s9",
      message: SECRET_REFUSED,
    });
    expect(composerCardRoute([row()], "/compact", { ...plain, isCommand: true })).toBeNull();
  });

  test("the route drops the words: nothing handed back, a notice, focus on the card, no send", async () => {
    const route = composerCardRoute([secret("s9")], "hunter2", plain)!;
    const stranded: string[] = [];
    const notices: string[] = [];
    const tones: Array<string | undefined> = [];
    const focused: string[] = [];
    let sent = 0;
    await runComposerCardRoute(route, "hunter2", {
      controller: {} as never,
      strand: (t) => stranded.push(t),
      notice: (m, tone) => {
        notices.push(m);
        tones.push(tone);
      },
      focusCard: (id) => focused.push(id),
      send: () => sent++,
    });
    expect(stranded).toEqual([]);
    expect(notices).toEqual([SECRET_REFUSED]);
    // Not a failure: an "error" notice is kept in Notifications and counted as
    // needing the reader.
    expect(tones).toEqual(["info"]);
    expect(focused).toEqual(["s9"]);
    expect(sent).toBe(0);
  });
});
