// THE COMPOSER WHILE A CARD IS OPEN (D1583, Akshil 2026-12-04).
//
// The composer never goes away: Stop stays reachable the whole time a run is
// live, blocked on a card included. What it does with a line typed while a card
// is open is decided here, after T3 Code's composer:
//
//  - a QUESTION: the line is the "Other" answer to the question on screen (the
//    card's active tab). The rest of a multi-question card goes with whatever
//    the reader already chose on it; a question left untouched is sent as
//    skipped — exactly what the card's own Send answer sends for a skip.
//  - a PLAN: "Keep planning" with the line as its note — the note the card's
//    own box sends, which the backend folds into the deny the model reads.
//  - an APPROVAL (and a question this window cannot answer): deny the request,
//    then send the line as an ordinary message — the backend carries no free
//    text on a plain deny, so the redirect is the next message.
//
// React-free: ClaudeChat reads the rows and the card's kept draft, asks
// `composerCardRoute`, and hands the answer to `runComposerCardRoute`.
import type { ChatController } from "../protocol/controller-api";
import { ANSWERABLE_TOOL, PLAN_NOTE_LIMIT, PLAN_TOOL, questionModel } from "../protocol/summaries";
import type { PermissionRow } from "../protocol/types";
import type { QuestionDraft } from "./questionDrafts";
import { openCardRows } from "./WaitingBar";

/** The card a composer line is about: the NEWEST open one (the one drawn last,
 *  right above the composer), skipping an answer the project queue is holding
 *  — that card is answered, and a second answer would be thrown away by
 *  first-writer-wins in agent.py. */
export function composerCard(rows: PermissionRow[]): PermissionRow | null {
  const open = openCardRows(rows).filter((r) => r.held !== true && r.queuedAhead === undefined);
  return open[open.length - 1] ?? null;
}

/** The composer's placeholder while `row` is open (T3's wording, ours where
 *  the behaviour differs). */
export function composerCardPlaceholder(row: PermissionRow | null, agent: string): string | null {
  if (!row) return null;
  if (row.tool === ANSWERABLE_TOOL) {
    return questionModel(row.input).answerable
      ? "Type your own answer, or pick an option above"
      : `Send a message to dismiss this question and redirect ${agent}`;
  }
  if (row.tool === PLAN_TOOL) return "Type a note to keep planning, or approve the plan above";
  return `Send a message to deny and redirect ${agent}`;
}

export type ComposerCardRoute =
  /** `answerQuestion(id, answers, custom)`; the line is not sent on its own.
   *  `attachments`: the tray holds pictures or notes — they go out as the
   *  message that follows the answer (words-free: the line already answered). */
  | {
      kind: "answer";
      id: string;
      answers: Record<string, string[]>;
      custom: Record<string, string>;
      attachments: boolean;
    }
  /** `decidePlan(id, "deny", undefined, note)`; the line is not sent on its own. */
  | { kind: "plan"; id: string; note: string }
  /** Deny `id` (a plan: plain Keep planning), THEN send the line as usual. */
  | { kind: "decline"; id: string; card: "permission" | "plan" | "question" };

/**
 * What a composer send does to the open card, or null when it is an ordinary
 * send: no card open, no words (pictures alone are a message, not an answer),
 * or a slash command (`isCommand`) — `/compact` is never anybody's answer.
 *
 * `draft` is the question card's kept state (`readQuestionDraft`), null when
 * the reader has not touched the card. `hasAttachments`: the tray holds
 * pictures or notes, which only a message can carry — a plan then goes back
 * with no note and the line follows as a message, and a question's answer is
 * followed by the pictures as a message of their own, so nothing is dropped and
 * the tray never stays armed for whatever is sent next.
 */
