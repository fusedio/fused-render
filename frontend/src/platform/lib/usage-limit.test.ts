// A SESSION THE PLAN'S USAGE LIMIT STOPPED, IN WORDS — and on the four surfaces
// that say them: the Tasks List row, the Board card, the Cards wall and the top
// of the chat itself.
//
// The lane and the ring are BLOCKED's, unchanged, because nothing is moving and
// nothing will move by itself. What these tests hold still is the one clause
// that separates this row from the runs beside it that actually broke: what
// stopped it, and when it starts again.
import { describe, expect, it } from "bun:test";
import {
  isUsageLimited,
  parseLimitMarker,
  plausibleReset,
  readableLimitText,
  resetClock,
  resetPhrase,
  resumesClock,
  usageLimitBanner,
  usageLimitCaption,
  usageLimitStatusWord,
  USAGE_LIMIT_REASON,
} from "./usage-limit";

/** 4:00 AM on the machine running this suite — built from local parts, so the
 *  assertion is about the WORDS and never about the zone. */
const at = (h: number, m = 0) =>
  Math.floor(new Date(2026, 8, 12, h, m, 0, 0).getTime() / 1000);

const limited = (over: Record<string, unknown> = {}) => ({
  status: "blocked",
  blocked_reason: USAGE_LIMIT_REASON,
  resumes_at: at(4),
  ...over,
});

describe("which rows are paused rather than broken", () => {
  it("is the REASON, in whatever lane the row is in", () => {
    expect(isUsageLimited(limited())).toBe(true);
    // `blocked` alone is every kind of not-moving, and a run that BROKE is the
    // common one.
    expect(isUsageLimited({ status: "blocked", blocked_reason: "failed" })).toBe(false);
    expect(isUsageLimited({ status: "blocked" })).toBe(false);
    expect(isUsageLimited(null)).toBe(false);
    expect(isUsageLimited(undefined)).toBe(false);
  });

  it("still says so when the limited session's FOLDER is held", () => {
    // Bugbot PR #1124. The status was half the test, and a limited session
    // waiting on a busy folder is filed `queued` — so the chat's own header went
    // silent about the one thing that had stopped it. The server clears
    // `blocked_reason` the moment an ordinary answer lands, so the reason alone
    // is the whole fact.
    expect(isUsageLimited(limited({ status: "queued" }))).toBe(true);
    expect(usageLimitStatusWord(limited({ status: "queued" }))).toBe(
      "paused \u00b7 resumes 4:00 AM",
    );
  });
});

describe("the clock the window reopens on", () => {
  it("is the reader's own, spelled `4:00 AM`", () => {
    expect(resumesClock(at(4))).toBe("4:00 AM");
    expect(resumesClock(at(4, 5))).toBe("4:05 AM");
    expect(resumesClock(at(16, 30))).toBe("4:30 PM");
    // The two hours a 12-hour clock gets wrong if it just takes a remainder.
    expect(resumesClock(at(0, 7))).toBe("12:07 AM");
    expect(resumesClock(at(12))).toBe("12:00 PM");
  });

  it("says NOTHING when the server named no instant", () => {
    // 0, absent and unreadable are one answer — "the server could not say" —
    // and the caller drops the clause rather than printing a clock nobody can
    // trust.
    expect(resumesClock(0)).toBe("");
    expect(resumesClock(undefined)).toBe("");
    expect(resumesClock(null)).toBe("");
    expect(resumesClock(Number.NaN)).toBe("");
    expect(resumesClock(-5)).toBe("");
  });
});

describe("the two sentences", () => {
  it("names the cause on a ROW — `Usage limit · resumes 4:00 AM`", () => {
    expect(usageLimitCaption(limited())).toBe("Usage limit · resumes 4:00 AM");
    // With no instant, the clause goes and the name stays: "it is the plan, not
    // a crash" is the half the reader most needs.
    expect(usageLimitCaption(limited({ resumes_at: 0 }))).toBe("Usage limit");
    // …and nothing at all on every other row, so the surfaces draw no line.
    expect(usageLimitCaption({ status: "blocked", blocked_reason: "failed" })).toBe("");
    expect(usageLimitCaption({ status: "queued" })).toBe("");
  });

  it("says `paused · resumes 4:00 AM` at the top of the CHAT", () => {
    // Inside the conversation the question is "why is nothing happening", and
    // the answer is "it will start again by itself, then". The cause is named on
    // the row instead, where it has other tasks to be told apart from.
    expect(usageLimitStatusWord(limited())).toBe("paused · resumes 4:00 AM");
    expect(usageLimitStatusWord(limited({ resumes_at: 0 }))).toBe("paused");
    expect(usageLimitStatusWord({ status: "in_progress" })).toBe("");
  });
});

