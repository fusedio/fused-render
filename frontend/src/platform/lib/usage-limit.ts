// A SESSION THE PLAN'S USAGE LIMIT STOPPED, IN WORDS — "Usage limit · resumes
// 4:00 AM" on a task row, "paused · resumes 4:00 AM" at the top of its chat.
//
// WHY IT IS NOT "blocked". The server files a usage-limited session under
// `blocked` (`Task.status`) with `blocked_reason: "usage_limit"` and the instant
// the window reopens in `resumes_at`, because for every view that sorts and
// colours by lane it IS blocked: nothing is moving and nothing will move by
// itself. But "Blocked" is the word this app uses for work that BROKE, and this
// did not break — it is waiting for a clock, and the clock is known. So the lane
// and the ring stay exactly as they are (red, Blocked, beside the runs that
// failed) and the CAPTION says the one thing that makes this row different from
// the failures around it: what stopped it, and when it starts again.
//
// PURE, AND IN PLATFORM, for `lib/queue.ts`'s reason: the Tasks List, the Board
// card and the Cards wall are shell, the chat's header is an app, and an app may
// not import shell (scripts/check-boundaries.mjs). One wording, one module, both
// layers.

/** The value `Task.blocked_reason` carries for a session the plan's limit
 *  stopped. The server's word, restated here so no surface types the string. */
export const USAGE_LIMIT_REASON = "usage_limit";

/** The row fields this reads — the subset of `Task` that says "stopped on the
 *  limit, and when it comes back". A caller holding a pulse row rather than a
 *  listing row can ask the same question of it. */
export interface UsageLimitFacts {
  status?: string;
  blocked_reason?: string | null;
  /** Epoch SECONDS the plan's window reopens, as the CLI reported it
   *  (`rate_limit_event.resetsAt`). 0 or absent is an honest "the server could
   *  not say", and then the sentence stops after "Usage limit". */
  resumes_at?: number | null;
}

/**
 * Is this row a session the plan's usage limit stopped?
 *
 * THE REASON, AND THE STATUS IS NOT ASKED (Bugbot PR #1124). `blocked` was half
 * the test on the theory that a reason left on a moving row is a leftover — and
 * the server does not leave one: `blocked_reason` is derived on every listing
 * off the message the status is read from, and it is `""` the moment an
 * ordinary answer lands (routers/tasks.py `_row`). What the extra half actually
 * did was lose the fact in the one place the reader is standing: a limited
 * session whose FOLDER is held is filed `queued`, not `blocked`, and the chat's
 * header went back to saying nothing at all about a run that cannot move.
 *
 * One field, one meaning, every lane.
 */
export function isUsageLimited(facts: UsageLimitFacts | null | undefined): boolean {
  if (!facts) return false;
  return (facts.blocked_reason || "") === USAGE_LIMIT_REASON;
}

/**
 * "4:00 AM" — the reopening instant on the reader's own clock.
 *
 * SPELLED HERE rather than through `toLocaleTimeString`, so the words are the
 * same in every runtime a test and a browser can disagree about — and so this
 * module can be pinned by a string rather than by whatever locale the machine
 * running the suite happens to hold. The ZONE is still the reader's: the hour
 * and minute come off a local `Date`.
 *
 * "" for 0, for absent and for anything unreadable, which is what lets the
 * callers below drop the clause instead of printing a clock nobody can trust.
 */
