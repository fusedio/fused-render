// The three cards' CONTROLS: which buttons a card offers, what each one sends,
// and what it says once the answer has landed. The subprocess is blocked on
// every one of these, so a button that sends the wrong thing — or stops
// offering a way back after a failed send — is the worst bug on the page.
//
// react-test-renderer, the pattern the chat's other render tests use: no DOM, so the tests
// drive the rendered `onClick`/`onChange` props directly and hand the textarea
// handlers a stand-in node (see `fakeField`).
import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { RadioGroup } from "@platform/shadcn/ui/radio-group";

import { OpenCanvasCard } from "./OpenCanvasCard";
import { PermCard } from "./PermCard";
import { PlanCard } from "./PlanCard";
import { QuestionCard, tabTitle } from "./QuestionCard";
import { withAnswerText } from "./composerCard";
import { advanceQuestion, resetQuestionDraftsForTests, updateQuestionDraft } from "./questionDrafts";
import type { PermissionRow } from "../protocol/types";

const mounted: Array<ReturnType<typeof create>> = [];
function mount(el: React.ReactElement): ReturnType<typeof create> {
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(el);
  });
  mounted.push(r);
  return r;
}
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  // Every row here is "req-1": a draft one test left must not answer the next.
  resetQuestionDraftsForTests();
});

type Json = ReactTestRendererJSON;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- host props are
// untyped by react-test-renderer; every read below is guarded by the walk.
type Props = Record<string, any>;

function walk(node: Json | string | null, hit: (n: Json) => void): void {
  if (!node || typeof node === "string") return;
  hit(node);
  for (const k of node.children ?? []) walk(k as Json, hit);
}

function textOf(node: Json | string | null): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  return (node.children ?? []).map((k) => textOf(k as Json)).join("");
}

function all(r: ReturnType<typeof create>, type: string): Json[] {
  const out: Json[] = [];
  walk(r.toJSON() as Json, (n) => {
    if (n.type === type) out.push(n);
  });
  return out;
}

function withClass(r: ReturnType<typeof create>, cls: string): Json[] {
  const out: Json[] = [];
  walk(r.toJSON() as Json, (n) => {
    if (String((n.props as Props)?.className ?? "").split(" ").includes(cls)) out.push(n);
  });
  return out;
}

/** The REACT props of a component instance. Base UI's controls put only DOM
 *  props on the node they render, so `onCheckedChange` / `onValueChange` are
 *  only reachable through the element that was asked for. */
function instances(r: ReturnType<typeof create>, type: React.ElementType): Array<{ props: Props }> {
  return r.root.findAllByType(type as never) as unknown as Array<{ props: Props }>;
}

function labels(r: ReturnType<typeof create>): string[] {
  return all(r, "button").map((b) => textOf(b));
}

function press(r: ReturnType<typeof create>, label: string): void {
  const btn = all(r, "button").find((b) => textOf(b) === label);
  if (!btn) throw new Error("no button labelled " + JSON.stringify(label) + " in " + labels(r).join(" | "));
  act(() => {
    (btn.props as Props).onClick(fakeEvent());
  });
}

function fakeEvent(over: Props = {}): Props {
  return {
    preventDefault() {},
    stopPropagation() {},
    nativeEvent: {},
    currentTarget: {},
    target: {},
    ...over,
  };
}

/** Enough of a <textarea> for `growField` to measure without a DOM. */
function fakeField(value: string): Props {
  return {
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    scrollTop: 0,
    scrollHeight: 20,
    offsetHeight: 20,
    clientHeight: 20,
    style: {},
    scrollIntoView() {},
    focus() {},
  };
}

function row(over: Partial<PermissionRow> = {}): PermissionRow {
  return {
    id: "req-1",
    tool: "Edit",
    input: { file_path: "/a/b.ts", old_string: "x", new_string: "y" },
    created_at: 0,
    decision: "",
    scope: "",
    mode: "",
    answers: {},
    ...over,
  };
}

const noop = async () => {};

// ── PermCard ──────────────────────────────────────────────────────────────
test("PermCard offers permChoices in order and sends the click's verdict", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <PermCard
      row={row()}
      liveMode="prompt"
      onDecide={async (...args) => {
        sent.push(args);
      }}
    />,
  );
  expect(labels(r)).toEqual([
    "Approve",
    "Always approve",
    "Deny",
    "Allow, and ask only when risky",
    "Allow, and let Claude decide from here",
  ]);
  expect(textOf(withClass(r, "gate-head")[0])).toBe("Claude wants to use Edit");
  press(r, "Always approve");
  await act(async () => {});
  expect(sent).toEqual([["req-1", "allow", "session", undefined]]);
});

test("PermCard shows the model's risk read above the payload, a placeholder while pending", () => {
  const ready = mount(
    <PermCard
      row={row({ severity: "high", risk_summary: "Deletes the build folder.", risk_state: "ready" })}
      onDecide={noop}
    />,
  );
  expect(textOf(withClass(ready, "gate-pill")[0])).toBe("High risk");
  expect(String(withClass(ready, "gate-pill")[0].props.className)).toContain("high");
  expect(textOf(withClass(ready, "gate-sum")[0])).toBe("Deletes the build folder.");
  const pending = mount(<PermCard row={row({ risk_state: "pending" })} onDecide={noop} />);
  expect(textOf(withClass(pending, "gate-risk")[0])).toBe("Assessing risk…");
  for (const state of ["failed", "", undefined] as const) {
    const r = mount(<PermCard row={row({ risk_state: state })} onDecide={noop} />);
    expect(withClass(r, "gate-risk")).toHaveLength(0);
  }
});

test("PermCard with an ask reason shows Not rated and why, never a severity pill", () => {
  const r = mount(
    <PermCard
      row={row({
        severity: "low",
        ask_reason: "bunx runs a package that is not read",
        risk_summary: "Type-checks the project.",
        risk_state: "ready",
      })}
      onDecide={noop}
    />,
  );
  expect(textOf(withClass(r, "gate-pill")[0])).toBe("Not rated");
  const sums = withClass(r, "gate-sum").map(textOf);
  expect(sums).toContain("Asked because bunx runs a package that is not read.");
  expect(sums).toContain("Type-checks the project.");
  expect(withClass(r, "gate-pill").map(textOf).join()).not.toContain("Low risk");
});

