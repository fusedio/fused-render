// What the sidebar's Bots entry says about the page behind it — the Tasks row's
// marks and words, read off bot rows instead of task rows (sidebar-tasks.test.ts
// is the sibling). The derivation is pure and exercised directly.
import { describe, expect, it } from "bun:test";
import {
  EMPTY_BOTS_PULSE,
  botHasUnread,
  botsPulseFeeders,
  feedBots,
  botsPulse,
  botsPulseTitle,
  botsRunningLabel,
  botsWaitingLabel,
  carryPins,
  sameBotsPulse,
} from "@platform/lib/botsPulse";
import type { BotPulseRow } from "@platform/lib/botsPulse";
import { botsAvailable } from "@platform/lib/api";
import { botsRailDot } from "./sidebar-rail-lib";

function bot(over: Partial<BotPulseRow> = {}): BotPulseRow {
  return { id: "b1", status: "idle", seq: 0, ...over };
}

describe("botsPulse", () => {
  it("counts waiting, running and error bots apart", () => {
    const p = botsPulse([
      bot({ id: "a", status: "waiting" }),
      bot({ id: "b", status: "running" }),
      bot({ id: "c", status: "running" }),
      bot({ id: "d", status: "error" }),
      bot({ id: "e", status: "paused" }),
      bot({ id: "f", status: "idle" }),
    ]);
    expect(p).toEqual({ waiting: 1, running: 2, error: 1, unread: 0 });
  });

  it("counts BOTS with unread news, never a bot that was never opened", () => {
    // A seeded bot nobody has opened has `seen_seq` absent (or null, from the
    // page's own rows): nothing to catch up on, so a fresh install's chip is 0.
    expect(botHasUnread(bot({ seq: 9 }))).toBe(false);
    expect(botHasUnread(bot({ seq: 9, seen_seq: null }))).toBe(false);
    expect(botHasUnread(bot({ seq: 9, seen_seq: 9 }))).toBe(false);
    expect(botHasUnread(bot({ seq: 9, seen_seq: 4 }))).toBe(true);
    // Twelve new messages in one bot are one unread BOT — the chip counts rows.
    const p = botsPulse([bot({ id: "a", seq: 20, seen_seq: 8 }), bot({ id: "b", seq: 3, seen_seq: 2 })]);
    expect(p.unread).toBe(2);
  });

  it("skips hidden bots entirely", () => {
    const p = botsPulse([bot({ status: "waiting", seq: 5, seen_seq: 1, hidden: true })]);
    expect(p).toEqual(EMPTY_BOTS_PULSE);
  });

  it("a waiting bot with unread news is both waiting and unread", () => {
    const p = botsPulse([bot({ status: "waiting", seq: 5, seen_seq: 1 })]);
    expect(p).toEqual({ waiting: 1, running: 0, error: 0, unread: 1 });
  });

  it("sameBotsPulse is a field-wise compare", () => {
    expect(sameBotsPulse(EMPTY_BOTS_PULSE, { ...EMPTY_BOTS_PULSE })).toBe(true);
    expect(sameBotsPulse(EMPTY_BOTS_PULSE, { ...EMPTY_BOTS_PULSE, error: 1 })).toBe(false);
  });
});

describe("carryPins (a failed enrichment is no answer about pins)", () => {
  it("rows without a pin take the previous row's pin, name and face; a pin carried is kept; unknown bots stay unpinned", () => {
    const prev = [bot({ id: "a", pinned: true, name: "A", face: { k: 1 } }), bot({ id: "b", pinned: false })];
    const next = [bot({ id: "a", status: "running" }), bot({ id: "b" }), bot({ id: "c" }), bot({ id: "d", pinned: false })];
    const out = carryPins(next, prev);
    expect(out[0]).toMatchObject({ id: "a", status: "running", pinned: true, name: "A", face: { k: 1 } });
    expect(out[1].pinned).toBe(false);
    expect(out[2].pinned).toBeUndefined();
    expect(out[3].pinned).toBe(false);
  });
});

describe("the words", () => {
  it("use the status's own word with no plural fork, like the Tasks row", () => {
    expect(botsWaitingLabel(1)).toBe("1 waiting");
    expect(botsWaitingLabel(3)).toBe("3 waiting");
    expect(botsRunningLabel(1)).toBe("1 running");
  });

  it("tooltip: waiting first, then running, error, unread; empty when quiet", () => {
    expect(botsPulseTitle({ waiting: 1, running: 2, error: 1, unread: 3 })).toBe(
      "1 waiting · 2 running · 1 error · 3 unread",
    );
    expect(botsPulseTitle({ waiting: 0, running: 1, error: 0, unread: 0 })).toBe("1 running");
    expect(botsPulseTitle(EMPTY_BOTS_PULSE)).toBe("");
  });
});

describe("wiring", () => {
  it("the Bots icon wears the Tasks icon's dot — the same classes", () => {
    // One dot, red over yellow over green — the Tasks precedence
    // (sidebar-rail-lib `botsRailDot`, what GlobalSidebar draws).
    expect(botsRailDot({ waiting: 1, running: 1, unread: 1 })).toBe("is-attention");
    expect(botsRailDot({ waiting: 0, running: 1, unread: 1 })).toBe("is-running");
    expect(botsRailDot({ waiting: 0, running: 0, unread: 1 })).toBe("is-unread");
    expect(botsRailDot({ waiting: 0, running: 0, unread: 0 })).toBeNull();
  });

  it("a feeder held and released leaves the store free to poll again", () => {
    // A duplicated increment here froze the rail for the life of the document
    // once (reviewer, 2026-10-20).
    const release = feedBots();
    expect(botsPulseFeeders()).toBe(1);
    release();
    expect(botsPulseFeeders()).toBe(0);
  });
});

describe("Bots are hidden where the server runs none (Windows)", () => {
  it("only an explicit false hides Bots", () => {
    expect(botsAvailable({ bots_available: false })).toBe(false);
    expect(botsAvailable({ bots_available: true })).toBe(true);
    expect(botsAvailable({})).toBe(true); // an older server without the flag
    expect(botsAvailable(null)).toBe(true);
  });
});