export function resumesClock(epochSeconds: number | null | undefined): string {
  const at = Number(epochSeconds ?? 0);
  if (!Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const mins = d.getMinutes();
  const hours = d.getHours();
  const suffix = hours >= 12 ? "PM" : "AM";
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${mins < 10 ? "0" : ""}${mins} ${suffix}`;
}

/** The clause both sentences end with — " · resumes 4:00 AM", or "" when the
 *  server named no instant. */
function resumesClause(facts: UsageLimitFacts): string {
  const clock = resumesClock(facts.resumes_at);
  return clock ? ` · resumes ${clock}` : "";
}

/**
 * THE ROW'S CAPTION — "Usage limit · resumes 4:00 AM".
 *
 * Named rather than explained: a reader scanning the Blocked lane needs to know
 * which of these rows is a failure and which is a clock, and two words do it.
 * "" on every other row, so the caller draws nothing rather than an empty line.
 */
export function usageLimitCaption(facts: UsageLimitFacts | null | undefined): string {
  if (!isUsageLimited(facts)) return "";
  return "Usage limit" + resumesClause(facts as UsageLimitFacts);
}

/**
 * THE CHAT HEADER'S WORD — "paused · resumes 4:00 AM", where a live chat says
 * "running".
 *
 * PAUSED, not "Usage limit": the header is about THIS conversation and the
 * reader is inside it, where the question is "why is nothing happening" and the
 * answer is "it will start again by itself, at this time". The row's caption is
 * read across a list of other tasks, where naming the cause is what tells it
 * apart from the failures beside it.
 */
export function usageLimitStatusWord(facts: UsageLimitFacts | null | undefined): string {
  if (!isUsageLimited(facts)) return "";
  return "paused" + resumesClause(facts as UsageLimitFacts);
}

/**
 * RETRY NOW — the one press every surface showing the pause offers (Akshil,
 * 2026-11-23: "I can switch Claude accounts and then the limit-reset wait is
 * gone"). It sends the continue prompt now (`api.retryAfterLimit`); the booked
 * comeback stays until a reply retires it, so pressing it while still limited
 * costs nothing but the attempt. One label and one hint, so the chat's banner,
 * its limit card and the task row say the same thing.
 *
 * ONE ACTION, ONE LABEL (D1695; owner, 2026-12-15: "this was an edge case,
 * handle this, give proper instruction and best UX"). The red chat's banner
 * used to offer a second "Retry" on a limited task that RESENT the message
 * — a different press under a near-identical word. A limited task's banner
 * now carries this press, and only it.
 */
export const LIMIT_RETRY_LABEL = "Retry now";
export const LIMIT_RETRY_BUSY = "Retrying…";
export const LIMIT_RETRY_HINT =
  "Continue this task where it stopped, without waiting for the reset — e.g. after switching Claude accounts";

// ---- the reset, read honestly (D1695; QA tasks-13) ---------------------------

/** The furthest ahead a reset can plausibly be. Claude's windows are five
 *  hours and seven days, a monthly usage credit about thirty-one; anything
 *  past this is a number that is not a time — the CLI's `|9999999999`
 *  placeholder (the year 2286) is the one seen. */
const RESET_MAX_AHEAD_S = 62 * 24 * 3600;

/** Before this an epoch is a stray small number, not a reset (2001-09-09). */
const RESET_MIN_EPOCH_S = 1_000_000_000;

/**
 * The reset as an epoch the reader can be told, or 0 for "not known": absent,
 * unreadable, absurdly small, or further ahead than any plan window
 * (`RESET_MAX_AHEAD_S`). A reset in the PAST is kept — "it has reset" is a
 * true and useful thing to say.
 */
export function plausibleReset(epochSeconds: number | null | undefined, nowMs: number = Date.now()): number {
  const at = Number(epochSeconds ?? 0);
  if (!Number.isFinite(at) || at < RESET_MIN_EPOCH_S) return 0;
  if (at * 1000 - nowMs > RESET_MAX_AHEAD_S * 1000) return 0;
  return Math.floor(at);
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "4:15 PM", "Tue 4:15 PM" or "Dec 31, 4:15 PM" — a reset on the reader's
 * own clock. `resumesClock`'s spelling, with the day in front once the reset
 * is not today's: a bare clock five days out reads as this afternoon.
 */
export function resetClock(epochSeconds: number, nowMs: number = Date.now()): string {
  const clock = resumesClock(epochSeconds);
  if (!clock) return "";
  const d = new Date(epochSeconds * 1000);
  const ahead = epochSeconds * 1000 - nowMs;
  if (ahead > 6 * 24 * 3600 * 1000) return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${clock}`;
  if (ahead > 0 && new Date(nowMs).toDateString() !== d.toDateString()) return `${DAYS[d.getDay()]} ${clock}`;
  return clock;
}

/**
 * THE CLI'S OLDER LIMIT LINE CARRIES ITS RESET AFTER A PIPE —
 * "Claude AI usage limit reached|1751200000" — and that pipe and number were
 * printed as they came, `|9999999999` included (QA tasks-13). The marker is
 * the words "limit reached", a pipe and digits.
 */
const LIMIT_MARKER = /(limit reached)\s*\|\s*(\d*)/gi;

/** The reset a "…limit reached|<epoch>" line carries: an epoch, 0 when the
 *  number is no time (`plausibleReset`), null when the text has no marker. */
export function parseLimitMarker(text: string | null | undefined, nowMs: number = Date.now()): number | null {
  LIMIT_MARKER.lastIndex = 0;
  const m = LIMIT_MARKER.exec(String(text || ""));
  LIMIT_MARKER.lastIndex = 0;
  if (!m) return null;
  return plausibleReset(Number(m[2] || 0), nowMs);
}

/** "resets 4:15 PM", "has reset" or "reset time unknown" — the reset in the
 *  clause every limit sentence here ends with. */
export function resetPhrase(epochSeconds: number | null | undefined, nowMs: number = Date.now()): string {
  const at = plausibleReset(epochSeconds, nowMs);
  if (!at) return "reset time unknown";
  if (at * 1000 <= nowMs) return "has reset";
  return `resets ${resetClock(at, nowMs)}`;
}

/** The text with every "…limit reached|<n>" marker read out: "Claude AI
 *  usage limit reached · resets 4:15 PM" (or "· reset time unknown"). Text
 *  without one comes back unchanged. */
export function readableLimitText(text: string, nowMs: number = Date.now()): string {
  if (!text) return text;
  return text.replace(LIMIT_MARKER, (_all, words: string, digits: string) => {
    return `${words} · ${resetPhrase(Number(digits || 0), nowMs)}`;
  });
}

/** What the limited task's banner knows: the reset (`resetsAt`, the CLI's
 *  own number off the failed turn — 0 when it gave none) and when the booked
 *  continuation runs (`Task.resumes_at`, 0 for none). */
export interface UsageLimitBannerFacts {
  resetsAt?: number | null;
  resumesAt?: number | null;
}

/**
 * THE LIMITED TASK'S BANNER, IN WORDS (D1695): what happened and when it
 * resets on the first line, what Retry now does on the second.
 *
 *   "Usage limit reached · resets 4:15 PM"
 *   "It continues by itself then. Retry now continues it sooner — e.g. after
 *    switching Claude accounts."
 *
 * The reset is the CLI's number when it gave one; else the booked
 * continuation's time stands in ("continues by itself at 4:16 PM"); else it
 * says plainly that the time is not known, never a clock it cannot trust.
 */
export function usageLimitBanner(facts: UsageLimitBannerFacts, nowMs: number = Date.now()): { line: string; detail: string } {
  const reset = plausibleReset(facts.resetsAt, nowMs);
  const auto = plausibleReset(facts.resumesAt, nowMs);
  const autoAhead = auto > 0 && auto * 1000 > nowMs;
  // The clause after the dot never breaks inside itself ("resets 2:52 /
  // PM"): it wraps to the next line whole.
  const head = "Usage limit reached · ";
  const keep = (clause: string) => clause.replace(/ /g, "\u00a0");
  const sooner = "Retry now continues it sooner — e.g. after switching Claude accounts.";
  if (reset && reset * 1000 <= nowMs) {
    return { line: head + keep("the limit has reset"), detail: "Retry now continues this task where it stopped." };
  }
  if (reset) {
    return {
      line: head + keep(`resets ${resetClock(reset, nowMs)}`),
      detail: autoAhead
        ? "It continues by itself then. " + sooner
        : "Retry now continues this task where it stopped, once the limit resets or after switching Claude accounts.",
    };
  }
  if (autoAhead) {
    return { line: head + keep(`continues by itself at ${resetClock(auto, nowMs)}`), detail: sooner };
  }
  return {
    line: head + keep("reset time unknown"),
    detail: "Retry now continues this task where it stopped, once the limit resets or after switching Claude accounts.",
  };
}