test("PermCard shows the severity as soon as it is known and the summary when it arrives", () => {
  const sev = mount(<PermCard row={row({ severity: "medium", risk_state: "severity" })} onDecide={noop} />);
  expect(textOf(withClass(sev, "gate-pill")[0])).toBe("Medium risk");
  expect(textOf(withClass(sev, "gate-sum")[0])).toBe("Describing…");
  const done = mount(
    <PermCard row={row({ severity: "medium", risk_summary: "Runs tests.", risk_state: "ready" })} onDecide={noop} />,
  );
  expect(textOf(withClass(done, "gate-sum")[0])).toBe("Runs tests.");
  const noSummary = mount(<PermCard row={row({ severity: "low", risk_state: "ready" })} onDecide={noop} />);
  expect(withClass(noSummary, "gate-sum")).toHaveLength(0);
});

test("PermCard puts the leftover input in a collapsed Details disclosure, under the payload", () => {
  const r = mount(
    <PermCard row={row({ tool: "Bash", input: { command: "ls", timeout: 600000 } })} onDecide={noop} />,
  );
  const det = all(r, "details");
  expect(det).toHaveLength(1);
  expect((det[0].props as Props).open).toBeFalsy();
  expect(textOf(det[0])).toContain("timeout");
  const pre = all(r, "pre").map((n) => textOf(n));
  expect(pre[0]).toBe("ls");
});

test("PermCard renders through the shared card and keeps the root hooks", () => {
  const r = mount(<PermCard row={row()} onDecide={noop} />);
  const root = r.toJSON() as Json;
  const cls = String((root.props as Props).className).split(" ");
  expect(cls).toEqual(expect.arrayContaining(["gate-card", "turn", "perm"]));
  expect((root.props as Props)["data-perm-id"]).toBe("req-1");
  const link = all(r, "button").find((b) => textOf(b) === "Allow, and let Claude decide from here");
  expect(String((link?.props as Props).className)).toContain("is-link");
});

test("PermCard draws no pill for a severity it does not know", () => {
  const r = mount(
    <PermCard
      row={row({ severity: "critical" as never, risk_summary: "Odd.", risk_state: "ready" })}
      onDecide={noop}
    />,
  );
  expect(withClass(r, "gate-pill")).toHaveLength(0);
});

test("PermCard escalation carries the mode; Deny carries neither", async () => {
  // One card per verdict: a card that has sent its answer stays disabled, which
  // is the point — the subprocess has already been told.
  const sent: unknown[] = [];
  const onDecide = async (...args: unknown[]) => {
    sent.push(args);
  };
  const bash = () => row({ tool: "Bash", input: { command: "ls" } });
  const a = mount(<PermCard row={bash()} onDecide={onDecide} />);
  press(a, "Allow, and let Claude decide from here");
  await act(async () => {});
  const b = mount(<PermCard row={bash()} onDecide={onDecide} />);
  press(b, "Deny");
  await act(async () => {});
  expect(sent).toEqual([
    ["req-1", "allow", "once", "auto"],
    ["req-1", "deny", "once", undefined],
  ]);
});

test("PermCard puts the buttons back when the send fails — the run is still blocked", async () => {
  // THE REAL FAILURE SHAPE, and it is not a rejection: `decidePermission`
  // resolves either way, and the controller writes the reason onto the ROW
  // (run-controller `failSend`, T:13996-14002). A card that only watched its own
  // `catch` sat at "sending…" with every button disabled for good.
  const r = mount(
    <PermCard row={row({ tool: "Read", input: { file_path: "/a" } })} onDecide={noop} />,
  );
  press(r, "Approve");
  await act(async () => {});
  expect(textOf(withClass(r, "gate-status")[0])).toBe("sending…");
  act(() => {
    r.update(
      <PermCard
        row={row({
          tool: "Read",
          input: { file_path: "/a" },
          sendError: "Could not send that: bridge is gone",
        })}
        onDecide={noop}
      />,
    );
  });
  expect(textOf(withClass(r, "gate-status")[0])).toBe("Could not send that: bridge is gone");
  expect(all(r, "button").every((b) => !(b.props as Props).disabled)).toBe(true);
});

test("a rejecting onDecide is still handled — a direct caller is not the controller", async () => {
  const r = mount(
    <PermCard
      row={row({ tool: "Read", input: { file_path: "/a" } })}
      onDecide={async () => {
        throw new Error("bridge is gone");
      }}
    />,
  );
  press(r, "Approve");
  await act(async () => {});
  expect(textOf(withClass(r, "gate-status")[0])).toBe("Could not send that: bridge is gone");
  expect(all(r, "button").every((b) => !(b.props as Props).disabled)).toBe(true);
});

