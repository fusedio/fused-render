// AskUserQuestion — the model asking the USER something, parked on the same
// bridge as an approval because the CLI routes it through the prompt tool
// (T:14056-14475).
//
// What goes back is a CHOICE, not a verdict: every control sends `decide` with
// `answers`, keyed by the exact question text, whose value is the chosen
// option's own `label`. There is deliberately no plain Allow (an allow with no
// answers reaches the model as "the user did not answer"), no "allow all in this
// reply" and no mode switch — a question is one exchange.
//
// Every string on the card is model-authored and goes in as a text node, with
// ONE deliberate exception: every question also gets an "Other" row this window
// adds (D407). The typed text rides a SEPARATE `custom` record rather than
// being smuggled in as a label, so `answers` stays strictly "a string the
// request itself offered".
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@platform/shadcn/ui/button";
import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@platform/shadcn/ui/radio-group";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@platform/shadcn/ui/tabs";
import { enterIsNewline } from "@platform/lib/host";
import { cn } from "@platform/lib/utils";
import { isOverlayOpen } from "@platform/lib/ui-overlay";

import type { ChatController } from "../protocol/controller-api";
import { OTHER_MAX_H, questionModel, questionOptions } from "../protocol/summaries";
import type { PermissionRow, Question, QuestionOption } from "../protocol/types";
import { unansweredCardText, unansweredReasonOf } from "../protocol/unanswered";
import { CollapsiblePre } from "./CollapsiblePre";
import {
  clearQuestionDraft,
  registerQuestionAdvance,
  setQuestionBusy,
  useQuestionDraft,
  type QuestionDraft,
} from "./questionDrafts";
/** THE QUEUE'S LATCH, shared with the approval card rather than re-derived here
 *  (project queue, prefs `queue.enabled`). A question goes through the very same
 *  door — `answerQuestion` calls the controller's one `decide`, which posts to
 *  `/api/tasks/queue/decide` under the flag — so "the folder was busy, the
 *  answer is stored" is the same fact on both cards and has to be the same
 *  sentence and the same rule. It was neither: this card read `row.decision`
 *  alone, so a held answer painted the ordinary "✓ Answered" over a choice the
 *  model has not been told, and a reload — which has no `decision` at all — put
 *  the OPTIONS BACK, live, over a decision already waiting in the line (browser
 *  QA round 2, 2026-09-12). */
import { answerHeld, queuedAnswerText } from "./PermCard";
import { useAgent } from "./agent-context";

/** The row Claude did not write, last always: it is the answer for when none of
 *  the ones above are, and the backend matches a multi-select join in exactly
 *  this order (T:14330-14333). */
const OTHER: QuestionOption = { label: "Other…", description: "Answer in your own words" };

export interface QuestionCardProps {
  row: PermissionRow;
  onAnswer: ChatController["answerQuestion"];
  /** T:14118 — a payload nothing can answer is dismissed, which lands as a
   *  `deny` and lets the reply continue. */
  onDismiss: ChatController["dismissCard"];
}

/** T:14196-14232 `otherField`'s grow: the caret's at-end-ness is read BEFORE
 *  the height changes, because setting a height re-lays-out the textarea and
 *  drops its scrollTop to 0 — past the ceiling every keystroke scrolled the
 *  view back to the first line and the user typed blind. */
function growField(field: HTMLTextAreaElement | null): void {
  if (!field) return;
  const end = (field.value || "").length;
  const atEnd = field.selectionStart === end && field.selectionEnd === end;
  const was = field.scrollTop;
  field.style.height = "auto";
  // scrollHeight is padding-box and the height being set is border-box; without
  // the difference added back the box lands one border-width short of its own
  // content and reports a scrollbar on a single line.
  const wanted = field.scrollHeight + (field.offsetHeight - field.clientHeight);
  field.style.height = Math.min(OTHER_MAX_H, wanted) + "px";
  field.scrollTop = atEnd ? field.scrollHeight : was;
  // `nearest` is the whole point: it moves whichever ancestor is scrolling by
  // the least it can, and does nothing when the row is already fully visible,
  // so it cannot yank the transcript away from someone reading it.
  field.scrollIntoView({ block: "nearest" });
}

/** After the commit that made the row visible. A hidden textarea reports a
 *  scrollHeight of 0, so both callers have to wait for the paint; `setTimeout`
 *  is the fallback for a host with no rAF (a test runner). */
function afterPaint(fn: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(fn);
  else setTimeout(fn, 0);
}

function OptionText({ option, className }: { option: QuestionOption; className?: string }) {
  return (
    <span className={className}>
      <span className="lbl">{option.label}</span>
      {typeof option.description === "string" && option.description ? (
        <span className="desc">{option.description}</span>
      ) : null}
    </span>
  );
}

/** The editor an "Other" row opens into. A TEXTAREA, not a one-line input: an
 *  answer the model did not anticipate is the one most likely to be a sentence,
 *  and a single line scrolls it away horizontally — the user cannot read back
 *  what they are about to send. Hoisted out of the card so a keystroke does not
 *  remount it and take the caret with it. */
