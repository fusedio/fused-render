// WHAT POST /api/schedule IS OWED, out of the New task card (Akshil,
// 2026-11-29). Lifted out of NewJobModal unchanged so the chat composer's When
// pill schedules through the SAME builder the card does — a second copy would
// answer "which key does a rule ride with, when is a session continued" its own
// way the first time either grew a control. Pure: no React, no shell component,
// which is what lets `apps/claude` import it (scripts/check-boundaries.mjs).
// NewJobModal re-exports every name here, so its readers find them where they
// always did.
import { splitDraft } from "@platform/lib/drafts";
import type { RecurrenceRule, TaskAttachment, scheduleMessage } from "@platform/lib/api";

// One line of a block of prose, trimmed. Used to reduce a multi-line value to
// something an <input> can hold — it would strip the newlines anyway. It also
// used to answer "is this string the message I am about to send?" for
// sessionTitleOf; that question is the server's now, and answered by provenance
// rather than by comparing strings.
export function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

// How long a title derived from a first message is allowed to be. A name, not a
// summary: this is the whole point of step 3 — a 200-char first line (the
// server's own cap) is the duplication bug again in a longer field.
export const TITLE_MAX = 60;

// A first message reduced to a name: one line, clamped, cut on a word boundary.
// No ellipsis — the field is a NAME the user can edit, and "…" is punctuation
// they would have to delete. A single word longer than the clamp has no boundary
// to cut on, so it is cut hard; that is the only mid-word cut here.
export function shortTitle(text: string, max = TITLE_MAX): string {
  const line = firstLine(text);
  if (line.length <= max) return line;
  // max + 1 so a value whose max'th character is the space gets the whole word
  // before it rather than losing it.
  const boundary = line.slice(0, max + 1).lastIndexOf(" ");
  return (boundary > 0 ? line.slice(0, boundary) : line.slice(0, max)).trimEnd();
}

export function taskFieldsOf(text: string): {
  message: string; title: string; description: string;
} {
  return {
    message: text.trim(),
    title: shortTitle(text),
    description: splitDraft(text).description,
  };
}

// ---- The first message ---------------------------------------------------
// TITLE AND DESCRIPTION ARE ONE MESSAGE (Akshil, 2026-08-18). The card collects
// a name and a body, and what Claude is sent is both of them: the title as the
// first line, the description under it. Two reasons:
//
//   * the title is real instruction. "Update the changelog" is the whole task
//     most of the time, and a form that sent only the description threw that
//     sentence away — the user had typed the task and then had to type it again
//     underneath. That is what makes the description OPTIONAL now (saveEnabled);
//   * a message that opens with its own heading reads to Claude the way it reads
//     in the list: one titled instruction, not an anonymous paragraph.
//
// A BLANK LINE between them, which is the plainest heading there is in the
// markdown Claude is read in — a single newline would run the two together as
// one paragraph. Either side alone is sent alone: no leading blank line on a
// description-only message (a task from before this rule, re-saved), and no
// trailing one on a title-only task.
export function composeTaskMessage(title: string, description: string): string {
  const name = title.trim();
  const body = description.trim();
  if (!name) return body;
  if (!body) return name;
  return `${name}\n\n${body}`;
}

// The body POSTed to /api/schedule — api.ts's own parameter type, nothing
// added to it. That type models `title`, `description` and `new_task_each_run`
// itself, so this alias only names what the builder returns.
export type SchedulePayload = Parameters<typeof scheduleMessage>[0];