test("QuestionCard and PlanCard read the row's sendError too", () => {
  const failed = "Could not send that: the reply has already ended.";
  const q = mount(
    <QuestionCard
      row={row({ tool: "AskUserQuestion", input: oneQ, sendError: failed })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  expect(textOf(withClass(q, "perm-status")[0])).toBe(failed);
  expect(all(q, "button").every((b) => !(b.props as Props).disabled)).toBe(true);
  const p = mount(
    <PlanCard
      row={row({ tool: "ExitPlanMode", input: { plan: "do it" }, sendError: failed })}
      onDecide={noop}
    />,
  );
  expect(textOf(withClass(p, "perm-status")[0])).toBe(failed);
  expect(all(p, "button").every((b) => !(b.props as Props).disabled)).toBe(true);
});

test("PermCard disables every button while the answer is in flight", () => {
  let release = () => {};
  const r = mount(
    <PermCard
      row={row()}
      onDecide={() =>
        new Promise<void>((ok) => {
          release = ok;
        })
      }
    />,
  );
  press(r, "Approve");
  expect(all(r, "button").every((b) => (b.props as Props).disabled === true)).toBe(true);
  expect(textOf(withClass(r, "gate-status")[0])).toBe("sending…");
  release();
});

test("a resolved PermCard is a receipt: past tense, no controls, the landed verdict", () => {
  const cases: Array<[Partial<PermissionRow>, string]> = [
    [{ decision: "allow" }, "✓ Allowed"],
    [{ decision: "allow", scope: "session" }, "✓ Allowed — not asking again for Edit in this chat"],
    [{ decision: "allow", scope: "exact" }, "✓ Allowed — this exact command, for the rest of this chat"],
    [{ decision: "allow", mode: "auto" }, "✓ Allowed — approvals set to “Auto”"],
    [{ decision: "expired" }, "◦ Unanswered — the reply ended before you decided"],
    [{ decision: "deny", reason: "abandoned" }, "◦ Unanswered — the run moved on before you decided"],
    [{ decision: "deny", reason: "timeout" }, "◦ Unanswered — timed out before you decided"],
    // Stop pressed while it was open (D1583): not a refusal the reader made.
    [{ decision: "deny", reason: "cancelled" }, "◦ Stopped before you decided"],
    [{ decision: "deny" }, "✗ Denied"],
  ];
  for (const [over, said] of cases) {
    const r = mount(<PermCard row={row(over)} onDecide={noop} />);
    expect(labels(r)).toEqual([]);
    expect(textOf(withClass(r, "gate-head")[0])).toBe("Claude wanted to use Edit");
    expect(textOf(withClass(r, "gate-status")[0])).toBe(said);
  }
});

test("a timed-out question and plan read as unanswered, not refused", () => {
  const q = mount(
    <QuestionCard row={row({ tool: "AskUserQuestion", input: oneQ, decision: "deny", reason: "timeout" })} onAnswer={noop} onDismiss={() => {}} />,
  );
  expect(textOf(withClass(q, "perm-status")[0])).toBe("◦ Unanswered — timed out before you answered");
  const p = mount(
    <PlanCard row={row({ tool: PLAN, input: { plan: "# p" }, decision: "deny", reason: "timeout" })} onDecide={noop} />,
  );
  expect(textOf(withClass(p, "perm-status")[0])).toBe("◦ Unanswered — timed out before you decided");
});

test("a question and plan open when Stop was pressed read as stopped, not refused (D1583)", () => {
  const q = mount(
    <QuestionCard row={row({ tool: "AskUserQuestion", input: oneQ, decision: "deny", reason: "cancelled" })} onAnswer={noop} onDismiss={() => {}} />,
  );
  expect(textOf(withClass(q, "perm-status")[0])).toBe("◦ Stopped before you answered");
  const p = mount(
    <PlanCard row={row({ tool: PLAN, input: { plan: "# p" }, decision: "deny", reason: "cancelled" })} onDecide={noop} />,
  );
  expect(textOf(withClass(p, "perm-status")[0])).toBe("◦ Stopped before you decided");
});

test("a held answer latches the card, from the click AND from the server", () => {
  // THE PROJECT QUEUE. The reader decided; the folder was busy with another
  // task, so the answer is stored and goes in the moment that run ends. From the
  // reader's side the decision is MADE — buttons gone, first-writer-wins — but
  // there is no verdict yet, so "✓ Allowed" would be a claim about something the
  // tool has not seen.
  const clicked = mount(
    <PermCard row={row({ decision: "allow", queuedAhead: "TASK-041" })} onDecide={noop} />,
  );
  expect(labels(clicked)).toEqual([]);
  expect(textOf(withClass(clicked, "gate-status")[0])).toBe(
    "◷ Answer queued — runs next after TASK-041",
  );

  // AND AFTER A RELOAD, which is the case the click's own annotation cannot
  // cover: the rebuilt card has no `decision` of its own and came back with LIVE
  // BUTTONS over an answer already stored — buttons a second reader would press.
  // `held` rides on the poll's row, so the server is what says so here.
  const restored = mount(<PermCard row={row({ held: true })} onDecide={noop} />);
  expect(labels(restored)).toEqual([]);
  expect(textOf(withClass(restored, "gate-head")[0])).toBe("Claude wanted to use Edit");
  expect(textOf(withClass(restored, "gate-status")[0])).toBe(
    "◷ Answer queued — runs next in this folder",
  );
});

// ── QuestionCard ──────────────────────────────────────────────────────────
const ASK = "AskUserQuestion";
const oneQ = {
  questions: [
    {
      question: "Which one?",
      options: [
        { label: "First", description: "the first" },
        { label: "Second" },
      ],
    },
  ],
};

test("a one-shot question answers on the click, with no submit button", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: oneQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  expect(labels(r)).toEqual(["Firstthe first", "Second", "Other…Answer in your own words"]);
  press(r, "Second");
  await act(async () => {});
  expect(sent).toEqual([["req-1", { "Which one?": ["Second"] }, undefined]]);
});

test("the Other row swaps in place, and Enter sends the typed text as `custom`", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: oneQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  press(r, "Other…Answer in your own words");
  const field = withClass(r, "qtype")[0];
  expect(field).toBeDefined();
  act(() => {
    (field.props as Props).onChange(
      fakeEvent({ target: { value: "neither, actually" }, currentTarget: fakeField("neither, actually") }),
    );
  });
  const typed = withClass(r, "qtype")[0];
  // A blank box does nothing at all: an empty answer would reach the model as a
  // question the user "answered" with silence.
  act(() => {
    (typed.props as Props).onKeyDown(fakeEvent({ key: "Enter", shiftKey: false }));
  });
  await act(async () => {});
  expect(sent).toEqual([
    [
      "req-1",
      { "Which one?": ["neither, actually"] },
      { "Which one?": "neither, actually" },
    ],
  ]);
});

test("an empty Other box sends nothing on Enter, and Esc gives the options back", () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: oneQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  press(r, "Other…Answer in your own words");
  act(() => {
    (withClass(r, "qtype")[0].props as Props).onKeyDown(fakeEvent({ key: "Enter" }));
  });
  expect(sent).toEqual([]);
  act(() => {
    (withClass(r, "qtype")[0].props as Props).onKeyDown(fakeEvent({ key: "Escape" }));
  });
  expect(withClass(r, "qtype")).toHaveLength(0);
  expect(labels(r)).toContain("Other…Answer in your own words");
});

const twoQ = {
  questions: [
    { question: "A?", options: [{ label: "a1" }, { label: "a2" }], multiSelect: true },
    { question: "B?", options: [{ label: "b1" }] },
  ],
};

test("a multi-question card is TABS, one question per tab, no stacking (#20)", () => {
  const r = mount(
    <QuestionCard row={row({ tool: ASK, input: twoQ })} onAnswer={async () => {}} onDismiss={() => {}} />,
  );
  // One tab per question, labelled from the question text (tabTitle).
  const tabs = withClass(r, "qtab");
  expect(tabs.map((t) => textOf(t))).toEqual(["A?", "B?"]);
  // …and exactly ONE question's options on screen: the whole point is that the
  // card is as tall as its longest question, not the sum of all of them.
  expect(withClass(r, "qtext").map((q) => textOf(q))).toEqual(["A?"]);
  // Both tabs still need an answer, so neither is marked done.
  expect(tabs.filter((t) => String(t.props.className).includes("is-done"))).toHaveLength(0);
});

