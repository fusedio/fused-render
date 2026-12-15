import { describe, expect, test } from "bun:test";

import {
  CONTINUE_GRACE_S,
  clockText,
  comebackWanted,
  continueDue,
  continueNote,
  limitExplain,
  limitHit,
  queuedRetryStep,
  replyEventMs,
  retryPressAwaits,
  retryPressStep,
  retryPressTimes,
  untilText,
  isPlanLimitText,
  limitResetOf,
} from "./quota";
import type { Turn } from "./controller-api";
import type { Quota } from "./types";

// 2026-09-10T18:30:00Z — the reset off the real 429 (run 20260910-195317).
const RESET = 1789066800;

function q(over: Partial<Quota> = {}): Quota {
  return {
    status: "allowed",
    type: "five_hour",
    resets_at: RESET,
    utilization: null,
    windows: {
      five_hour: { utilization: 0.17, resets_at: RESET },
      seven_day: { utilization: 0.06, resets_at: RESET + 6 * 86400 },
    },
    ...over,
  };
}

describe("limitHit", () => {
  test("only a rejected window with a reset counts", () => {
    expect(limitHit(q({ status: "rejected" }))).toBe(true);
    expect(limitHit(q({ status: "allowed_warning" }))).toBe(false);
    expect(limitHit(q({ status: "rejected", resets_at: 0 }))).toBe(false);
    expect(limitHit(null)).toBe(false);
    expect(limitHit(undefined)).toBe(false);
  });
});

describe("comebackWanted", () => {
  test("only a reset less than five hours away books the comeback", () => {
    const now = RESET * 1000;
    expect(comebackWanted(q({ resets_at: RESET + 4 * 3600 + 59 * 60 }), now)).toBe(true);
    expect(comebackWanted(q({ resets_at: RESET + 5 * 3600 }), now)).toBe(false);
    expect(comebackWanted(q({ type: "seven_day", resets_at: RESET + 4 * 86400 }), now)).toBe(false);
    expect(comebackWanted(q({ type: "overage", resets_at: RESET + 24 * 86400 }), now)).toBe(false);
  });
});

describe("continueDue", () => {
  test("is the reset plus the grace, as an ISO instant", () => {
    expect(continueDue(q())).toBe(new Date((RESET + CONTINUE_GRACE_S) * 1000).toISOString());
  });
});

describe("clockText", () => {
  test("spells the CLI's own clock: h:mmam/pm, no leading zero, local zone", () => {
    const d = new Date(RESET * 1000);
    const h = d.getHours() % 12 || 12;
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ap = d.getHours() >= 12 ? "pm" : "am";
    expect(clockText(RESET)).toBe(`${h}:${mm}${ap}`);
  });
  test("a reset more than a day out carries its weekday", () => {
    const now = RESET * 1000;
    expect(clockText(RESET + 5 * 86400, now)).toMatch(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{1,2}:\d{2}[ap]m$/);
    expect(clockText(RESET + 3600, now)).toMatch(/^\d{1,2}:\d{2}[ap]m$/);
  });
  test("a week or more out carries its date, not a weekday", () => {
    const now = RESET * 1000;
    const d = new Date((RESET + 24 * 86400) * 1000);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    expect(clockText(RESET + 24 * 86400, now)).toStartWith(months[d.getMonth()] + " " + d.getDate() + " ");
  });
  test("midnight is 12:xxam, noon 12:xxpm", () => {
    const local = (h: number) => new Date(2026, 0, 1, h, 5).getTime() / 1000;
    expect(clockText(local(0))).toBe("12:05am");
    expect(clockText(local(12))).toBe("12:05pm");
  });
});

