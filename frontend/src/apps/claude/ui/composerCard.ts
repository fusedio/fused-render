// THE COMPOSER WHILE A CARD IS OPEN (D1583, Akshil 2026-12-04: "do what t3
// does exactly, for question cards").
//
// The composer never goes away: Stop stays reachable the whole time a run is
// live, blocked on a card included. What the box does while a card is open is
// T3 Code's (`ChatComposer.tsx`, `usePendingThreadRequests.ts`,
// `useComposerSend.ts`, `pendingUserInput.ts`):
//
//  - a QUESTION owns the box. The box shows and edits the ACTIVE question's own
//    typed answer (the card's "Other", kept in `questionDrafts`) — not the
//    chat's draft, which is kept apart, untouched, and comes back when the card
//    is gone. Switching question shows that question's answer. Enter is the
//    card's primary button (Next / Send answer): the next question, the whole
//    card from the last one, and a blank line goes with the option picked.
//    The OLDEST open question, as T3 answers `pendingUserInputs[0]`.
//  - an APPROVAL (and a question this window cannot read): a send declines
//    every approval on screen, then goes on as an ordinary message (T3's
//    `declinePendingApprovals`, then the steer).
//  - a SECRET card is never answered from the box: the box's placeholder points
//    at the card, and a send drops the words (a notice, focus into the card's
//    field) rather than declining the card or putting a password in the chat.
//    The box's draft is not saved while the card is open (`holdDraft`).
//  - a PLAN first in line is T3's approval that takes FEEDBACK
//    (`supportsFeedback`): the line goes back as the plan's note ("Keep
//    planning" with it) and is not sent on its own; with pictures or notes in
//    the tray it is refused, words kept ("Send approval feedback without
//    attachments or added context.").
//  - a card that ARRIVES WHILE YOU TYPE is held from the box (T3's typing
//    guard, `composerTypingGuard.ts`): the line being written was not written
//    about it.
//
// React-free: ClaudeChat reads the rows, asks these, and carries a route out
// with `runComposerCardRoute`.
import type { ChatController } from "../protocol/controller-api";
import { ANSWERABLE_TOOL, PLAN_NOTE_LIMIT, PLAN_TOOL, SECRET_TOOL, questionModel } from "../protocol/summaries";
import type { PermissionRow } from "../protocol/types";
import type { QuestionDraft } from "./questionDrafts";
import { openCardRows } from "./WaitingBar";

/** The open cards the composer can see, oldest first: not one whose answer the
 *  project queue is holding (it is answered, and a second answer would be
 *  thrown away by first-writer-wins in agent.py), nor one the typing guard is
 *  holding back (`held`). */
export function composerCards(rows: PermissionRow[], held?: ReadonlySet<string>): PermissionRow[] {
  return openCardRows(rows).filter(
    (r) => r.held !== true && r.queuedAhead === undefined && !held?.has(r.id),
  );
}

const answerableQuestion = (r: PermissionRow) => r.tool === ANSWERABLE_TOOL && questionModel(r.input).answerable;

/** The question that owns the box: the OLDEST open one this window can answer
 *  (T3 `pendingUserInputs[0]`), or null. */
export function composerQuestion(rows: PermissionRow[], held?: ReadonlySet<string>): PermissionRow | null {
  return composerCards(rows, held).find(answerableQuestion) ?? null;
}

const isSecret = (r: PermissionRow) => r.tool === SECRET_TOOL;

/** The open secret card, if any. The box is never where its value goes: a
 *  line typed there would land in the chat. */
export function composerSecret(rows: PermissionRow[], held?: ReadonlySet<string>): PermissionRow | null {
  return composerCards(rows, held).find(isSecret) ?? null;
}

/** The approvals a send declines: every other open card, oldest first (an
 *  unreadable question is dismissed the same way). A secret card is not one: a
 *  send neither answers nor declines it. */
export function composerApprovals(rows: PermissionRow[], held?: ReadonlySet<string>): PermissionRow[] {
  return composerCards(rows, held).filter((r) => !answerableQuestion(r) && !isSecret(r));
}