test("a single question is NOT tabbed: a one-tab bar is a label pretending to be a control", () => {
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: { questions: [twoQ.questions[0]] } })}
      onAnswer={async () => {}}
      onDismiss={() => {}}
    />,
  );
  expect(withClass(r, "qtab")).toHaveLength(0);
});

/** Which tab the card is on. Read off the tab bar, not off the panels: base-ui
 *  keeps a visited panel mounted (hidden) rather than unmounting it, so counting
 *  `.qtext` nodes says which questions have been LOOKED at, not which one is on
 *  screen. */
function activeTab(r: ReturnType<typeof create>): number {
  const tabs = withClass(r, "qtab");
  return tabs.findIndex(
    (t) => (t.props as Props)["data-selected"] !== undefined || (t.props as Props)["aria-selected"] === true,
  );
}

test("a multi-question card walks the reader through it: Next, then Send (R2-5)", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: twoQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  const primary = () =>
    all(r, "button").find((b) => textOf(b) === "Next" || textOf(b) === "Send answer") ?? null;
  // NEXT, not Send: there is another question after this one, and the control
  // that finishes the card must not appear until finishing is what it does.
  expect(textOf(primary())).toBe("Next");
  // …and off until THIS question has been dealt with.
  expect(primary()?.props.disabled).toBe(true);
  expect(textOf(withClass(r, "qsend-left")[0])).toBe("0 of 2 done");

  // Answer the first tab (multiSelect → a checkbox).
  act(() => {
    instances(r, Checkbox)[0].props.onCheckedChange(true);
  });
  expect(textOf(primary())).toBe("Next");
  expect(primary()?.props.disabled).toBe(false);
  expect(textOf(withClass(r, "qsend-left")[0])).toBe("1 of 2 done");
  // The answered tab is marked, so the bar says where the card has got to.
  expect(String(withClass(r, "qtab")[0].props.className)).toContain("is-done");

  // Next ADVANCES rather than sending — nothing has gone to the model yet.
  press(r, "Next");
  expect(sent).toEqual([]);
  expect(activeTab(r)).toBe(1);
  // The last tab, so the primary is Send even before this question is answered.
  expect(textOf(primary())).toBe("Send answer");

  act(() => {
    instances(r, RadioGroup)[0].props.onValueChange("0");
  });
  expect(primary()?.props.disabled).toBe(false);
  expect(withClass(r, "qsend-left")).toHaveLength(0);

  press(r, "Send answer");
  await act(async () => {});
  expect(sent).toEqual([["req-1", { "A?": ["a1"], "B?": ["b1"] }, {}]]);
});

test("a multi-select answer goes in OPTION order, whatever order the boxes were ticked in", async () => {
  // The server matches a multi-select answer as the ", "-join of the labels in
  // the order the question lists them, and refuses anything else as "could not
  // be matched to the question that was asked".
  const sent: unknown[] = [];
  const input = {
    questions: [
      { question: "Which?", options: [{ label: "x" }, { label: "y" }, { label: "z" }], multiSelect: true },
    ],
  };
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  act(() => {
    instances(r, Checkbox)[2].props.onCheckedChange(true);
  });
  act(() => {
    instances(r, Checkbox)[0].props.onCheckedChange(true);
  });
  press(r, "Send answer");
  await act(async () => {});
  expect(sent).toEqual([["req-1", { "Which?": ["x", "z"] }, {}]]);
});

test("leaving and coming back keeps the answers so far and the open question", () => {
  const card = () => (
    <QuestionCard row={row({ tool: ASK, input: twoQ })} onAnswer={async () => {}} onDismiss={() => {}} />
  );
  const first = mount(card());
  act(() => {
    instances(first, Checkbox)[0].props.onCheckedChange(true);
  });
  press(first, "Next");
  expect(activeTab(first)).toBe(1);
  // Walking to another task unmounts the chat.
  act(() => first.unmount());
  mounted.splice(mounted.indexOf(first), 1);

  const back = mount(card());
  expect(activeTab(back)).toBe(1);
  expect(String(withClass(back, "qtab")[0].props.className)).toContain("is-done");
  expect(textOf(withClass(back, "qsend-left")[0])).toBe("1 of 2 done");
});

test("an answered card drops its draft: the same request asked again starts clean", () => {
  const ask = (decision: PermissionRow["decision"]) => (
    <QuestionCard row={row({ tool: ASK, input: twoQ, decision })} onAnswer={async () => {}} onDismiss={() => {}} />
  );
  const first = mount(ask(""));
  act(() => {
    instances(first, Checkbox)[0].props.onCheckedChange(true);
  });
  act(() => first.update(ask("allow")));
  act(() => first.unmount());
  mounted.splice(mounted.indexOf(first), 1);

  const again = mount(ask(""));
  expect(textOf(withClass(again, "qsend-left")[0])).toBe("0 of 2 done");
});

test("a HELD answer keeps its draft: a dropped queued answer brings the picks back", () => {
  const ask = (over: Partial<PermissionRow>) => (
    <QuestionCard row={row({ tool: ASK, input: twoQ, ...over })} onAnswer={async () => {}} onDismiss={() => {}} />
  );
  const first = mount(ask({}));
  act(() => {
    instances(first, Checkbox)[0].props.onCheckedChange(true);
  });
  // A queued click sets `decision` and `queuedAhead` together (resolveLocally).
  act(() => first.update(ask({ decision: "allow", queuedAhead: "another task" })));
  act(() => first.unmount());
  mounted.splice(mounted.indexOf(first), 1);

  const again = mount(ask({}));
  expect(textOf(withClass(again, "qsend-left")[0])).toBe("1 of 2 done");
});

/** A keydown as the card root's capture handler sees it, from a focused tick. */
function arrow(key: string, spy: { stopped: boolean; prevented: boolean }): Props {
  return fakeEvent({
    key,
    target: { tagName: "BUTTON", closest: () => null },
    nativeEvent: { isComposing: false },
    preventDefault() {
      spy.prevented = true;
    },
    stopPropagation() {
      spy.stopped = true;
    },
  });
}

function cardRoot(r: ReturnType<typeof create>): Props {
  return withClass(r, "ask")[0].props as Props;
}