export function buildSchedulePayload(form: {
  target: string;
  // The SECOND field on the card: the task's DESCRIPTION, and — joined under
  // the title by `composeTaskMessage` — the second half of the first message
  // Claude is sent. OPTIONAL as of 2026-08-18: a task whose whole instruction
  // fits in its name ("Update the changelog") should not have to say it twice,
  // so an empty one is legal here and the composed message is the title alone.
  // It still rides the wire as `description` when it has content, because the
  // server stores the two separately and a task page with nothing under the
  // title would be the only alternative.
  message: string;
  // The FIRST field on the card, and the REQUIRED one (2026-08-17): a name for
  // the list, and — as of 2026-08-18 — the first line of what Claude is sent.
  // `saveEnabled` refuses Save on a blank one, so what reaches here is a name a
  // human accepted or typed. The wire contract is unchanged — the server still
  // names an untitled task from the transcript's `ai-title` (design §4) — so the
  // empty branch below stays as the honest fallback for a caller this form's
  // gate never saw.
  title: string;
  // The one box's raw text, when the caller has one (the card does). It IS what
  // Claude is sent, trimmed — `title`/`message` above then only name the task
  // and describe it (taskFieldsOf), and are not recomposed into the message.
  text?: string;
  when: string;
  // The structured rule the current choice means; null for a one-off and for
  // the legacy cron key, whose line is submitted verbatim instead.
  rule: RecurrenceRule | null;
  repeat: string;
  legacyCron: string;
  permission: string;
  // WHICH Claude the unattended run uses and how hard it thinks — the More
  // options row's two dropdowns (TASK_MODELS / TASK_EFFORTS in schedule-lib).
  //
  // "" is the default for both, and it means "don't send the key at all": the
  // server stores "" for "pass no flag" and the session then detects its own
  // defaults from the project, which is what every task did before these were
  // askable. Omitting rather than sending "" keeps the body the same shape it
  // has always had for the overwhelming majority of tasks, which is also what
  // makes the two easy to read in a stored entry — a `model` on the row means
  // somebody chose one.
  model: string;
  effort: string;
  // WHICH AGENT the runs use (docs/COPILOT_BACKEND.md D2). Always sent when
  // known — the server keeps a continued session's own regardless.
  backend?: string;
  // A CHAT HANDOFF's session: the conversation the composer was in when it
  // deep-linked here (?new=1&session_id=…). A one-off continues it; a repeat
  // refuses it, because a task that runs every day must not hijack the user's
  // open chat and compound its context forever.
  sessionId: string;
  // The task's OWN session, and the opposite case: the thread the entry being
  // edited LEARNED when its first run reported the session it ran in, which the
  // server marks as learned at that moment (`session_learned`). Editing is
  // cancel + re-create, so dropping this is how a chaining task silently
  // abandons everything it had built. It outranks a chat's id and survives a
  // repeat — unless the task forks every run below.
  learnedSessionId?: string;
  // Ticked: mint a fresh task — a fresh Claude session — per occurrence,
  // instead of the default, which is every run landing in this task's own
  // thread (design §6).
  newTaskEachRun: boolean;
  // The id of the entry being EDITED, and "" for a new task. An edit is cancel
  // + re-create, so the entry the user is looking at is about to stop existing
  // and a new one with a new id take its place — and a task that has not run yet
  // is NUMBERED on that entry id. Carrying it lets the server move the number
  // across rather than allocate a second one, which is what renamed TASK-078 to
  // TASK-079 when only its time had changed.
  replacesEntryId?: string;
  // The client-minted uuid of the DRAFT this form was autosaving into, or "" for
  // a card that never became one. Sent so the server deletes the draft in the
  // same request that creates the task: two round trips could half-fail and
  // leave a draft row sitting beside the task it had already become.
  draftId?: string;
  // THE CHAT RECORD THIS FORM IS, for a card opened from the composer's
  // Schedule button or from the Draft chip — the same key the card has been
  // autosaving onto. Sent so the server deletes that record in the same request
  // that creates the task, and moves its TASK number onto the new entry, exactly
  // as `draft_id` does for a task draft (contract §5, `draft_key`).
  //
  // THE TWO ARE ALTERNATIVES, not a pair: a card edits one record, and which
  // kind it is decides which key names it.
  draftKey?: string;
  // DID ANYONE PICK THIS TIME? False when the card was opened from the List or
  // the Board — where the when-row starts folded away — and the user never
  // touched it, so `when` is only the form's own default of "now". The task
  // still runs, and runs immediately; what changes is that the calendar knows
  // not to draw it (design: a plan, not a log). Absent means "yes, treat it as
  // planned", which is what every caller that is not this form means.
  timePicked?: boolean;
  // Uploaded task-shot paths, in attach order. Omitted from the wire when
  // empty, like every other optional here.
  images?: string[];
  // The SAME uploads with the two facts a path loses — the user's filename and
  // the kind the browser settled — in the same order. Sent beside `images`
  // rather than instead of it (D619): the fired run writes the chat's own
  // `<pane-shot>` block from these, so the task's turn shows receipt rows
  // (📄 name, a thumbnail) instead of a list of temp paths, and every reader
  // that only knows `images` keeps working.
  attachments?: TaskAttachment[];
}): SchedulePayload {
  const repeating = form.rule !== null || form.repeat === "cron";
  const trimmedTitle = form.title.trim();
  // The description, trimmed: the padding a textarea collects is not part of
  // what the task is about.
  const trimmedDescription = form.message.trim();
  // WHAT CLAUDE IS ACTUALLY SENT — title and description as one message, not
  // the description alone. See composeTaskMessage.
  const composed = form.text !== undefined
    ? form.text.trim()
    : composeTaskMessage(form.title, form.message);
  // WHICH session, if any, the re-created entry continues. The two sources are
  // treated oppositely:
  //   · the task's own (learned) id survives everything except a template that
  //     is meant to fork — an edit that dropped it would orphan the thread the
  //     task had been building, with nothing in the UI saying so;
  //   · a chat's id is continued only while the task stays a one-off.
  // A ticked "new task each run" refuses BOTH: that template mints a fresh
  // session per occurrence, so any id on it is a thread it must not resume.
  const carriesLearned =
    Boolean(form.learnedSessionId) && !(repeating && form.newTaskEachRun);
  const continued = carriesLearned
    ? (form.learnedSessionId ?? "")
    : form.learnedSessionId || repeating
      ? ""
      : form.sessionId;
  return {
    target: form.target.trim(),
    message: composed,
    // A rule rides WITH its anchor (`due` = the first run); the legacy cron
    // line replaces due exactly as it always did; a one-off is due alone.
    ...(form.rule
      ? { due: form.when, rule: form.rule }
      : form.repeat === "cron" && form.legacyCron
        ? { repeats: form.legacyCron }
        : { due: form.when }),
    permission_mode: form.permission,
    // Sent only when chosen — see `model`/`effort` on the form type above. An
    // edit re-states whatever the entry held, so a task's model survives the
    // cancel + re-create instead of quietly reverting to the default.
    ...(form.model ? { model: form.model } : {}),
    ...(form.effort ? { effort: form.effort } : {}),
    ...(form.backend ? { backend: form.backend } : {}),
    // An edit keeps what it cannot re-ask for — see `continued` above.
    ...(continued ? { session_id: continued } : {}),
    // …and re-states WHERE that id came from, so the re-created entry is still
    // marked as owning a learned thread. Without this the marker would die on
    // the first edit and the next one would read the id as a chat handoff —
    // which is the bug this replaced. Never sent for a chat's id: nothing has
    // learned anything yet.
    ...(continued && carriesLearned ? { session_learned: true } : {}),
    // Empty means "the server decides" for the title and "there isn't one" for
    // the description — in both cases the key is better left off the wire than
    // sent as "". The title's empty branch is not reachable from the form (Save
    // refuses a blank one); the description's is the ordinary case of a task
    // named well enough to need no body, and `message` above still carries the
    // title, so nothing empty reaches `schedule.create`.
    ...(trimmedTitle ? { title: trimmedTitle } : {}),
    ...(trimmedDescription ? { description: trimmedDescription } : {}),
    // Only ever sent on a repeating task: on a one-off there is no "each run"
    // for it to mean anything about.
    ...(repeating && form.newTaskEachRun ? { new_task_each_run: true } : {}),
    // Only ever sent as `true`, and only on a one-off: a repeat's anchor is a
    // time somebody chose by definition, and the server refuses the pairing
    // anyway. Left off the wire otherwise, like every other flag here.
    ...(!repeating && form.timePicked === false ? { immediate: true } : {}),
    // Only on an edit, and only as a non-empty string: a new task replaces
    // nothing, and the key is left off the wire rather than sent as "" for the
    // same reason `title` is.
    ...(form.replacesEntryId ? { replaces: form.replacesEntryId } : {}),
    ...(form.draftId ? { draft_id: form.draftId } : {}),
    ...(form.draftKey ? { draft_key: form.draftKey } : {}),
    ...(form.images && form.images.length ? { images: form.images } : {}),
    ...(form.attachments && form.attachments.length
      ? { attachments: form.attachments } : {}),
  };
}

/** What the edit form says when the server stored NOTHING for the new time
 *  (`POST /api/schedule` → `{skipped: true, entry: null}`): the usage-limit
 *  comeback is for the five-hour window only, so one moved five hours or more
 *  out is not booked. The original stays as it was. */
export const EDIT_NOT_BOOKED =
  "Not rescheduled — an automatic resume after a usage limit can't be booked five hours or more ahead. " +
  "The original time is kept.";

/** Did the create an edit makes book NOTHING (`skipped`, or no entry back)?
 *  Then the edit must not withdraw the original: an edit is create-then-cancel,
 *  and cancelling here left the person with neither (CodeRabbit #2749). */
export function editNotBooked(created: { entry?: unknown; skipped?: boolean } | null | undefined): boolean {
  return !created || created.skipped === true || created.entry == null;
}