function OtherField({
  fieldRef,
  value,
  placeholder,
  disabled,
  onValue,
  onKeys,
}: {
  fieldRef: (el: HTMLTextAreaElement | null) => void;
  value: string;
  placeholder: string;
  disabled: boolean;
  onValue: (next: string) => void;
  onKeys: (ev: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  return (
    <textarea
      ref={fieldRef}
      className="qtype"
      rows={1}
      wrap="soft"
      placeholder={placeholder}
      disabled={disabled}
      value={value}
      onChange={(ev) => {
        onValue(ev.target.value);
        growField(ev.currentTarget);
      }}
      onKeyDown={onKeys}
      // Inside a <label> the field is interactive content, so a click on it must
      // not activate the tick — a click that silently unticked the row the user
      // is typing into would be unexplainable.
      onClick={(ev) => ev.stopPropagation()}
    />
  );
}

export function QuestionCard({ row, onAnswer, onDismiss }: QuestionCardProps) {
  const { questions, answerable, oneShot, extra } = questionModel(row.input);
  // SIZED FROM THE CURRENT ROW, not once at mount. A replayed row whose
  // `questions` array changes length (T rebuilds the card per id) left these
  // short, and `picked[i]` came back undefined for the questions past the end.
  const agent = useAgent();
  /** THE ANSWER SO FAR OUTLIVES THE CARD, AND THE COMPOSER SHARES IT
   *  (questionDrafts.ts, in memory). Walking to another task and back unmounts
   *  the chat, and every pick, typed line and skip used to go with it — the
   *  reader answered the whole card again (Akshil, 2026-11-26). Since D1583 the
   *  record is the card's state itself, not a copy: the composer under the card
   *  types the active question's own answer into it (T3 Code's
   *  `onChangeActivePendingUserInputCustomAnswer`), and the card repaints.
   *  Keyed by the request; a row with no id (a test's) keeps a key of its own. */
  const localKey = useId();
  const draftKey = row.id || "local" + localKey;
  const [draft, updateDraft] = useQuestionDraft(draftKey, questions.length);
  const { picked, otherOpen, otherText, skipped, active } = draft;
  /** One field of the record, written the way `useState`'s setter is called. */
  const field =
    <K extends "picked" | "otherOpen" | "otherText" | "skipped">(k: K) =>
    (next: QuestionDraft[K] | ((prev: QuestionDraft[K]) => QuestionDraft[K])) =>
      updateDraft((d) => ({
        ...d,
        [k]: typeof next === "function" ? (next as (p: QuestionDraft[K]) => QuestionDraft[K])(d[k]) : next,
      }));
  const setPicked = field("picked");
  const setOtherOpen = field("otherOpen");
  const setOtherText = field("otherText");
  /** SKIPPED, per question (R2-5). A question the reader has decided not to
   *  answer, which is a THIRD state — not "answered" and not "still to do" —
   *  and the only one of the three the wire can express directly: agent.py's
   *  `_answers_from` documents an omitted question as allowed ("the CLI reads
   *  it as unanswered, which is true"), so a skip sends no key for it rather
   *  than a placeholder string the model would read as an answer. */
  const setSkipped = field("skipped");
  /** Which question the tab bar is showing (#20). Index, not the question text:
   *  a model-authored question is arbitrary bytes and two of them can be equal. */
  const setActive = (to: number) => updateDraft((d) => ({ ...d, active: to }));
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [sent, setSent] = useState(false);
  const [threw, setThrew] = useState("");
  const [invalid, setInvalid] = useState("");
  const fields = useRef<Array<HTMLTextAreaElement | null>>([]);
  const otherBtns = useRef<Array<HTMLButtonElement | null>>([]);

  // LATCHED BY THE HELD FLAG TOO, not only by a landed verdict — the same rule
  // the approval card takes (`answerHeld`). The click that made the answer says
  // so through `queuedAhead`, and the SERVER says so through `held` on the poll
  // row, which is the half that survives a reload: without it a restored card
  // came back asking a question that is already answered, and the second answer
  // is the one first-writer-wins would silently throw away down in agent.py.
  const held = answerHeld(row);
  const resolved = !!row.decision || held;
  // `answerQuestion` does not reject: the controller catches and writes
  // `row.sendError` (T:14108-14112). See PermCard's fuller note.
  const sendError = row.sendError || (threw ? "Could not send that: " + threw : "");
  const posting = sent && !sendError && !resolved;

  // Drop the draft once a verdict has landed. A HELD answer (queued, not yet
  // seen by the model) keeps it — a queued click sets `decision` too
  // (`resolveLocally`), so `held` is checked first: if the queue drops that
  // answer the card comes back with its picks.
  useEffect(() => {
    if (row.decision && !held) clearQuestionDraft(draftKey);
  }, [draftKey, row.decision, held]);
  // "sending…" is the composer's too: T3 locks its box while the answer is
  // Submitting (`activePendingIsResponding`).
  useEffect(() => {
    setQuestionBusy(draftKey, posting);
    return () => setQuestionBusy(draftKey, false);
  }, [draftKey, posting]);

  const typedOf = (i: number) => (otherOpen[i] ? (otherText[i] || "").trim() : "");
  const labelsOf = (i: number) => {
    const own = typedOf(i);
    // IN OPTION ORDER, not click order: the server accepts a multi-select
    // answer only as the ", "-join of the ticked labels in the order the
    // question lists them (`_multi_answer_ok`), so ticking the third option
    // before the second was refused as an answer to a different question.
    const order = (questions[i]?.options ?? []).map((o) => o.label);
    const chose = [...(picked[i] ?? [])].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return own ? [...chose, own] : chose;
  };
  /** Has question `i` got an answer that could be sent? */
  const answeredAt = (i: number) => labelsOf(i).length > 0;
  /** Is question `i` DEALT WITH — answered, or deliberately skipped? A skip is
   *  a decision, so it counts towards "nothing left to do" while contributing
   *  no key to `answers`. */
  const settledAt = (i: number) => answeredAt(i) || !!skipped[i];
  /** Tabs exist from the second question on, and only while the card is still
   *  a question: a resolved card shows the text and the verdict, no controls. */
  const tabbed = answerable && !resolved && questions.length > 1;

  const settledCount = questions.reduce((n, _q, i) => n + (settledAt(i) ? 1 : 0), 0);
  const allSettled = settledCount === questions.length;
  /** The next question NOT yet dealt with, starting after `from`, or -1. */
  const nextUnsettled = (from: number) => {
    for (let n = 1; n <= questions.length; n++) {
      const i = (from + n) % questions.length;
      if (!settledAt(i)) return i;
    }
    return -1;
  };
  /** ONE QUESTION AT A TIME (R2-5): the primary control is **Next** until there
   *  is nothing left to move on to. The reader gets Send on the LAST tab
   *  whatever else is outstanding — Send is what finishes the card and hiding
   *  it behind "visit every tab" is the same dead end the disabled-Send line
   *  was — and everywhere else once every question is dealt with. */
  const onLastTab = active === questions.length - 1;
  const sendsNow = !tabbed || allSettled || onLastTab;

  async function post(run: () => Promise<void>) {
    setSent(true);
    setThrew("");
    setInvalid("");
    try {
      await run();
    } catch (err) {
      // The subprocess is still blocked, so the controls have to come back.
      setSent(false);
      setThrew(err instanceof Error ? err.message : String(err));
    }
  }

  /** One question answered in one click (the oneShot path) or one typed line. */
  const sendOne = (q: Question, value: string, typed?: boolean) =>
    post(() =>
      onAnswer(row.id, { [q.question]: [value] }, typed ? { [q.question]: value } : undefined),
    );

  function submit() {
    const answers: Record<string, string[]> = {};
    const custom: Record<string, string> = {};
    for (let i = 0; i < questions.length; i++) {
      const labels = labelsOf(i);
      // A SKIP SENDS NO KEY. `_answers_from` allows an omitted question and the
      // CLI reads it as unanswered — which is exactly what the reader said —
      // where any placeholder value would have to be a label the model offered
      // and would therefore read as a choice they did not make.
      if (!labels.length && skipped[i]) continue;
      if (!labels.length) {
        // An open, empty Other box is a different mistake from an untouched
        // question, and saying "pick an answer" to someone who has already
        // decided not to pick one is no help.
        setInvalid(
          otherOpen[i] && !typedOf(i)
            ? "Type your own answer, or pick one of the options."
            : "Pick an answer for every question.",
        );
        // The complaint has to be on the question it is about: with tabs the
        // unanswered one may not be the one on screen, and "pick an answer for
        // every question" under a question that HAS one is unreadable.
        setActive(i);
        const field = fields.current[i];
        if (field) {
          growField(field);
          field.focus();
        }
        return;
      }
      answers[questions[i].question] = labels;
      const own = typedOf(i);
      if (own) custom[questions[i].question] = own;
    }
    // EVERY QUESTION SKIPPED IS NOT AN ANSWER: `_answers_from` refuses an empty
    // record and the card would come back as a deny, so say so here rather than
    // spend a round trip discovering it.
    if (!Object.keys(answers).length) {
      setInvalid("Answer at least one question before sending.");
      return;
    }
    void post(() => onAnswer(row.id, answers, custom));
  }

  /** Skip THIS question and move on (R2-5). Its picks and its typed text go
   *  with it: a skipped question that kept a half-typed "Other" box would send
   *  that text on the next Send, which is the opposite of what Skip said. */
  function skip(i: number) {
    setInvalid("");
    setSkipped((sk) => setOne(sk, i, true));
    setPicked((p) => setOne(p, i, []));
    setOtherOpen((o) => setOne(o, i, false));
    setOtherText((t) => setOne(t, i, ""));
    const next = nextUnsettledAfterSkipping(i);
    if (next >= 0) setActive(next);
  }

  /** `nextUnsettled` read as if `i` were already skipped — the state write above
   *  has not landed yet when this is asked. */
  function nextUnsettledAfterSkipping(i: number): number {
    for (let n = 1; n <= questions.length; n++) {
      const at = (i + n) % questions.length;
      if (at !== i && !settledAt(at)) return at;
    }
    return -1;
  }

  /** The primary control: finish the card, or move to the next question that
   *  still needs one. Shared by the button and by Enter in an "Other" box, so
   *  the two can never disagree about what happens next. */
  function advanceOrSend() {
    if (sendsNow) return submit();
    const next = nextUnsettled(active);
    if (next < 0) submit();
    else setActive(next);
  }

  /** ENTER IN THE COMPOSER (D1583, T3 Code's `onAdvanceActivePendingUserInput`):
   *  exactly this card's primary button — Next, or Send answer on the last
   *  question — and a no-op wherever the button is off (nothing chosen or typed
   *  for this question yet: T3's `canAdvance`). A blank composer line therefore
   *  goes with the option already picked. A one-shot card has no button: its
   *  typed answer is sent as its own Enter sends it, and a blank line waits. */
  function composerAdvance() {
    if (!answerable || resolved || posting) return;
    if (oneShot) {
      const value = otherOpen[0] ? (otherText[0] || "").trim() : "";
      if (value) void sendOne(questions[0], value, true);
      return;
    }
    if (tabbed && !settledAt(active) && !allSettled) return;
    advanceOrSend();
  }
  const composerAdvanceRef = useRef(composerAdvance);
  composerAdvanceRef.current = composerAdvance;
  useEffect(() => {
    if (!row.id) return;
    return registerQuestionAdvance(row.id, () => composerAdvanceRef.current());
  }, [row.id]);

  const chosen = resolved
    ? Object.values(row.answers ?? {}).filter((v): v is string => typeof v === "string")
    : [];
  /* R2-6 — the joined line ONLY where there is no question to hang the answers
     off. `answerable` is what says the blocks above are drawn at all; when a
     payload arrived in a shape this window could not read, the raw JSON is what
     is on screen and the chosen labels have nowhere else to go. */
  const joined = !answerable && chosen.length;
  const unanswered = unansweredReasonOf(row);
  const status = held
    ? // FIRST, ahead of every verdict below and ahead of the chosen labels. A
      // held answer HAS a decision — the one the reader made, which is what
      // latches the card — but the model has not seen it, so "✓ Answered" would
      // be a claim about something that has not happened yet. A card rebuilt by
      // a reload has no `decision` of its own and still lands here (`held`),
      // which is the whole reason the server sends the flag.
      { cls: "queued", node: <>{queuedAnswerText(row.queuedAhead || "")}</> }
    : resolved
    ? row.decision === "allow"
      ? joined
        ? { cls: "chose", node: <>{"✓ You chose: "}<span className="val">{chosen.join(" · ")}</span></> }
        : { cls: "allow", node: <>✓ Answered</> }
      : unanswered
        ? { cls: "expired", node: <>{unansweredCardText(unanswered, "answered")}</> }
        : { cls: "deny", node: <>✗ Not answered</> }
    : sendError
      ? { cls: "deny", node: <>{sendError}</> }
      : invalid
        ? { cls: "deny", node: <>{invalid}</> }
        : posting
          ? { cls: "", node: <>sending…</> }
          : { cls: "", node: null };

  function setOne<T>(list: T[], i: number, value: T): T[] {
    const next = list.slice();
    next[i] = value;
    return next;
  }

  /** Opening the box: grow BEFORE focus, and only now — a hidden textarea
   *  reports a scrollHeight of 0, so a height measured while the row was closed
   *  would open it flat (T:14357-14359). */
  function openOther(i: number) {
    setOtherOpen((o) => setOne(o, i, true));
    afterPaint(() => {
      const field = fields.current[i];
      growField(field);
      field?.focus();
    });
  }

  function closeOther(i: number, focusBtn: boolean) {
    setOtherOpen((o) => setOne(o, i, false));
    if (focusBtn) afterPaint(() => otherBtns.current[i]?.focus());
  }

  /** T:14238-14252 — Enter answers, Shift+Enter breaks the line, a blank box
   *  does nothing at all, Esc gives the options back, and keydown stops here so
   *  the pane's own shortcuts do not read an answer as commands. */
  function fieldKeys(i: number, q: Question, ev: React.KeyboardEvent<HTMLTextAreaElement>) {
    // On the phone Enter is a newline (`enterIsNewline`) — EXCEPT on a one-shot
    // card, which draws no Send button: Enter is its only send.
    if (ev.key === "Enter" && !ev.shiftKey && !(!oneShot && enterIsNewline() && !ev.ctrlKey && !ev.metaKey)) {
      ev.preventDefault();
      const value = (otherText[i] || "").trim();
      if (value) {
        if (oneShot) void sendOne(q, value, true);
        // ONE question at a time: Enter ANSWERS THIS TAB. The text is already
        // this question's answer (it is read out of state at submit), so all
        // Enter has to decide is where the user goes next — and that decision
        // is `advanceOrSend`'s, the same one the primary button makes, so the
        // key and the button can never mean two different things (R2-5).
        else advanceOrSend();
      }
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      if (oneShot) closeOther(i, true);
      else closeOther(i, false);
    }
    ev.stopPropagation();
  }

  /* ── ARROW KEYS ARE THE CARD'S (Akshil, 2026-11-26) ──────────────────────
     ↑/↓ walk the options of the question on screen, ←/→ walk the questions.
     They used to fall through to the task list's walker (TaskPeek, the
     sidebar), so reaching for the next option opened the next TASK instead.
     Two ways in: focus anywhere on the card (handled in the root's CAPTURE
     phase, ahead of the controls' own roving keys, and stopped there so no
     document listener sees it), and focus NOWHERE (on <body>) while this card
     is the first live one on screen — the case the press most often came from,
     since nothing on the card had been clicked yet. */
  const live = answerable && !resolved && !posting;

  /** Question `at`'s option rows, Other last (default: the one on screen).
   *  base-ui keeps a visited tab panel mounted and `hidden`, so the block is
   *  picked by its index, never by "the rows that are in the card". */
  function optionRows(at = active): HTMLElement[] {
    const block = rootRef.current?.querySelector(`.qblock[data-q-index="${at}"]`);
    return block ? Array.from(block.querySelectorAll<HTMLElement>(".qopts .qopt")) : [];
  }

  /** The focusable control a row stands for: the row itself when it is a
   *  button (one-shot), else its tick, else (an open one-shot Other) its box. */
  function controlOf(rowEl: HTMLElement): HTMLElement | null {
    if (rowEl.tagName === "BUTTON") return rowEl;
    return rowEl.querySelector<HTMLElement>('[role="radio"], [role="checkbox"], textarea');
  }

  /** The row to start from when focus is not on one: what is already chosen,
   *  else the first (↓) or last (↑) row. */
  function entryRow(rows: HTMLElement[], delta: number): number {
    const chosen = rows.findIndex(
      (r) => r.classList.contains("typing") || !!r.querySelector('[aria-checked="true"], [data-checked]'),
    );
    return chosen >= 0 ? chosen : delta > 0 ? 0 : rows.length - 1;
  }

  function stepOption(delta: number, from: Element | null): void {
    const rows = optionRows();
    if (!rows.length) return;
    const at = from ? rows.findIndex((r) => r.contains(from)) : -1;
    // The ends stop rather than wrap, like the task list's own walk.
    const to = at < 0 ? entryRow(rows, delta) : Math.min(rows.length - 1, Math.max(0, at + delta));
    if (to === at) return;
    const control = controlOf(rows[to]);
    if (!control) return;
    control.focus();
    // A single-choice question picks as focus moves, as any radio group does;
    // a multi-choice tick waits for Space and a one-shot button for Enter,
    // since either of those SENDS or commits more than a highlight.
    // Coming IN (focus was not on a row) only focuses: the first press must
    // not answer with an option the reader has not looked at yet.
    if (
      at >= 0 &&
      control.getAttribute("role") === "radio" &&
      control.getAttribute("aria-checked") !== "true"
    ) {
      control.click();
    }
  }

  function stepQuestion(delta: number, from: Element | null): void {
    const to = Math.min(questions.length - 1, Math.max(0, active + delta));
    if (to === active) return;
    setInvalid("");
    setActive(to);
    const onTab = !!from?.closest('[role="tab"]');
    // A panel visited for the first time mounts a frame or two after the tab
    // changes, so the focus is retried for a few frames rather than dropped.
    const land = (tries: number) => {
      const root = rootRef.current;
      if (!root) return;
      if (onTab) {
        root.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
        return;
      }
      // Into the new question's options, on what it already has chosen — a
      // focus, never a pick, so stepping past a question cannot answer it.
      const rows = optionRows(to);
      if (rows.length) controlOf(rows[entryRow(rows, 1)])?.focus();
      else if (tries > 0) afterPaint(() => land(tries - 1));
    };
    afterPaint(() => land(4));
  }

  /** One arrow press, from `from` (null: focus is nowhere). True when the card
   *  took it. */
  function arrowKey(key: string, from: HTMLElement | null): boolean {
    const vertical = key === "ArrowDown" || key === "ArrowUp";
    const horizontal = key === "ArrowLeft" || key === "ArrowRight";
    if (!vertical && !horizontal) return false;
    const delta = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
    if (from && (from.tagName === "TEXTAREA" || from.tagName === "INPUT")) {
      // A typed answer keeps its caret keys — except ↑ from its very start,
      // which is the way back up to the options.
      const field = from as HTMLTextAreaElement;
      if (key !== "ArrowUp" || field.selectionStart !== 0 || field.selectionEnd !== 0) return false;
      stepOption(-1, from);
      return true;
    }
    if (vertical) {
      stepOption(delta, from);
      return true;
    }
    if (tabbed) {
      stepQuestion(delta, from);
      return true;
    }
    // One question: ←/→ have nothing to walk. Kept from the radio group's own
    // sideways roving when focus is on the card, left alone when it is not.
    return from !== null;
  }

  function onCardKeys(ev: React.KeyboardEvent<HTMLDivElement>) {
    if (!live) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
    // Safari sends an IME keydown with `isComposing` false and keyCode 229.
    if (ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229) return;
    if (!arrowKey(ev.key, ev.target as HTMLElement)) return;
    ev.preventDefault();
    ev.stopPropagation();
  }

  const arrowKeyRef = useRef(arrowKey);
  arrowKeyRef.current = arrowKey;
  useEffect(() => {
    if (!live) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (!e.key.startsWith("Arrow")) return;
      const el = document.activeElement;
      if (el && el !== document.body && el !== document.documentElement) return;
      if (isOverlayOpen()) return;
      if (firstLiveQuestionCard() !== rootRef.current) return;
      if (!arrowKeyRef.current(e.key, null)) return;
      e.preventDefault();
      // CAPTURE on the document, so the walkers listening below it never hear it.
      e.stopPropagation();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [live]);

  /* ONE ELEMENT PER QUESTION, built up front so the tab bar below and the
     untabbed single-question path render the SAME block rather than two
     near-copies of it. A plain map, not a hook: nothing in here is stateful. */
  const blocks = questions.map((q, i) => {
          const opts = questionOptions(q);
          const multi = !!q.multiSelect;
          const rows = (
            <>
              {opts.map((option, oi) =>
                oneShot ? (
                  <Button
                    key={oi}
                    type="button"
                    variant="ghost"
                    className="qopt"
                    disabled={posting || resolved}
                    onClick={() => void sendOne(q, option.label)}
                  >
                    <span className="qnum" aria-hidden="true" />
                    <OptionText option={option} />
                  </Button>
                ) : (
                  <label key={oi} className="qopt">
                    <span className="qnum" aria-hidden="true" />
                    {multi ? (
                      <Checkbox
                        className="qtick"
                        disabled={posting || resolved}
                        checked={(picked[i] ?? []).includes(option.label)}
                        onCheckedChange={(on) =>
                          setPicked((p) =>
                            setOne(
                              p,
                              i,
                              on
                                ? [...p[i], option.label]
                                : p[i].filter((l) => l !== option.label),
                            ),
                          )
                        }
                      />
                    ) : (
                      <RadioGroupItem
                        className="qtick is-radio"
                        disabled={posting || resolved}
                        value={String(oi)}
                      />
                    )}
                    <OptionText option={option} />
                  </label>
                ),
              )}
              {/* …and the row Claude did not write. */}
              {oneShot ? (
                otherOpen[i] ? (
                  <div className="qopt qother typing">
                    <span className="qnum" aria-hidden="true" />
                    {/* The SAME body the button carries, not a bare field: an
                        unlabelled input left a grey box the user could not
                        tell what they were answering (T:14346-14351).

                        THE FIELD LIVES INSIDE `.qbody`, never beside it
                        (T:14350 — `body.appendChild(field)`, then
                        `wrap.appendChild(body)`). `.qopt` is a flex row and
                        `.qbody` is its one `flex: 1; min-width: 0` child; a
                        textarea hoisted out to be `.qbody`'s SIBLING becomes a
                        second flex item whose `width: 100%` flex-base crushes
                        the label column to min-content, and the caption
                        ("Answer in your own words") then wrapped one character
                        per line beside the box (QA round 3a, defect 4). */}
                    <span className="qbody">
                      <OptionText option={OTHER} />
                      <OtherField
                        fieldRef={(el) => {
                          fields.current[i] = el;
                        }}
                        value={otherText[i] ?? ""}
                        placeholder={
                          oneShot ? "Type your answer, then press Enter" : "Type your answer here"
                        }
                        disabled={posting}
                        onValue={(next) => setOtherText((t) => setOne(t, i, next))}
                        onKeys={(ev) => fieldKeys(i, q, ev)}
                      />
                    </span>
                  </div>
                ) : (
                  // A plain <button>, unlike the option buttons beside it:
                  // Esc in the box gives the options back and focuses THIS
                  // control again (T:14352), which needs a ref — and under
                  // React 18 a ref cannot reach a function component. The box
                  // it is styled by (`.qopt`) is ours either way.
                  <button
                    type="button"
                    className="qopt qother"
                    disabled={posting || resolved}
                    ref={(el) => {
                      otherBtns.current[i] = el;
                    }}
                    onClick={() => openOther(i)}
                  >
                    <span className="qnum" aria-hidden="true" />
                    <OptionText option={OTHER} />
                  </button>
                )
              ) : (
                <label className={cn("qopt", "qother", otherOpen[i] && "typing")}>
                  <span className="qnum" aria-hidden="true" />
                  {multi ? (
                    <Checkbox
                      className="qtick"
                      disabled={posting || resolved}
                      checked={!!otherOpen[i]}
                      onCheckedChange={(on) => (on ? openOther(i) : closeOther(i, false))}
                    />
                  ) : (
                    <RadioGroupItem className="qtick is-radio" disabled={posting || resolved} value="other" />
                  )}
                  <span className="qbody">
                    <OptionText option={OTHER} />
                    <OtherField
                      fieldRef={(el) => {
                        fields.current[i] = el;
                      }}
                      value={otherText[i] ?? ""}
                      placeholder={
                        oneShot ? "Type your answer, then press Enter" : "Type your answer here"
                      }
                      disabled={posting}
                      onValue={(next) => setOtherText((t) => setOne(t, i, next))}
                      onKeys={(ev) => fieldKeys(i, q, ev)}
                    />
                  </span>
                </label>
              )}
            </>
          );
          return (
            <div key={i} className="qblock" data-q-index={i}>
              {typeof q.header === "string" && q.header ? (
                <div className="qhead">{q.header}</div>
              ) : null}
              <div className="qtext">{q.question}</div>
              {/* RESOLVED TAKES THE OPTIONS AWAY rather than merely disabling
                  them: T removes every control on resolve
                  (`controls.forEach(c => c.remove())`, T:14434), leaving the
                  question text and the verdict. A greyed list of options
                  under "✓ You chose: …" re-asks a question that is
                  answered. */}
              {/* R2-6 — THE ANSWER UNDER ITS OWN QUESTION. A resolved
                  multi-question card used to carry one joined "✓ You chose: a ·
                  b · c" line at the foot, which lists three answers in the
                  order the card happened to hold them and pairs them with none
                  of the three questions above. `row.answers` is keyed by the
                  exact question text (agent.py `_answers_from`), so the pairing
                  is already on the row — it just was not being read. A question
                  with no key is one the reader SKIPPED, which is a fact worth
                  keeping: the record of what was sent has to show the gap. */}
              {/* `row.decision`, not `resolved`: a card the SERVER latched — a
                  reload, or another tab — knows an answer was MADE and not what
                  it was (`answers` rides on the click, and this document never
                  made one). Printing the line anyway rendered every question as
                  "◦ Skipped", which is a different answer and a wrong one.
                  Only an ANSWERED card ("allow") pairs answers with questions:
                  a stopped, timed-out or refused one already says so in its
                  status line, and a "Skipped" under every question repeated it. */}
              {resolved && row.decision === "allow" ? (
                <ResolvedAnswer answer={row.answers?.[q.question]} />
              ) : null}
              {resolved ? null : oneShot || multi ? (
                <div className="qopts">{rows}</div>
              ) : (
                // A radio group's single value covers the options AND the
                // Other row: they are one group, so ticking a sibling unticks
                // the box the user was typing in (T:14380-14384).
                <RadioGroup
                  className="qopts"
                  value={otherOpen[i] ? "other" : indexOfPicked(opts, picked[i] ?? [])}
                  onValueChange={(value) => {
                    if (value === "other") {
                      setPicked((p) => setOne(p, i, []));
                      openOther(i);
                      return;
                    }
                    const oi = Number(value);
                    setOtherOpen((o) => setOne(o, i, false));
                    setPicked((p) => setOne(p, i, [opts[oi]?.label ?? ""]));
                  }}
                >
                  {rows}
                </RadioGroup>
              )}
            </div>
          );
  });

  return (
    <div
      ref={rootRef}
      className={cn("turn", "perm", "ask", resolved && "resolved")}
      data-perm-id={row.id}
      data-q-live={live ? "" : undefined}
      onKeyDownCapture={onCardKeys}
    >
      <div className="perm-head">{resolved ? `${agent.label} asked you` : `${agent.label} is asking you`}</div>
      {answerable ? (
        <div className={cn("qscroll", tabbed && "is-tabbed")}>
          {/* TABS, NOT A SCROLLER (#20). A four-question card with four options
              each is ~40 rows tall; stacked, it pushed its own "Send answer"
              off the bottom of the pane, and the `max-height: 46vh` box that
              answered that put the one control which finishes the card behind a
              scroll gesture inside a scroll gesture. One question per tab makes
              the card as tall as its LONGEST question instead of the sum of all
              of them, and Send is always on screen.
              Only past one question: a tab bar with one tab is a label
              pretending to be a control (the same rule the home lists use). */}
          {tabbed ? (
            <Tabs value={String(active)} onValueChange={(v) => setActive(Number(v))}>
              <TabsList className="qtabs">
                {questions.map((q, i) => (
                  <TabsTrigger
                    key={i}
                    value={String(i)}
                    className={cn(
                      "qtab",
                      answeredAt(i) && "is-done",
                      !answeredAt(i) && skipped[i] && "is-skipped",
                    )}
                    /* The full question, for the one this had to truncate. */
                    title={q.question}
                  >
                    <span className="qtab-dot" aria-hidden="true" />
                    {tabTitle(q)}
                  </TabsTrigger>
                ))}
              </TabsList>
              {questions.map((q, i) => (
                <TabsContent key={i} value={String(i)} className="qpanel">
                  {blocks[i]}
                </TabsContent>
              ))}
            </Tabs>
          ) : (
            blocks
          )}
        </div>
      ) : (
        // Nothing here can be answered, so say that and show what arrived
        // verbatim rather than offering controls that could only send an
        // invalid answer.
        <>
          <div className="perm-sub">
            This question did not arrive in a shape this window can answer — dismissing it lets
            the reply continue.
          </div>
          <CollapsiblePre text={JSON.stringify(row.input, null, 2)} what="input" />
        </>
      )}
      {/* Same rule as an approval card: no input key is invisible. */}
      {answerable && extra ? <CollapsiblePre text={JSON.stringify(extra, null, 2)} what="input" /> : null}
      {!oneShot && !resolved ? (
        <div className="perm-actions qsend">
          <Button
            type="button"
            variant="ghost"
            className={cn("perm-btn", answerable && "primary")}
            /* ONE PRIMARY, TWO JOBS (R2-5). Sending a four-question card used
               to be gated on all four having answers, so the only control on
               the card was dead until the reader had toured every tab — with a
               "1 of 4 answered" caption where an instruction should have been.
               Now the button MOVES the reader through the card ("Next") and
               finishes it ("Send answer") on the last tab or once nothing is
               outstanding, and Skip beside it is the way past a question they
               do not want to answer.
               Still off until THIS question is dealt with: pressing Next from a
               question with nothing chosen would either lose the reader's place
               or send a record the CLI rejects. */
            disabled={posting || (tabbed && !settledAt(active) && !allSettled)}
            onClick={answerable ? advanceOrSend : () => onDismiss(row.id)}
          >
            {answerable ? (sendsNow ? "Send answer" : "Next") : "Dismiss"}
          </Button>
          {/* SKIP, per question and only where there is more than one (R2-5).
              Skipping the ONLY question is not a skip, it is declining the
              whole card — which is what Dismiss and the run's own timeout are
              for — and a Skip that emptied `answers` would come back as a deny
              wearing an answer's clothes. */}
          {tabbed ? (
            <Button
              type="button"
              variant="ghost"
              className="perm-btn qskip"
              disabled={posting || !!skipped[active]}
              onClick={() => skip(active)}
            >
              {skipped[active] ? "Skipped" : "Skip"}
            </Button>
          ) : null}
          {tabbed && !allSettled ? (
            <span className="qsend-left">
              {settledCount} of {questions.length} done
            </span>
          ) : null}
        </div>
      ) : null}
      <div className={cn("perm-status", status.cls)}>{status.node}</div>
    </div>
  );
}

/** The question card that bare arrows (focus on <body>) belong to: the first
 *  live one in the document that is on screen and not put away (`inert`). Two
 *  mounts of one chat — the pane and a rail card — must not both step. */
function firstLiveQuestionCard(): Element | null {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-q-live]"))) {
    if (el.closest("[inert]")) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom <= 0 || r.top >= window.innerHeight) continue;
    return el;
  }
  return null;
}