test("arrow keys on the card are the card's: ←/→ walk the questions and nothing leaks to the task list", () => {
  const r = mount(
    <QuestionCard row={row({ tool: ASK, input: twoQ })} onAnswer={async () => {}} onDismiss={() => {}} />,
  );
  const right = { stopped: false, prevented: false };
  act(() => cardRoot(r).onKeyDownCapture(arrow("ArrowRight", right)));
  expect(activeTab(r)).toBe(1);
  expect(right).toEqual({ stopped: true, prevented: true });
  // The last question is an end, not a wrap.
  act(() => cardRoot(r).onKeyDownCapture(arrow("ArrowRight", { stopped: false, prevented: false })));
  expect(activeTab(r)).toBe(1);
  act(() => cardRoot(r).onKeyDownCapture(arrow("ArrowLeft", { stopped: false, prevented: false })));
  expect(activeTab(r)).toBe(0);
  // ↑/↓ are taken too — they used to open the previous/next TASK.
  const down = { stopped: false, prevented: false };
  act(() => cardRoot(r).onKeyDownCapture(arrow("ArrowDown", down)));
  expect(down).toEqual({ stopped: true, prevented: true });
});

test("a typed answer keeps its own arrow keys, and an answered card claims none", () => {
  const live = mount(
    <QuestionCard row={row({ tool: ASK, input: twoQ })} onAnswer={async () => {}} onDismiss={() => {}} />,
  );
  const inField = { stopped: false, prevented: false };
  act(() =>
    cardRoot(live).onKeyDownCapture(
      fakeEvent({
        ...arrow("ArrowDown", inField),
        target: { tagName: "TEXTAREA", selectionStart: 0, selectionEnd: 0, closest: () => null },
      }),
    ),
  );
  expect(inField).toEqual({ stopped: false, prevented: false });
  expect(cardRoot(live)["data-q-live"]).toBe("");

  const done = mount(
    <QuestionCard
      row={row({ tool: ASK, input: twoQ, decision: "allow" })}
      onAnswer={async () => {}}
      onDismiss={() => {}}
    />,
  );
  expect(cardRoot(done)["data-q-live"]).toBeUndefined();
  const spent = { stopped: false, prevented: false };
  act(() => cardRoot(done).onKeyDownCapture(arrow("ArrowDown", spent)));
  expect(spent).toEqual({ stopped: false, prevented: false });
});

test("Skip sends NO key for that question, and moves on (R2-5)", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: twoQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  // Skip the first question: the card advances to the second, and the tab it
  // left wears the skipped mark rather than the answered one.
  press(r, "Skip");
  expect(activeTab(r)).toBe(1);
  const first = String(withClass(r, "qtab")[0].props.className);
  expect(first).toContain("is-skipped");
  expect(first).not.toContain("is-done");
  expect(textOf(withClass(r, "qsend-left")[0])).toBe("1 of 2 done");

  act(() => {
    instances(r, RadioGroup)[0].props.onValueChange("0");
  });
  press(r, "Send answer");
  await act(async () => {});
  // "A?" is ABSENT, not empty and not a placeholder: agent.py reads an omitted
  // question as unanswered, which is exactly what Skip said.
  expect(sent).toEqual([["req-1", { "B?": ["b1"] }, {}]]);
});

test("skipping EVERY question is not an answer — it would come back as a deny", () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: twoQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  press(r, "Skip");
  press(r, "Skip");
  press(r, "Send answer");
  expect(sent).toEqual([]);
  expect(textOf(withClass(r, "perm-status")[0])).toBe(
    "Answer at least one question before sending.",
  );
});

test("an open, empty Other box is a different mistake from an untouched question", () => {
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: { questions: [twoQ.questions[0]] } })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  // The LAST tick is the Other row — it is always the final option.
  const boxes = instances(r, Checkbox);
  act(() => {
    boxes[boxes.length - 1].props.onCheckedChange(true);
  });
  press(r, "Send answer");
  expect(textOf(withClass(r, "perm-status")[0])).toBe(
    "Type your own answer, or pick one of the options.",
  );
});

test("a payload nothing can answer offers Dismiss and shows what arrived", () => {
  const dismissed: string[] = [];
  const input = { questions: [{ question: "A?", options: [] }] };
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input })}
      onAnswer={noop}
      onDismiss={(id) => dismissed.push(id)}
    />,
  );
  // The 8-line dump collapses behind its own disclosure (CollapsiblePre); the
  // only ANSWERING control is Dismiss.
  expect(labels(r)).toEqual(["Show full input (2 more lines)", "Dismiss"]);
  expect(textOf(withClass(r, "perm-sub")[0])).toContain("did not arrive in a shape");
  expect(textOf(all(r, "pre")[0])).toBe(JSON.stringify(input, null, 2));
  press(r, "Dismiss");
  expect(dismissed).toEqual(["req-1"]);
});