// D1695 / QA tasks-13: the older CLI's "Claude AI usage limit reached|<epoch>"
// was printed as it came, `|9999999999` included.
describe("the raw limit marker is read, never printed", () => {
  const now = new Date(2026, 8, 12, 13, 0, 0, 0).getTime();
  const inTwoHours = Math.floor(now / 1000) + 2 * 3600 + 15 * 60; // 3:15 PM

  it("parses the epoch after the pipe, and calls the placeholder unknown", () => {
    expect(parseLimitMarker("Claude AI usage limit reached|" + inTwoHours, now)).toBe(inTwoHours);
    expect(parseLimitMarker("Claude AI usage limit reached|9999999999", now)).toBe(0);
    expect(parseLimitMarker("Claude AI usage limit reached|", now)).toBe(0);
    expect(parseLimitMarker("Claude AI usage limit reached|12", now)).toBe(0);
    // Inside `_account_error`'s rewrite, in its parenthetical.
    expect(parseLimitMarker("Your Claude plan's usage limit was reached. Help: https://x/#t-limit (Claude AI usage limit reached|9999999999)", now)).toBe(0);
    // No marker at all: not a limit line this reads.
    expect(parseLimitMarker("You've hit your session limit · resets 7:20pm", now)).toBeNull();
    expect(parseLimitMarker("", now)).toBeNull();
  });

  it("reads the marker out in words", () => {
    expect(readableLimitText("Claude AI usage limit reached|9999999999", now)).toBe(
      "Claude AI usage limit reached · reset time unknown",
    );
    expect(readableLimitText("Claude AI usage limit reached|" + inTwoHours, now)).toBe(
      "Claude AI usage limit reached · resets 3:15 PM",
    );
    expect(readableLimitText("Claude AI usage limit reached|" + (Math.floor(now / 1000) - 60), now)).toBe(
      "Claude AI usage limit reached · has reset",
    );
    // Anything else is left exactly as it was.
    expect(readableLimitText("API Error: 500 a|1234567890", now)).toBe("API Error: 500 a|1234567890");
  });

  it("a reset no plan window could be is no time", () => {
    expect(plausibleReset(9999999999, now)).toBe(0);
    expect(plausibleReset(0, now)).toBe(0);
    expect(plausibleReset(Number.NaN, now)).toBe(0);
    expect(plausibleReset(inTwoHours, now)).toBe(inTwoHours);
    expect(resetPhrase(null, now)).toBe("reset time unknown");
  });

  it("names the day once the reset is not today's", () => {
    const tomorrow = Math.floor(new Date(2026, 8, 13, 9, 30).getTime() / 1000);
    expect(resetClock(tomorrow, now)).toMatch(/^[A-Z][a-z]{2} 9:30 AM$/);
    const farOut = Math.floor(new Date(2026, 9, 1, 9, 30).getTime() / 1000);
    expect(resetClock(farOut, now)).toBe("Oct 1, 9:30 AM");
  });
});

describe("the limited task's banner", () => {
  // The clause after the dot is kept whole with no-break spaces; read it with
  // plain ones.
  const plain = (b: { line: string; detail: string }) => ({ ...b, line: b.line.replace(/\u00a0/g, " ") });
  const now = new Date(2026, 8, 12, 13, 0, 0, 0).getTime();
  const s = Math.floor(now / 1000);

  it("says what happened, when it resets and what Retry now does", () => {
    const b = plain(usageLimitBanner({ resetsAt: s + 3 * 3600 }, now));
    expect(b.line).toBe("Usage limit reached · resets 4:00 PM");
    expect(b.detail).toBe("Retry now continues this task where it stopped, once the limit resets or after switching Claude accounts.");
  });

  it("with the continuation booked, says it picks up by itself", () => {
    const b = plain(usageLimitBanner({ resetsAt: s + 3 * 3600, resumesAt: s + 3 * 3600 + 60 }, now));
    expect(b.line).toBe("Usage limit reached · resets 4:00 PM");
    expect(b.detail).toBe("It continues by itself then. Retry now continues it sooner — e.g. after switching Claude accounts.");
    // No reset from the CLI: the booked time stands in.
    expect(plain(usageLimitBanner({ resumesAt: s + 3600 }, now)).line).toBe("Usage limit reached · continues by itself at 2:00 PM");
  });

  it("says plainly when the reset time is not known — the placeholder included", () => {
    for (const resetsAt of [0, 9999999999, null]) {
      expect(plain(usageLimitBanner({ resetsAt }, now)).line).toBe("Usage limit reached · reset time unknown");
    }
  });

  it("a reset already behind says so", () => {
    const b = plain(usageLimitBanner({ resetsAt: s - 60 }, now));
    expect(b.line).toBe("Usage limit reached · the limit has reset");
    expect(b.detail).toBe("Retry now continues this task where it stopped.");
  });
});