export const SECRET_PLACEHOLDER = "Enter the password in the card above — never here";
export const SECRET_REFUSED = "Removed what you typed. Enter the password in the card above — never in the message box.";

/**
 * The box's placeholder while a card is open, T3's own strings
 * (`ChatComposer.tsx`): a question — the line that says a blank Enter takes
 * the picked option; a plan first in line — the feedback line; any other
 * approval — the decline-and-redirect line. Null: no card, the chat's own
 * placeholder. T3's other two question lines never apply here: a question with
 * no options is not one this window can answer (`questionModel`), so "Type
 * your answer" has nothing to label, and every question offers its "Other"
 * row, so "Choose an option above" (no typed answer allowed) neither.
 */
export function composerCardPlaceholder(rows: PermissionRow[], held?: ReadonlySet<string>): string | null {
  if (composerQuestion(rows, held)) return "Type your own answer, or leave this blank to use the selected option";
  if (composerSecret(rows, held)) return SECRET_PLACEHOLDER;
  const first = composerApprovals(rows, held)[0];
  if (!first) return null;
  return first.tool === PLAN_TOOL
    ? "Send feedback to decline this request"
    : "Send a message to decline and redirect the agent";
}

/* ── THE ACTIVE QUESTION'S TYPED ANSWER ─────────────────────────────────────
   T3 keeps one `customAnswer` per question; here it is the card's "Other" row
   (its open flag and its text), so the box and the card's own field are one
   answer seen twice. */

/** What the box shows for question `i`: its typed answer, or "" when its Other
 *  row is closed (an option is picked instead). */
export function answerTextOf(d: QuestionDraft, i: number): string {
  return d.otherOpen[i] ? (d.otherText[i] ?? "") : "";
}

/**
 * The box typed `value` as question `i`'s answer (T3
 * `setPendingUserInputCustomAnswer`): words REPLACE the picks — the Other row
 * opens with them and the options untick, a multi choice's ticks included,
 * since T3's custom answer stands in for the whole selection. Emptying the
 * line leaves the question with nothing chosen, as T3's does; it does not
 * bring back a pick the words replaced.
 */
export function withAnswerText(d: QuestionDraft, i: number, value: string): QuestionDraft {
  const set = <T>(list: T[], v: T): T[] => {
    const next = list.slice();
    next[i] = v;
    return next;
  };
  const words = value.trim().length > 0;
  return {
    ...d,
    otherText: set(d.otherText, value),
    otherOpen: words ? set(d.otherOpen, true) : d.otherOpen,
    picked: words ? set(d.picked, []) : d.picked,
    // An answer typed for a skipped question un-skips it, as a pick does.
    skipped: words ? set(d.skipped, false) : d.skipped,
  };
}

/* ── A SEND WHILE AN APPROVAL OR PLAN IS OPEN ───────────────────────────── */

export type ComposerCardRoute =
  /** A plan first in line: `decidePlan(id, "deny", undefined, note)`; the line
   *  is not sent on its own (T3 `sendApprovalFeedback`). */
  | { kind: "feedback"; id: string; note: string }
  /** Feedback with pictures or notes staged: refused, the words kept. */
  | { kind: "refuse"; message: string }
  /** A secret card is open: the line is dropped, not kept (it may be the
   *  password), the notice shown and the card's field focused. */
  | { kind: "secret"; id: string; message: string }
  /** Decline every card in `ids` (a plan: plain Keep planning), THEN send the
   *  line as usual (T3 `declinePendingApprovals`, then the steer). */
  | { kind: "decline"; ids: Array<{ id: string; card: "permission" | "plan" | "question" }> };

export const FEEDBACK_REFUSED = "Send approval feedback without attachments or added context.";

/**
 * What a composer send does to the open approvals, or null when it is an
 * ordinary send: no approval open, nothing to send, or a slash command
 * (`isCommand`) — `/compact` is never anybody's answer. While a question owns
 * the box nothing is routed here: the box is answering it.
 */