test("a held QUESTION latches the card too, from the click AND from the server", () => {
  // THE SAME DOOR, THE SAME SENTENCE. `answerQuestion` goes through the
  // controller's one `decide`, so under the flag a question answered while the
  // folder is busy is HELD exactly as an approval is — and this card read
  // `row.decision` alone, so it printed the ordinary "✓ Answered" over a choice
  // the model has not been told (browser QA round 2, 2026-09-12).
  const clicked = mount(
    <QuestionCard
      row={row({
        tool: ASK,
        input: oneQ,
        decision: "allow",
        answers: { "Which one?": "Second" },
        queuedAhead: "TASK-041",
      })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  expect(labels(clicked)).toEqual([]);
  expect(textOf(withClass(clicked, "perm-status")[0])).toBe(
    "◷ Answer queued — runs next after TASK-041",
  );
  // The choice this reader made is still shown under its question: the answer
  // exists, it is simply not delivered.
  expect(textOf(withClass(clicked, "qanswer")[0])).toBe("✓Second");

  // AND AFTER A RELOAD — the case QA hit: the rebuilt card has no `decision`, so
  // it came back ASKING, with every option clickable, over an answer already
  // stored in `held_answers.json`. `held` rides on the poll's row.
  const restored = mount(
    <QuestionCard row={row({ tool: ASK, input: oneQ, held: true })} onAnswer={noop} onDismiss={() => {}} />,
  );
  expect(labels(restored)).toEqual([]);
  expect(textOf(withClass(restored, "perm-head")[0])).toBe("Claude asked you");
  expect(textOf(withClass(restored, "perm-status")[0])).toBe(
    "◷ Answer queued — runs next in this folder",
  );
  // …and it does NOT print "◦ Skipped" under the question: a server-latched card
  // knows an answer was made and not what it was (`answers` rides on the click),
  // and "skipped" is a different answer.
  expect(withClass(restored, "qanswer")).toEqual([]);
});

test("a held PLAN says so rather than claiming the work has started", () => {
  // `decidePlan` goes through the same `decide`, so the same latch: "✓ Plan
  // approved" over a decision the CLI has not seen would say the work began.
  const clicked = mount(
    <PlanCard row={row({ tool: "ExitPlanMode", input: { plan: "do it" }, decision: "allow", queuedAhead: "TASK-041" })} onDecide={noop} />,
  );
  expect(labels(clicked)).toEqual([]);
  expect(textOf(withClass(clicked, "perm-status")[0])).toBe(
    "◷ Answer queued — runs next after TASK-041",
  );
  const restored = mount(
    <PlanCard row={row({ tool: "ExitPlanMode", input: { plan: "do it" }, held: true })} onDecide={noop} />,
  );
  expect(labels(restored)).toEqual([]);
  expect(textOf(withClass(restored, "perm-status")[0])).toBe(
    "◷ Answer queued — runs next in this folder",
  );
});

test("a DELIVERED verdict outranks a stale `held` marker, on all three cards", () => {
  // ROUND-3 REVIEW. `held` rides on the poll's row and is written for any
  // request that still has an entry in `held_answers.json` — a store the queue
  // clears on its own clock. So the poll that finally carries the decision the
  // tool ACTED ON can carry `held: true` beside it, and the shared latch, asked
  // first by all three cards, then printed "◷ Answer queued" over an answer
  // that has already run. The verdict is the newer fact and wins.
  const allowed = mount(
    <PermCard row={row({ decision: "allow", held: true })} onDecide={noop} />,
  );
  expect(labels(allowed)).toEqual([]);
  expect(textOf(withClass(allowed, "gate-status")[0])).toBe("✓ Allowed");

  const denied = mount(<PermCard row={row({ decision: "deny", held: true })} onDecide={noop} />);
  expect(textOf(withClass(denied, "gate-status")[0])).toBe("✗ Denied");

  const answered = mount(
    <QuestionCard
      row={row({
        tool: ASK,
        input: oneQ,
        decision: "allow",
        answers: { "Which one?": "Second" },
        held: true,
      })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  expect(textOf(withClass(answered, "perm-status")[0])).toBe("✓ Answered");
  // …with the choice under the question it answers, as any delivered answer is.
  expect(withClass(answered, "qanswer").map((a) => textOf(a))).toEqual(["✓Second"]);

  const approved = mount(
    <PlanCard
      row={row({ tool: "ExitPlanMode", input: { plan: "do it" }, decision: "allow", held: true })}
      onDecide={noop}
    />,
  );
  expect(textOf(withClass(approved, "perm-status")[0])).toBe("✓ Plan approved");

  // AND THE CLICK'S OWN ANNOTATION IS NOT THAT FACT. `queuedAhead` is stamped
  // by the same write as the decision beside it (`resolveLocally`), so that
  // decision is the READER'S, not the tool's — the card must still say queued.
  const clicked = mount(
    <PermCard row={row({ decision: "allow", queuedAhead: "TASK-041" })} onDecide={noop} />,
  );
  expect(textOf(withClass(clicked, "gate-status")[0])).toBe(
    "◷ Answer queued — runs next after TASK-041",
  );
});

test("a resolved question shows the choice under the question it answers (R2-6)", () => {
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: oneQ, decision: "allow", answers: { "Which one?": "First" } })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  expect(textOf(withClass(r, "perm-head")[0])).toBe("Claude asked you");
  expect(withClass(r, "qanswer").map((a) => textOf(a))).toEqual(["✓First"]);
  // The joined line is GONE: it named three answers and none of the questions.
  expect(textOf(withClass(r, "perm-status")[0])).toBe("✓ Answered");
});

test("a resolved multi-question card pairs every question with its own answer, skips included (R2-6)", () => {
  const r = mount(
    <QuestionCard
      row={row({
        tool: ASK,
        input: twoQ,
        decision: "allow",
        // "B?" was skipped, so the wire carries no key for it.
        answers: { "A?": "a1" },
      })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  // Every question is on screen — a resolved card is not tabbed — each with its
  // own outcome directly beneath it.
  expect(withClass(r, "qtext").map((q) => textOf(q))).toEqual(["A?", "B?"]);
  expect(withClass(r, "qanswer").map((a) => textOf(a))).toEqual(["✓a1", "◦Skipped"]);
  expect(String(withClass(r, "qanswer")[1].props.className)).toContain("is-skipped");
});

// ── PlanCard ──────────────────────────────────────────────────────────────
const PLAN = "ExitPlanMode";

test("Approve plan sends a plain allow, and the picker's mode only when switchable", async () => {
  const sent: unknown[] = [];
  const onDecide = async (...args: unknown[]) => {
    sent.push(args);
  };
  const r1 = mount(
    <PlanCard row={row({ tool: PLAN, input: { plan: "# do it" } })} pickerMode="plan" onDecide={onDecide} />,
  );
  press(r1, "Approve plan");
  await act(async () => {});
  const r2 = mount(
    <PlanCard
      row={row({ tool: PLAN, input: { plan: "# do it" } })}
      pickerMode="acceptEdits"
      onDecide={onDecide}
    />,
  );
  press(r2, "Approve plan");
  await act(async () => {});
  expect(sent).toEqual([
    ["req-1", "allow", undefined, undefined],
    ["req-1", "allow", "acceptEdits", undefined],
  ]);
});

test("Keep planning carries the note and never a mode", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <PlanCard
      row={row({ tool: PLAN, input: { plan: "# do it" } })}
      onDecide={async (...args) => {
        sent.push(args);
      }}
    />,
  );
  const note = withClass(r, "plan-note")[0];
  expect(note.props.maxLength).toBe(2000);
  act(() => {
    (note.props as Props).onChange(fakeEvent({ target: { value: "smaller steps" } }));
  });
  press(r, "Keep planning");
  await act(async () => {});
  expect(sent).toEqual([["req-1", "deny", undefined, "smaller steps"]]);
});

test("a resolved plan reads as a conversation, not a refusal", () => {
  const cases: Array<[PermissionRow["decision"], string]> = [
    ["allow", "✓ Plan approved"],
    ["deny", "◦ Sent back for revision"],
    ["expired", "◦ Unanswered — the reply ended before you decided"],
  ];
  for (const [decision, said] of cases) {
    const r = mount(
      <PlanCard row={row({ tool: PLAN, input: { plan: "# p" }, decision })} onDecide={noop} />,
    );
    expect(labels(r)).toEqual([]);
    expect(withClass(r, "plan-note")).toHaveLength(0);
    expect(textOf(withClass(r, "perm-head")[0])).toBe("Claude had a plan");
    expect(textOf(withClass(r, "perm-status")[0])).toBe(said);
  }
});

test("a plan with no usable plan string dumps it rather than implying one was read", () => {
  const r = mount(<PlanCard row={row({ tool: PLAN, input: { plan: 7 } })} onDecide={noop} />);
  expect(withClass(r, "plan-body")).toHaveLength(0);
  expect(textOf(all(r, "pre")[0])).toBe(JSON.stringify({ plan: 7 }, null, 2));
});

// QA round 3a, defect 3: `{"planFilePath": "/Users/…/plans/make-a-3-step-….md"}`
// was rendered verbatim inside the card, on the first render and on every "Keep
// planning" revision. The disclosure dump is for input the model CHOSE and the
// user is being asked to approve; the CLI's own scratch path is neither, and an
// absolute internal path dumped as raw JSON is an id in the UI.
//
// D890 code review, finding 4: the path is no longer invisible either — it
// still says something worth telling the reader (the plan was saved
// somewhere real), so it gets its own quiet "Saved to <path>" line instead of
// vanishing outright or riding along in the JSON dump.
test("the plan card never dumps the CLI's own planFilePath, but shows a quiet Saved-to line", () => {
  const r = mount(
    <PlanCard
      row={row({
        tool: PLAN,
        input: {
          plan: "## Steps\n1. one\n2. two\n3. three",
          planFilePath: "/Users/someone/.claude/plans/make-a-3-step-plan-abc.md",
        },
      })}
      onDecide={noop}
    />,
  );
  expect(all(r, "pre")).toHaveLength(0);
  expect(textOf(r.toJSON() as Json)).not.toContain("planFilePath");
  expect(textOf(withClass(r, "plan-saved-path")[0])).toBe(
    "Saved to /Users/someone/.claude/plans/make-a-3-step-plan-abc.md",
  );
  // The plan itself still renders, and the card still offers both verdicts.
  expect(withClass(r, "plan-body")).toHaveLength(1);
  expect(labels(r)).toContain("Approve plan");
});

test("planFilePath is covered in the dump even when the plan itself is unusable, but still gets its Saved-to line", () => {
  // The plan falls into the dump (the card must not imply one was read); the
  // path still does not join it — it renders as its own line instead.
  const r = mount(
    <PlanCard
      row={row({ tool: PLAN, input: { plan: 7, planFilePath: "/tmp/p.md" } })}
      onDecide={noop}
    />,
  );
  expect(withClass(r, "plan-body")).toHaveLength(0);
  expect(textOf(all(r, "pre")[0])).toBe(JSON.stringify({ plan: 7 }, null, 2));
  expect(textOf(withClass(r, "plan-saved-path")[0])).toBe("Saved to /tmp/p.md");
});

test("a plan with no planFilePath renders no Saved-to line at all", () => {
  const r = mount(<PlanCard row={row({ tool: PLAN, input: { plan: "# p" } })} onDecide={noop} />);
  expect(withClass(r, "plan-saved-path")).toHaveLength(0);
});

// `planFilePath` is the ONE key this rule covers — an unrelated key the model
// added is still nobody's business to hide, and still lands in the dump.
test("an unrelated unknown input key still falls into the dump beside a usable plan", () => {
  const r = mount(
    <PlanCard
      row={row({
        tool: PLAN,
        input: { plan: "# p", planFilePath: "/tmp/p.md", someNewFlag: true },
      })}
      onDecide={noop}
    />,
  );
  expect(textOf(all(r, "pre")[0])).toBe(JSON.stringify({ someNewFlag: true }, null, 2));
  expect(textOf(withClass(r, "plan-saved-path")[0])).toBe("Saved to /tmp/p.md");
});

// QA round 3a, defect 4: `.qopt` is a flex row whose ONE child is `.qbody`
// (`flex: 1; min-width: 0`). A textarea hoisted out to be `.qbody`'s sibling
// becomes a second flex item whose `width: 100%` flex-base crushes the label
// column to min-content, and the caption then wrapped one character per line
// beside the box. This pins the STRUCTURE T builds (T:14346-14351): label,
// caption and field all inside the one column.
test("the open Other row keeps its caption and field in a single .qbody column", () => {
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: oneQ })}
      onAnswer={noop}
      onDismiss={() => {}}
    />,
  );
  press(r, "Other…Answer in your own words");
  const open = withClass(r, "qother")[0];
  expect(String((open.props as Props).className)).toContain("typing");
  // Exactly ONE flex item in the row, and it owns everything.
  const children = (open.children ?? []).filter((k) => typeof k !== "string") as Json[];
  // The badge (the row's number / pencil, owner E2E R1 2026-09-10) then ONE
  // body column — never the field as a third sibling.
  expect(children).toHaveLength(2);
  expect(String((children[0]!.props as Props).className)).toBe("qnum");
  const body = children[1]!;
  expect(String((body.props as Props).className)).toBe("qbody");
  // The caption is inside it, beside the label and the field — not a sibling of
  // the textarea in the flex row.
  const inBody: string[] = [];
  walk(body, (n) => {
    const cls = String((n.props as Props)?.className ?? "");
    if (cls === "lbl" || cls === "desc" || cls === "qtype") inBody.push(cls);
  });
  expect(inBody).toEqual(["lbl", "desc", "qtype"]);
  expect(textOf(body)).toContain("Answer in your own words");
  // And the field is reachable exactly once, from inside the column.
  expect(withClass(r, "qtype")).toHaveLength(1);
});

