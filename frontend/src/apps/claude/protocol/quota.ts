// THE PLAN WINDOW, IN WORDS — what the card, the topbar pill and the comeback
// note say about a `Quota` (protocol/types.ts). Pure functions over an epoch and
// a clock, so the copy is pinned by tests rather than by a screenshot.
//
// The vocabulary is Claude Code's own: its TUI says "You've hit your session
// limit · resets 12:30am" and, while it waits, "Usage limit reached ·
// continuing automatically at 12:30am". A reader who has seen the CLI say it
// should recognise the same sentence here (Jakob's law), so these do not
// paraphrase it.
import type { Quota, Segment } from "./types";

/**
 * The fixed prompt the comeback sends. NOT the user's last message: the CLI's
 * own auto-continue "sends Claude a fixed prompt to pick the task up where it
 * stopped. It doesn't resend your last message" — resending would redo work
 * the turn had already done before the limit cut it off.
 */
export const CONTINUE_PROMPT =
  "Your usage limit has reset. Continue the task you were working on where it " +
  "stopped. Do not repeat steps that were already completed.";

/** The scheduled task's name in the Tasks list. */
export const CONTINUE_TITLE = "Continue after usage limit";

/** Seconds past the reset the comeback fires: the window reopens on the minute
 *  and a request landing exactly on it has been seen refused. */
export const CONTINUE_GRACE_S = 60;

/** THE FURTHEST AHEAD a reset may be for the comeback to be booked (Akshil,
 *  2026-12-07): the five-hour window. A weekly or monthly (usage-credit)
 *  limit resets days away, and a "continue" prompt parked on the calendar
 *  that long fired into a chat that had long gone on — one booked for Dec 31
 *  put a Done session under "in 24d". Those limits get the card with the
 *  reset time and Retry now, and nothing scheduled. schedule.py
 *  `COMEBACK_MAX_AHEAD_S` holds the server to the same line. */
export const COMEBACK_MAX_AHEAD_S = 5 * 3600;

/** Should this limit book the comeback — its reset less than five hours
 *  away (`COMEBACK_MAX_AHEAD_S`)? */
export function comebackWanted(quota: Quota, nowMs: number): boolean {
  return quota.resets_at * 1000 - nowMs < COMEBACK_MAX_AHEAD_S * 1000;
}

/**
 * ONE STEP OF A RETRY NOW PRESS'S LIFE (`ClaudeChat` `retryPressed`): the press
 * is spent once a turn that is the RETRY'S has run and ended. `held` — the
 * press's answer is still out, or the retry is still waiting in the queue
 * behind a turn already running — means any busy turn now is not the retry's,
 * so its end must not spend the press (Bugbot #2749: the card said "a
 * follow-up is scheduled" again between that turn and the retry).
 */
export function retryPressStep(
  seen: boolean,
  busy: boolean,
  held: boolean,
): { seen: boolean; spent: boolean } {
  if (held) return { seen: false, spent: false };
  if (busy) return { seen: true, spent: false };
  return { seen, spent: seen };
}

/** How long a Retry now press waits, unheld, for a busy turn before it is
 *  spent anyway: a press whose retry ran somewhere this chat never saw busy
 *  (or never ran) must not hide the card's "a follow-up is scheduled" line
 *  until the session changes. */
export const RETRY_PRESS_TIMEOUT_MS = 20_000;

/** Does the press's answer leave a run to wait for? An answer with no entry
 *  ("already retrying", a lost claim) started nothing of its own, so the
 *  press is spent at once. */
export function retryPressAwaits(res: { entry?: unknown } | null | undefined): boolean {
  if (!res || res.entry == null) return false;
  // A joined retry that was already answered (`turn` set) has no turn left
  // to wait for (D1707).
  const turn = (res.entry as { turn?: unknown }).turn;
  return !turn;
}

/** Should the press's timeout be running now (`RETRY_PRESS_TIMEOUT_MS`)? While
 *  the press is out, no busy turn has been seen for it, nothing is busy now,
 *  and it is not held (its answer still out, or queued behind another turn —
 *  `queuedRetryStep` watches that one). */
export function retryPressTimes(pressed: boolean, seen: boolean, busy: boolean, held: boolean): boolean {
  return pressed && !seen && !busy && !held;
}

/** What a Retry now press that QUEUED has seen of its entry in the schedule
 *  poll's pending ids (`queuedRetryStep`). `base` is the last set read (each
 *  successful lap brings a new one); `listed`, whether any lap listed it. */
export interface QueuedRetryWatch {
  base: ReadonlySet<string> | null;
  laps: number;
  listed: boolean;
}