/** R2-6 — one question's outcome on a resolved card: what was chosen, or the
 *  fact that it was skipped. A text node, never markdown: the string is a label
 *  the model authored and the reader's own record of what went back has to be
 *  the literal bytes. Multi-select answers arrive already joined by the wire
 *  (agent.py `_multi_answer_ok`), so there is nothing to re-join here. */
function ResolvedAnswer({ answer }: { answer?: unknown }) {
  const value = typeof answer === "string" ? answer.trim() : "";
  return value ? (
    <div className="qanswer">
      <span className="qanswer-mark" aria-hidden="true">
        ✓
      </span>
      <span className="val">{value}</span>
    </div>
  ) : (
    <div className="qanswer is-skipped">
      <span className="qanswer-mark" aria-hidden="true">
        ◦
      </span>
      <span>Skipped</span>
    </div>
  );
}

/** A TAB'S LABEL: the question's own header when it wrote one — that is what a
 *  header IS — otherwise the opening words of the question, cut at a word
 *  boundary. Short on purpose: four tabs have to fit a 380px column, the full
 *  question is one row below in the panel, and the `title` carries it for a
 *  hover either way. */
export function tabTitle(q: Question, max = 22): string {
  const head = typeof q.header === "string" ? q.header.trim() : "";
  const raw = (head || q.question || "").replace(/\s+/g, " ").trim();
  if (raw.length <= max) return raw || "Question";
  const cut = raw.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.5 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/** The radio group's value for whatever is ticked: the option's INDEX, so a
 *  model-authored label of "other" cannot collide with the row we add. */
function indexOfPicked(opts: QuestionOption[], picked: string[]): string {
  const i = opts.findIndex((o) => picked.includes(o.label));
  return i < 0 ? "" : String(i);
}

export default QuestionCard;