test("a tab's label is the header when there is one, else the question, cut at a word", () => {
  expect(tabTitle({ question: "Which one?", options: [] })).toBe("Which one?");
  // A header is what a header IS: the model's own short name for the question.
  expect(tabTitle({ question: "Which one?", header: "Scope", options: [] })).toBe("Scope");
  // Long questions are cut on a space, never mid-word, and always marked.
  expect(tabTitle({ question: "Should we delete the old migration files?", options: [] })).toBe(
    "Should we delete the…",
  );
  // No header and no question is still a tab the user can click.
  expect(tabTitle({ question: "", options: [] })).toBe("Question");
});

// ── OpenCanvasCard (D1471) ────────────────────────────────────────────────
const askRow = (over: Partial<PermissionRow> = {}) =>
  row({ id: "ask-1", tool: "OpenCanvas", input: { env: "prod", name: "demo" }, ...over });

test("the open-canvas ask: Open allows, then goes to the canvas page", async () => {
  const sent: unknown[] = [];
  const went: string[] = [];
  const r = mount(
    <OpenCanvasCard
      row={askRow()}
      onDecide={async (...args) => {
        sent.push(args);
      }}
      navigate={(url) => went.push(url)}
    />,
  );
  expect(textOf(withClass(r, "gate-head")[0])).toBe("Claude wants to open demo to take a screenshot");
  expect(labels(r)).toEqual(["Open", "Not now"]);
  press(r, "Open");
  await act(async () => {});
  expect(sent).toEqual([["ask-1", "allow", "once"]]);
  expect(went).toEqual(["/canvases/prod/demo"]);
});