/**
 * HAS THE QUEUED RETRY LEFT PENDING? Not on the press's own answer: the lap
 * that lists the new entry can land after it, and a turn busy in that gap is
 * not the retry's (Bugbot #2749). Gone once a lap that had listed it stops
 * listing it — or, for one no lap ever listed (it went at once), after two
 * fresh laps without it.
 */
export function queuedRetryStep(
  watch: QueuedRetryWatch,
  id: string,
  ids: ReadonlySet<string> | null,
): { watch: QueuedRetryWatch; gone: boolean } {
  if (ids === watch.base) return { watch, gone: false };
  if (ids?.has(id)) return { watch: { base: ids, laps: 0, listed: true }, gone: false };
  // AN ENTRY THE PRESS'S OWN SNAPSHOT ALREADY LISTED (a waiting retry run
  // again) was listed: the first lap that drops it is the one (Bugbot #2749).
  const listed = watch.listed || !!watch.base?.has(id);
  const laps = watch.laps + 1;
  return { watch: { base: ids, laps, listed }, gone: listed || laps >= 2 };
}

/** Whether this poll ended on the plan limit — the one case the comeback is for. */
export function limitHit(quota: Quota | null | undefined): quota is Quota {
  return !!quota && quota.status === "rejected" && quota.resets_at > 0;
}

/**
 * Is this failure text the PLAN'S usage limit — the clock, not a break? The
 * same two substrings agent.py `_account_error` / `_is_limit_error` match on,
 * so the live chat and a restored transcript retire the same rows. Narrower
 * than the trouble classifier's `limit` kind, which also files any Claude
 * "rate limit" / "quota" sentence there: a 429 on the API is a break and stays.
 */
export function isPlanLimitText(text: string | null | undefined): boolean {
  const low = (text || "").toLowerCase();
  // "your 5-hour limit" / "weekly limit": the CLI's newer "You've hit your 5-hour
  // limit · resets 9pm" and "…weekly limit…".
  return (
    ["usage limit", "session limit", "your 5-hour limit", "weekly limit"].some((w) => low.includes(w)) ||
    // A PER-MODEL limit: "You've hit your Fable limit · resets … Switch to
    // another model to continue." The model's name sits between the words.
    HIT_YOUR_LIMIT.test(low)
  );
}

/** "hit your <name> limit" — the CLI's per-model and per-window limit
 *  sentence ("hit your Claude Opus 4.5 limit"), the name at most 40 characters
 *  so prose that merely mentions a limit further on is not read as one. Never
 *  a "… rate limit" ("hit your API rate limit"): a 429 is a break, not the
 *  plan's limit. ONE PATTERN with the server's `_HIT_LIMIT_RE` (agent.py,
 *  schedule.py, tasks.py) and trouble.ts (D1707). */
export const HIT_YOUR_LIMIT = /\bhit your ([\w .-]{1,40}?)(?<!\brate) limit\b/i;

/**
 * THE MODEL A PER-MODEL LIMIT NAMES, lower-cased ("fable"), when the limit
 * text says so AND tells the reader to switch model; "" otherwise. Only then
 * is another model a way on: a plan window or a weekly cap stops every model.
 */
export function limitedModelOf(text: string | null | undefined): string {
  const said = text || "";
  if (!/switch to another model/i.test(said)) return "";
  const m = HIT_YOUR_LIMIT.exec(said);
  if (!m) return "";
  const name = m[1].toLowerCase();
  // The windows the CLI names the same way are not models.
  if (/session|usage|weekly|hour|daily|monthly/.test(name)) return "";
  return name;
}

/** The note the usage limit's fixed continue prompt shows in the prompt's
 *  place: the prompt is ours, not the reader's words, so it is never drawn as
 *  their bubble. "Continued", not "Retried": the same row is a timed
 *  comeback's as often as a Retry now's (D1707). */
export const CONTINUE_PROMPT_NOTE = "Continued after the usage limit";

/** Is this user row the comeback's / Retry now's fixed continue prompt? Spaces
 *  folded, so a transcript that re-wrapped it still matches. */
export function isContinuePrompt(text: string | null | undefined): boolean {
  if (!text) return false;
  return text.replace(/\s+/g, " ").trim() === CONTINUE_PROMPT.replace(/\s+/g, " ").trim();
}