describe("untilText", () => {
  const now = RESET * 1000;
  test("under a minute is 'any moment now'", () => {
    expect(untilText(RESET, now - 30_000)).toBe("any moment now");
    expect(untilText(RESET, now + 60_000)).toBe("any moment now");
  });
  test("minutes, then hours and minutes", () => {
    expect(untilText(RESET, now - 3 * 60_000)).toBe("in 3m");
    expect(untilText(RESET, now - (2 * 3600 + 14 * 60) * 1000)).toBe("in 2h 14m");
    expect(untilText(RESET, now - 3 * 3600 * 1000)).toBe("in 3h");
  });
  test("days past a day — a weekly or monthly reset", () => {
    expect(untilText(RESET, now - (24 * 86400 + 30 * 60) * 1000)).toBe("in 24d");
    expect(untilText(RESET, now - (6 * 86400 + 4 * 3600) * 1000)).toBe("in 6d 4h");
  });
});

describe("limitExplain", () => {
  const now = RESET * 1000 - 3 * 60_000;
  test("names the reset and, once scheduled, the follow-up row", () => {
    const plain = limitExplain(q({ status: "rejected" }), now, false);
    expect(plain).toContain("It resets at " + clockText(RESET) + " (in 3m).");
    expect(plain).not.toContain("follow-up");
    const scheduled = limitExplain(q({ status: "rejected" }), now, true);
    expect(scheduled).toContain("A follow-up is scheduled to continue this task then");
  });
  test("a reset weeks out reads as a date and days, the same on the live and the restored card", () => {
    const far = Math.floor(Date.now() / 1000) + 24 * 86400 + 600;
    const text = limitExplain(q({ status: "rejected", type: "overage", resets_at: far }), Date.now(), false);
    expect(text).toMatch(/It resets at (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{1,2}:\d{2}[ap]m \(in 24d\)\./);
    expect(text).not.toContain("follow-up");
  });
});

describe("continueNote", () => {
  test("is the CLI's wait line", () => {
    expect(continueNote(q())).toBe(
      "Usage limit reached · continuing automatically at " + clockText(RESET),
    );
  });
});

describe("replyEventMs", () => {
  test("the reply's own clock — newest segment time, else the turn's opening — never receipt", () => {
    expect(replyEventMs([{ kind: "text", text: "a", ts: 100, ended: 120 }, { kind: "text", text: "b", ts: 110 }], 50)).toBe(
      120_000,
    );
    expect(replyEventMs([{ kind: "text", text: "live delta" }], 90)).toBe(90_000);
    expect(replyEventMs([], 0)).toBeUndefined();
    expect(replyEventMs([], undefined)).toBeUndefined();
  });
});

describe("a Retry now press no turn answers", () => {
  test("an answer with no entry (already retrying, a lost claim) is spent at once", () => {
    expect(retryPressAwaits({ entry: null })).toBe(false);
    expect(retryPressAwaits({})).toBe(false);
    expect(retryPressAwaits(null)).toBe(false);
    expect(retryPressAwaits({ entry: { id: "e1", state: "pending" } })).toBe(true);
  });

  test("the timeout runs only while pressed, unheld, idle and no turn seen", () => {
    // Held with the queue off: the answer is in, nothing busy, nothing seen.
    expect(retryPressTimes(true, false, false, false)).toBe(true);
    expect(retryPressTimes(false, false, false, false)).toBe(false);
    // A busy turn stops it; one already seen leaves the press to its end.
    expect(retryPressTimes(true, false, true, false)).toBe(false);
    expect(retryPressTimes(true, true, false, false)).toBe(false);
    // The answer still out, or the retry queued behind a turn: not yet.
    expect(retryPressTimes(true, false, false, true)).toBe(false);
  });
});

describe("retryPressStep", () => {
  test("a turn already running when the retry queues behind it does not spend the press", () => {
    // Pressed while another turn ran: the retry is held in the queue.
    let st = retryPressStep(false, true, true);
    expect(st).toEqual({ seen: false, spent: false });
    // That turn ends, the retry still waits: not spent.
    st = retryPressStep(st.seen, false, true);
    expect(st.spent).toBe(false);
    // The retry leaves the queue and runs, then ends: spent.
    st = retryPressStep(st.seen, true, false);
    expect(st).toEqual({ seen: true, spent: false });
    expect(retryPressStep(st.seen, false, false)).toEqual({ seen: true, spent: true });
  });

  test("a retry that runs at once is spent when its turn ends", () => {
    const st = retryPressStep(false, true, false);
    expect(retryPressStep(st.seen, false, false).spent).toBe(true);
  });

  test("idle with no turn seen yet keeps the press", () => {
    expect(retryPressStep(false, false, false)).toEqual({ seen: false, spent: false });
  });
});

describe("queuedRetryStep", () => {
  const start = (base: ReadonlySet<string> | null) => ({ base, laps: 0, listed: false });

  test("the lap the press answered before is no news: not gone", () => {
    const before = new Set<string>();
    expect(queuedRetryStep(start(before), "r", before).gone).toBe(false);
  });

  test("listed pending, then a lap without it: gone", () => {
    let st = queuedRetryStep(start(null), "r", new Set(["r"]));
    expect(st.gone).toBe(false);
    st = queuedRetryStep(st.watch, "r", new Set(["r"]));
    expect(st.gone).toBe(false);
    expect(queuedRetryStep(st.watch, "r", new Set()).gone).toBe(true);
  });

  test("never listed (it went at once): gone after two fresh laps, not one", () => {
    const st = queuedRetryStep(start(null), "r", new Set());
    expect(st.gone).toBe(false);
    expect(queuedRetryStep(st.watch, "r", new Set()).gone).toBe(true);
  });
  test("already in the press's snapshot (a waiting retry run again): the first lap without it is gone", () => {
    const snapshot = new Set(["r"]);
    expect(queuedRetryStep(start(snapshot), "r", new Set()).gone).toBe(true);
  });
});

describe("isPlanLimitText", () => {
  test("knows the CLI's newer 5-hour and weekly sentences", () => {
    expect(isPlanLimitText("You've hit your 5-hour limit · resets 9pm (America/New_York)")).toBe(true);
    expect(isPlanLimitText("You've hit your weekly limit · resets Mon 9am")).toBe(true);
    expect(isPlanLimitText("You've hit your session limit · resets 4:50pm")).toBe(true);
    expect(isPlanLimitText("API Error: 529 Overloaded")).toBe(false);
    expect(isPlanLimitText("Command exceeded the 1-hour limit")).toBe(false);
    expect(isPlanLimitText("Command exceeded the 15-hour limit")).toBe(false);
  });
});

// D1695: the banner's reset comes off the failed turn — the window it carried,
// else the older CLI's "|<epoch>" marker; the `|9999999999` placeholder is none.
describe("limitResetOf", () => {
  const err = (text: string, quota?: Quota): Turn =>
    ({ role: "error", key: "e", text, kind: "limit", ...(quota ? { quota } : {}) }) as Turn;
  test("reads the window the failure carried", () => {
    const q = { status: "rejected", type: "five_hour", resets_at: 1_900_000_000, utilization: null, windows: {} } as unknown as Quota;
    expect(limitResetOf([err("You've hit your session limit", q)])).toBe(1_900_000_000);
  });
  test("else the marker, with the placeholder read as unknown", () => {
    const soon = Math.floor(Date.now() / 1000) + 3600;
    expect(limitResetOf([err("Claude AI usage limit reached|" + soon)])).toBe(soon);
    expect(limitResetOf([err("Claude AI usage limit reached|9999999999")])).toBe(0);
  });
  test("only when the newest row is the failure", () => {
    const soon = Math.floor(Date.now() / 1000) + 3600;
    expect(limitResetOf([err("Claude AI usage limit reached|" + soon), { role: "note", key: "n", text: "x" } as Turn])).toBe(0);
    expect(limitResetOf([])).toBe(0);
  });
});