test("the open-canvas ask: Not now denies and goes nowhere", async () => {
  const sent: unknown[] = [];
  const went: string[] = [];
  const r = mount(
    <OpenCanvasCard
      row={askRow()}
      onDecide={async (...args) => {
        sent.push(args);
      }}
      navigate={(url) => went.push(url)}
    />,
  );
  press(r, "Not now");
  await act(async () => {});
  expect(sent).toEqual([["ask-1", "deny", "once"]]);
  expect(went).toEqual([]);
});

test("a resolved open-canvas ask is a receipt, and an unanswered one says so", () => {
  const opened = mount(<OpenCanvasCard row={askRow({ decision: "allow" })} onDecide={noop} />);
  expect(labels(opened)).toEqual([]);
  expect(textOf(withClass(opened, "gate-head")[0])).toBe("Claude wanted to open demo to take a screenshot");
  expect(textOf(withClass(opened, "gate-status")[0])).toBe("✓ Opened");
  const timedOut = mount(<OpenCanvasCard row={askRow({ decision: "deny", reason: "timeout" })} onDecide={noop} />);
  expect(textOf(withClass(timedOut, "gate-status")[0])).toContain("Unanswered");
  const declined = mount(<OpenCanvasCard row={askRow({ decision: "deny" })} onDecide={noop} />);
  expect(textOf(withClass(declined, "gate-status")[0])).toContain("Not now");
});

test("an open-canvas ask that Stop ended or the queue holds says so, not Not now", () => {
  const stopped = mount(<OpenCanvasCard row={askRow({ decision: "deny", reason: "cancelled" })} onDecide={noop} />);
  expect(textOf(withClass(stopped, "gate-status")[0])).toContain("Stopped");
  const held = mount(<OpenCanvasCard row={askRow({ decision: "deny", queuedAhead: "" })} onDecide={noop} />);
  expect(textOf(withClass(held, "gate-status")[0])).toContain("Answer queued");
  const restored = mount(<OpenCanvasCard row={askRow({ held: true })} onDecide={noop} />);
  expect(labels(restored)).toEqual([]);
  expect(textOf(withClass(restored, "gate-status")[0])).toContain("Answer queued");
});

test("on the phone the open-canvas ask offers only Not now", () => {
  // lan.html stamps `data-host="lan"` (isLanHost); the test shim has no <html>.
  const doc = document as unknown as { documentElement?: unknown };
  const had = doc.documentElement;
  doc.documentElement = { dataset: { host: "lan" } };
  try {
    const r = mount(<OpenCanvasCard row={askRow()} onDecide={noop} />);
    expect(labels(r)).toEqual(["Not now"]);
  } finally {
    doc.documentElement = had;
  }
});

/* ── THE COMPOSER ANSWERS THE CARD (D1583, T3 Code) ─────────────────────────
   The box under an open question edits the active question's own typed answer
   (the card's Other, in the shared draft), and its Enter is the card's primary
   button. Driven here exactly as ClaudeChat drives it: `updateQuestionDraft`
   with `withAnswerText` for a keystroke, `advanceQuestion` for Enter. */
const typeInBox = (value: string) =>
  act(() => updateQuestionDraft("req-1", 2, (d) => withAnswerText(d, d.active, value)));
const enterInBox = async () => {
  await act(async () => {
    advanceQuestion("req-1");
  });
};

test("a line typed in the composer is the active question's Other: picks give way, Enter moves on, the last Enter sends", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: twoQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  act(() => {
    instances(r, Checkbox)[0].props.onCheckedChange(true);
  });
  typeInBox("my own");
  // The card repaints from the same record: Other is open with the words, and
  // the tick the words replaced is gone (T3's custom answer stands in for the
  // whole selection).
  expect((withClass(r, "qtype")[0].props as Props).value).toBe("my own");
  expect(instances(r, Checkbox)[0].props.checked).toBe(false);
  // Enter: Next — no answer goes yet.
  await enterInBox();
  expect(sent).toEqual([]);
  expect(activeTab(r)).toBe(1);
  // A BLANK Enter on a question with nothing chosen does nothing (T3's
  // canAdvance); with an option picked it goes with that option.
  await enterInBox();
  expect(sent).toEqual([]);
  act(() => {
    instances(r, RadioGroup)[0].props.onValueChange("0");
  });
  await enterInBox();
  expect(sent).toEqual([["req-1", { "A?": ["my own"], "B?": ["b1"] }, { "A?": "my own" }]]);
});

test("a one-question card: the composer's line is sent as its typed answer, a blank one waits", async () => {
  const sent: unknown[] = [];
  const r = mount(
    <QuestionCard
      row={row({ tool: ASK, input: oneQ })}
      onAnswer={async (...args) => {
        sent.push(args);
      }}
      onDismiss={() => {}}
    />,
  );
  const n = oneQ.questions.length;
  await act(async () => {
    advanceQuestion("req-1");
  });
  expect(sent).toEqual([]);
  act(() => updateQuestionDraft("req-1", n, (d) => withAnswerText(d, d.active, "mine")));
  // The one-shot card's Other box opens on the words.
  expect((withClass(r, "qtype")[0].props as Props).value).toBe("mine");
  await act(async () => {
    advanceQuestion("req-1");
  });
  const q = oneQ.questions[0].question;
  expect(sent).toEqual([["req-1", { [q]: ["mine"] }, { [q]: "mine" }]]);
});

test("a card offers Ask when risky only from Ask every time", () => {
  const live = (mode: "prompt" | "risky" | "auto") =>
    labels(mount(<PermCard row={row()} liveMode={mode} onDecide={noop} />)).includes("Allow, and ask only when risky");
  expect(live("prompt")).toBe(true);
  expect(live("risky")).toBe(false);
  expect(live("auto")).toBe(false);
});