/** The ISO instant the comeback is due. */
export function continueDue(quota: Quota): string {
  return new Date((quota.resets_at + CONTINUE_GRACE_S) * 1000).toISOString();
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "12:30am" / "3:45pm" — the CLI's own clock spelling, in the local zone. A
 * reset more than a day out (the weekly window) gets its weekday in front —
 * "Tue 3:11pm" — because a bare clock five days away reads as today.
 */
export function clockText(epochS: number, nowMs: number = Date.now()): string {
  const d = new Date(epochS * 1000);
  let h = d.getHours();
  const m = d.getMinutes();
  const suffix = h >= 12 ? "pm" : "am";
  h = h % 12;
  if (h === 0) h = 12;
  const clock = h + ":" + (m < 10 ? "0" : "") + m + suffix;
  const ahead = epochS * 1000 - nowMs;
  // A WEEK OR MORE OUT (a monthly usage-credit reset, which books no comeback
  // and so is the card's ordinary case) a weekday names the wrong week, so it
  // gets its date: "Dec 31 6:20pm" — the CLI's own red line says the date too.
  if (ahead > 6 * 24 * 3600 * 1000) return MONTHS[d.getMonth()] + " " + d.getDate() + " " + clock;
  return ahead > 24 * 3600 * 1000 ? DAYS[d.getDay()] + " " + clock : clock;
}

/** "in 2h 14m" / "in 3m" / "in 6d 4h" / "any moment now" — the distance to the reset. */
export function untilText(epochS: number, nowMs: number): string {
  const secs = epochS - nowMs / 1000;
  if (secs < 60) return "any moment now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return "in " + mins + "m";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  // Days past a day: "in 576h" is no distance anyone reads (a weekly or
  // monthly reset, which the card shows with no comeback behind it).
  if (h >= 24) {
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return "in " + d + "d" + (rh ? " " + rh + "h" : "");
  }
  return "in " + h + "h" + (m ? " " + m + "m" : "");
}

/** The card's explanation for a limit hit, with the reset the CLI reported. */
export function limitExplain(quota: Quota, nowMs: number, scheduled: boolean): string {
  const when = clockText(quota.resets_at) + " (" + untilText(quota.resets_at, nowMs) + ")";
  const head = "Nothing is broken — your plan's usage is spent for now. It resets at " + when + ".";
  return scheduled
    ? head + " A follow-up is scheduled to continue this task then; cancel it from the row below."
    : head;
}

/** The note row the comeback leaves in the log — the CLI's own wait line. */
export function continueNote(quota: Quota): string {
  return "Usage limit reached · continuing automatically at " + clockText(quota.resets_at);
}

/**
 * WHEN A REPLY HAPPENED, BY ITS OWN EVIDENCE — epoch MILLISECONDS, for the
 * comeback sweep's "did this reply land after the booking?"
 * (`run-controller.sweepComebacks`). The newest clock its segments carry (the
 * transcript's own row times), else the server's stamp of when the turn
 * opened (`PollResponse.turn_started_at`, seconds), else undefined — and then
 * the reply cancels no booking on time alone. NEVER the moment the page
 * received it: a delayed poll replaying output from before the limit is
 * received after another window's booking, and dated by receipt it cancelled
 * that booking (CodeRabbit #2749).
 */
export function replyEventMs(segs: readonly Segment[], turnStartedAt: number | null | undefined): number | undefined {
  let newest = 0;
  for (const sg of segs) {
    const clock = sg as { ts?: number; ended?: number };
    for (const v of [clock.ts, clock.ended]) if (typeof v === "number" && v > newest) newest = v;
  }
  if (newest > 0) return newest * 1000;
  const opened = Number(turnStartedAt || 0);
  return opened > 0 ? opened * 1000 : undefined;
}

/**
 * THE MODEL A PER-MODEL LIMIT'S "Switch model" OFFERS (`limitedModelOf`): the
 * strongest other model the composer lists — the lists run cheapest first, so
 * the search runs from the end — never the limited one, matched by id or by
 * label ("Fable"). null when the composer offers nothing else.
 */
export function switchModelFor(
  limited: string,
  models: readonly { id: string; label: string }[],
): { id: string; label: string } | null {
  const want = limited.toLowerCase();
  if (!want) return null;
  // "claude opus 4.5" (the CLI's full name) is the model labelled "Opus 4.5".
  const isLimited = (m: { id: string; label: string }) =>
    m.id.toLowerCase() === want ||
    m.label.toLowerCase() === want ||
    m.id.toLowerCase().includes("-" + want + "-") ||
    (!!m.label && want.includes(m.label.toLowerCase()));
  for (let i = models.length - 1; i >= 0; i--) {
    const m = models[i]!;
    if (!isLimited(m)) return m;
  }
  return null;
}