export function composerCardRoute(
  rows: PermissionRow[],
  text: string,
  opts: { hasAttachments: boolean; isCommand: boolean; held?: ReadonlySet<string> },
): ComposerCardRoute | null {
  const line = text.trim();
  if (!line && !opts.hasAttachments) return null;
  const question = composerQuestion(rows, opts.held);
  // The secret card is checked before the command exemption: a password that
  // starts with a slash is still a password.
  const secret = composerSecret(rows, opts.held);
  if (secret && !question) return { kind: "secret", id: secret.id, message: SECRET_REFUSED };
  if (opts.isCommand || question) return null;
  const shown = composerApprovals(rows, opts.held);
  const first = shown[0];
  if (!first) return null;
  // T3: the FIRST approval shown takes the line as feedback when it can —
  // here, a plan whose note fits what agent.py carries. Past that limit the
  // note could not go, so the plan is declined and the line follows instead.
  if (first.tool === PLAN_TOOL && line.length <= PLAN_NOTE_LIMIT) {
    if (opts.hasAttachments || !line) return { kind: "refuse", message: FEEDBACK_REFUSED };
    return { kind: "feedback", id: first.id, note: line };
  }
  return {
    kind: "decline",
    ids: shown.map((r) => ({
      id: r.id,
      card: r.tool === PLAN_TOOL ? "plan" : r.tool === ANSWERABLE_TOOL ? "question" : "permission",
    })),
  };
}

/** What carrying a route out needs: the controller's card doors and its state,
 *  the chat's `strand` (words back to the box), a notice, and the caller's own
 *  send for a line that goes on as a message. */
export interface ComposerCardDeps {
  controller: Pick<ChatController, "decidePlan" | "decidePermission" | "lastPostLanded" | "getState">;
  strand: (text: string) => void;
  notice: (message: string, tone?: "info" | "error") => void;
  /** Move focus into the open secret card's field. */
  focusCard: (id: string) => void;
  /** `followUp`: the run looks live, so the line goes into it; false once the
   *  run is idle and the line starts a new turn. The status is read right after
   *  the decide and `decide` never moves it (only a poll does), so a deny that
   *  ended the run still reads live here: the caller must send a follow-up that
   *  opens a fresh turn when the run is gone (`SendOptions.orStart`), which is
   *  what keeps the line from being lost either way. */
  send: (followUp: boolean) => void;
}

/**
 * Carry `route` out through the cards' own doors, nothing new on the wire: a
 * plan's feedback is its "Keep planning" with the note, a decline is each
 * card's Deny / Dismiss (`deny`, once) and then the line as an ordinary
 * message.
 *
 * A CARD THIS POST DID NOT SETTLE (the decide failed and the controller wrote
 * `sendError` on the row, or another answer won first-writer-wins) gets the
 * words handed back to the box — never lost, and never sent past a run that is
 * still blocked (T3 keeps the draft: "Send again when it's ready").
 */
export async function runComposerCardRoute(
  route: ComposerCardRoute,
  text: string,
  { controller, strand, notice, focusCard, send }: ComposerCardDeps,
): Promise<void> {
  if (route.kind === "secret") {
    // The words are not handed back: they may be the password, and the box's
    // draft was spent by the send that brought them here.
    notice(route.message, "info");
    focusCard(route.id);
    return;
  }
  if (route.kind === "refuse") {
    strand(text);
    notice(route.message);
    return;
  }
  if (route.kind === "feedback") {
    await controller.decidePlan(route.id, "deny", undefined, route.note);
    if (!controller.lastPostLanded(route.id)) strand(text);
    return;
  }
  for (const { id, card } of route.ids) {
    if (card === "plan") await controller.decidePlan(id, "deny");
    else await controller.decidePermission(id, "deny", "once");
    // THIS post's own verdict, not "the row has a decision": a click or an
    // earlier answer that won the race leaves a decision on the row too.
    if (!controller.lastPostLanded(id)) {
      strand(text);
      return;
    }
  }
  send(controller.getState().status !== "idle");
}