export function composerCardRoute(
  row: PermissionRow | null,
  text: string,
  opts: { draft: QuestionDraft | null; hasAttachments: boolean; isCommand: boolean },
): ComposerCardRoute | null {
  const line = text.trim();
  if (!row || !line || opts.isCommand) return null;
  if (row.tool === PLAN_TOOL) {
    return line.length <= PLAN_NOTE_LIMIT && !opts.hasAttachments
      ? { kind: "plan", id: row.id, note: line }
      : { kind: "decline", id: row.id, card: "plan" };
  }
  if (row.tool !== ANSWERABLE_TOOL) return { kind: "decline", id: row.id, card: "permission" };
  const { questions, answerable } = questionModel(row.input);
  if (!answerable) return { kind: "decline", id: row.id, card: "question" };
  const d = opts.draft && opts.draft.n === questions.length ? opts.draft : null;
  const active = Math.min(Math.max(0, d?.active ?? 0), questions.length - 1);
  const answers: Record<string, string[]> = {};
  const custom: Record<string, string> = {};
  questions.forEach((q, i) => {
    const picked = d?.picked[i] ?? [];
    if (i === active) {
      // THE LINE IS THIS QUESTION'S "Other". A single choice is one answer, so
      // it replaces a pick (the card's Other is a sibling radio); a multi
      // choice keeps its ticks and adds the line last, as the card's Other
      // tick does (the backend matches the typed text in that position).
      answers[q.question] = q.multiSelect ? [...picked, line] : [line];
      custom[q.question] = line;
      return;
    }
    const own = d?.otherOpen[i] ? (d.otherText[i] || "").trim() : "";
    const labels = own ? [...picked, own] : picked;
    // Untouched or skipped: no key, which the CLI reads as unanswered — the
    // card's own Skip sends exactly this.
    if (!labels.length) return;
    answers[q.question] = labels;
    if (own) custom[q.question] = own;
  });
  return { kind: "answer", id: row.id, answers, custom, attachments: opts.hasAttachments };
}

/** What carrying a route out needs: the controller's three card doors and its
 *  state, the chat's `strand` (words back to the box), and the caller's own
 *  send for a line that goes on as a message. */
export interface ComposerCardDeps {
  controller: Pick<ChatController, "answerQuestion" | "decidePlan" | "decidePermission" | "lastPostLanded" | "getState">;
  strand: (text: string) => void;
  /** `followUp`: the run looks live, so the line goes into it; false once the
   *  run is idle and the line starts a new turn. The status is read right after
   *  the decide and `decide` never moves it (only a poll does), so a deny that
   *  ended the run still reads live here: the caller must send a follow-up that
   *  opens a fresh turn when the run is gone (`SendOptions.orStart`), which is
   *  what keeps the line from being lost either way.
   *  `attachmentsOnly`: send the tray with no words (the line was an answer). */
  send: (followUp: boolean, attachmentsOnly?: boolean) => void;
}

/**
 * Carry `route` out. The card's own doors, nothing new on the wire: an answer
 * is `answerQuestion` exactly as the card's Send answer posts it, a plan note
 * is the card's "Keep planning" with its note, a decline is the card's Deny /
 * Dismiss (`deny`, once) and then the line as an ordinary message.
 *
 * A CARD THIS POST DID NOT SETTLE (the decide failed and the controller wrote
 * `sendError` on the row, or another answer won first-writer-wins) gets the words handed back to
 * the box — never lost, and never sent past a run that is still blocked.
 */
export async function runComposerCardRoute(
  route: ComposerCardRoute,
  text: string,
  { controller, strand, send }: ComposerCardDeps,
): Promise<void> {
  if (route.kind === "answer") await controller.answerQuestion(route.id, route.answers, route.custom);
  else if (route.kind === "plan") await controller.decidePlan(route.id, "deny", undefined, route.note);
  else if (route.card === "plan") await controller.decidePlan(route.id, "deny");
  else await controller.decidePermission(route.id, "deny", "once");
  // THIS post's own verdict, not "the row has a decision": a click or an
  // earlier answer that won the race leaves a decision on the row too, and the
  // line the box already gave up is not what landed.
  if (!controller.lastPostLanded(route.id)) {
    strand(text);
    return;
  }
  const followUp = controller.getState().status !== "idle";
  if (route.kind === "decline") send(followUp);
  else if (route.kind === "answer" && route.attachments) send(followUp, true);
}
