// The left bar's inbox: who is in it (rail-inbox.ts, D1632, D1640).
import { describe, expect, test } from "bun:test";
import type { TaskPulseTask } from "@platform/lib/api";
import type { BotPulseRow } from "@platform/lib/botsPulse";
import { botsTabsOf, inboxBotKeep, inboxCardBots, inboxItems, inboxKeep, inboxListBots, inboxSeatOrder, inboxWantsBot, NO_BOTS_TABS, tabsAndUnread, unreadAnywhere } from "./rail-inbox";

const task = (over: Partial<TaskPulseTask>): TaskPulseTask =>
  ({ key: "k", status: "done", unread: 0, session_id: "s", ...over }) as TaskPulseTask;
const bot = (over: Partial<BotPulseRow>): BotPulseRow => ({ id: "b", status: "idle", seq: 3, ...over }) as BotPulseRow;
const none = new Set<string>();

describe("unreadAnywhere (D1661)", () => {
  test("unread, blocked and needs attention join the list from anywhere", () => {
    expect(unreadAnywhere(task({ status: "blocked" }))).toBe(true);
    expect(unreadAnywhere(task({ status: "needs_attention" }))).toBe(true);
    expect(unreadAnywhere(task({ status: "done", unread: 2 }))).toBe(true);
    expect(unreadAnywhere(task({ status: "in_progress", unread: 1 }))).toBe(true);
  });

  test("a read finished one does not; nor an archived one, nor a row with no chat", () => {
    expect(unreadAnywhere(task({ status: "done", unread: 0 }))).toBe(false);
    expect(unreadAnywhere(task({ status: "archived", unread: 3 }))).toBe(false);
    expect(unreadAnywhere(task({ status: "done", unread: 2, session_id: "" }))).toBe(false);
  });
});

describe("unreadAnywhere: in progress from anywhere (D1734)", () => {
  const now = 1_000_000_000_000; // ms
  const longAgo = now / 1000 - 30 * 24 * 60 * 60;
  test("a running or queued task joins the list read, unstarred, and with no week's limit", () => {
    expect(unreadAnywhere(task({ status: "in_progress" }))).toBe(true);
    expect(unreadAnywhere(task({ status: "queued" }))).toBe(true);
    expect(unreadAnywhere(task({ status: "in_progress", starred: false }))).toBe(true);
    expect(unreadAnywhere(task({ status: "in_progress", happened_at: longAgo }), now)).toBe(true);
  });
  test("a queued task with no chat yet joins too (D1831)", () => {
    expect(unreadAnywhere(task({ status: "queued", session_id: "" }))).toBe(true);
  });
  test("a running row with no chat yet does not", () => {
    expect(unreadAnywhere(task({ status: "in_progress", session_id: "" }))).toBe(false);
  });
});

describe("tabsAndUnread (D1661): the open tabs' tasks, then the unread from anywhere", () => {
  const seat = (key: string, over: Partial<TaskPulseTask> = {}) => ({ pulse: task({ key, ...over }), row: null });
  test("every tab task stays, read or not; an archived one does not; an unread one is seated once", () => {
    const tabs = [seat("a"), seat("b", { unread: 1 }), seat("gone", { status: "archived" })];
    const unread = [seat("b", { unread: 1 }), seat("far", { unread: 3 })];
    expect(tabsAndUnread(tabs, unread).map((s) => s.pulse.key)).toEqual(["a", "b", "far"]);
  });
  test("no tab open on a task's place: the unread alone", () => {
    expect(tabsAndUnread([], [seat("far", { unread: 1 })]).map((s) => s.pulse.key)).toEqual(["far"]);
  });
});

// D1640: an unread or blocked item nothing has moved on for a week has left
// the bar; one in progress never does.
describe("the week's limit", () => {
  const now = 1_000_000_000_000; // ms
  const at = (daysAgo: number) => now / 1000 - daysAgo * 24 * 60 * 60;

  test("unread or blocked for more than a week: not wanted; within it: wanted", () => {
    expect(unreadAnywhere(task({ status: "done", unread: 2, happened_at: at(8) }), now)).toBe(false);
    expect(unreadAnywhere(task({ status: "blocked", happened_at: at(8) }), now)).toBe(false);
    expect(unreadAnywhere(task({ status: "done", unread: 2, happened_at: at(6) }), now)).toBe(true);
    expect(unreadAnywhere(task({ status: "blocked", last_active: at(6) }), now)).toBe(true);
  });

  test("a row with no time is not old", () => {
    expect(unreadAnywhere(task({ status: "done", unread: 1 }), now)).toBe(true);
  });

  test("bots: the same rule", () => {
    expect(inboxWantsBot(bot({ news_seq: 5, seen_seq: 3, last_ts: at(8) }), now)).toBe(false);
    expect(inboxWantsBot(bot({ status: "waiting", last_ts: at(8) }), now)).toBe(false);
    expect(inboxWantsBot(bot({ news_seq: 5, seen_seq: 3, last_ts: at(2) }), now)).toBe(true);
    expect(inboxWantsBot(bot({ status: "running", last_ts: at(30) }), now)).toBe(true);
  });
});

describe("inboxWantsBot", () => {
  test("waiting, in error, running and unread are wanted", () => {
    expect(inboxWantsBot(bot({ status: "waiting" }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "error" }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "running" }))).toBe(true);
    expect(inboxWantsBot(bot({ news_seq: 5, seen_seq: 3 }))).toBe(true);
  });

  test("an idle, read bot is not; nor a hidden one", () => {
    expect(inboxWantsBot(bot({ news_seq: 3, seen_seq: 3 }))).toBe(false);
    expect(inboxWantsBot(bot({ status: "running", hidden: true }))).toBe(false);
  });

  // D1690: every bot that meets the rule reaches the bar.
  test("a bot that handed its browser to the reader is blocked, whatever its status word", () => {
    expect(inboxWantsBot(bot({ status: "paused", needs_you: true }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "idle", needs_you: true }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "paused" }))).toBe(false);
  });

  test("an expert at work is in progress, as a running bot; an idle one is not", () => {
    expect(inboxWantsBot(bot({ status: "running", expert: true }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "idle", seq: 0, expert: true }))).toBe(false);
  });
});

describe("inboxKeep", () => {
  const rows = [task({ key: "a", unread: 1 }), task({ key: "b" }), task({ key: "c" })];
  const keys = (o: Parameters<typeof inboxKeep>[3]) => inboxKeep(rows, (t) => t.key, unreadAnywhere, o).map((t) => t.key);

  test("only what calls for the reader", () => {
    expect(keys({ was: none, open: none })).toEqual(["a"]);
  });

  test("read while open: it stays until the card closes", () => {
    // `b` was in the inbox, has just been read, and its chat is still open.
    expect(keys({ was: new Set(["a", "b"]), open: new Set(["b"]) })).toEqual(["a", "b"]);
    // The card closed: gone.
    expect(keys({ was: new Set(["a", "b"]), open: none })).toEqual(["a"]);
  });

  test("opening a chat that was never here does not add it", () => {
    expect(keys({ was: new Set(["a"]), open: new Set(["c"]) })).toEqual(["a"]);
  });

  test("a pinned window's task stands while the pin does", () => {
    expect(keys({ was: none, open: none, pinned: new Set(["c"]) })).toEqual(["a", "c"]);
  });
});

describe("the inbox's list (inboxSeatOrder, inboxItems)", () => {
  const seat = (key: string, over: Partial<TaskPulseTask> = {}) => ({ pulse: task({ key, ...over }), row: null });
  const kinds = (items: ReturnType<typeof inboxItems>) =>
    items.map((x) => (x.kind === "seat" ? x.seat.pulse.key : x.kind === "bot" ? `bot:${x.bot.id}` : `+${x.hidden}`));

  test("tasks are in the menu's order: status first, newest first", () => {
    const order = inboxSeatOrder([
      seat("done-new", { status: "done", unread: 1, last_active: 30 }),
      seat("run-old", { status: "in_progress", last_active: 10 }),
      seat("run-new", { status: "in_progress", last_active: 20 }),
    ]).map((s) => s.pulse.key);
    expect(order).toEqual(["run-new", "run-old", "done-new"]);
  });

  test("many queued tasks never push a running one off the bar (D1831)", () => {
    const seats = inboxSeatOrder([
      ...[6, 5, 4, 3, 2, 1].map((n) => seat("q" + n, { status: "queued", queue_position: n, last_active: 100 + n })),
      seat("run", { status: "in_progress", last_active: 1 }),
      seat("blocked", { status: "blocked", last_active: 200 }),
    ]);
    expect(kinds(inboxItems(seats, [], 12))).toEqual(["run", "q1", "q2", "q3", "q4", "+3"]);
  });

  test("the tasks' order is the same with a bot in the list", () => {
    const seats = inboxSeatOrder([
      seat("a", { status: "done", unread: 1, last_active: 30 }),
      seat("b", { status: "in_progress", last_active: 10 }),
    ]);
    const without = kinds(inboxItems(seats, [], 6));
    const withBot = kinds(inboxItems(seats, [bot({ id: "x", status: "idle", last_ts: 20 })], 6)).filter((k) => !k.startsWith("bot:"));
    expect(withBot).toEqual(without);
  });

  test("more tasks than seats: the order's tail goes behind one count item", () => {
    const seats = inboxSeatOrder(["a", "b", "c", "d", "e"].map((k, i) => seat(k, { status: "in_progress", last_active: 50 - i })));
    expect(kinds(inboxItems(seats, [], 4))).toEqual(["a", "b", "c", "+2"]);
  });

  // D1640: five rings at most, tasks and bots together; the rest behind the
  // count item, bots included.
  test("five rings at most, whatever the room: the rest is the count item's", () => {
    const seats = inboxSeatOrder(
      Array.from({ length: 14 }, (_, i) => seat("t" + i, { status: "in_progress", last_active: 100 - i })),
    );
    expect(kinds(inboxItems(seats, [], 12))).toEqual(["t0", "t1", "t2", "t3", "t4", "+9"]);
    // Five that fit are five rings, no count item.
    expect(kinds(inboxItems(seats.slice(0, 5), [], 12))).toEqual(["t0", "t1", "t2", "t3", "t4"]);
  });

  test("bots count towards the five and go behind the count item too", () => {
    const seats = inboxSeatOrder(["a", "b", "c", "d"].map((k, i) => seat(k, { status: "in_progress", last_active: 50 - i })));
    const bots = [bot({ id: "x", status: "running", last_ts: 49.5 }), bot({ id: "y", status: "running", last_ts: 1 }), bot({ id: "z", status: "running", last_ts: 0.5 })];
    const items = inboxItems(seats, bots, 12);
    expect(kinds(items)).toEqual(["a", "bot:x", "b", "c", "d", "+2"]);
    const more = items[items.length - 1]!;
    expect(more.kind === "more" && more.seats.length).toBe(0);
    expect(more.kind === "more" && more.bots?.map((b) => b.id)).toEqual(["y", "z"]);
  });

  test("a card can show any bot the reader can see", () => {
    const rows = [bot({ id: "a" }), bot({ id: "h", hidden: true }), bot({ id: "e", expert: true })];
    expect(inboxCardBots(rows).map((b) => b.id)).toEqual(["a"]);
  });

  test("the list may draw every bot the Bots page lists, experts too; never a hidden one (D1690)", () => {
    const rows = [bot({ id: "a" }), bot({ id: "h", hidden: true }), bot({ id: "e", expert: true })];
    expect(inboxListBots(rows).map((b) => b.id)).toEqual(["a", "e"]);
  });

  // D1690: the count item counts exactly what the bar does not draw, so
  // every listed item is a ring or a row of its list — none lost, none twice.
  test("every listed item is a ring or behind the count item, and the count is exactly those behind it", () => {
    for (const n of [0, 1, 5, 6, 9, 10, 14, 30]) {
      for (const slots of [0, 3, 4, 6, 12]) {
        const seats = inboxSeatOrder(Array.from({ length: n }, (_, i) => seat("t" + i, { status: i % 3 ? "done" : "in_progress", unread: 1, last_active: 1000 - i })));
        const bots = Array.from({ length: n }, (_, i) => bot({ id: "b" + i, status: i % 2 ? "running" : "error", last_ts: 999 - i }));
        const items = inboxItems(seats, bots, slots);
        const drawn = items.flatMap((x) => (x.kind === "seat" ? [x.seat.pulse.key] : x.kind === "bot" ? [x.bot.id] : []));
        const more = items.find((x) => x.kind === "more");
        const behind = more && more.kind === "more" ? [...more.seats.map((s) => s.pulse.key), ...(more.bots ?? []).map((b) => b.id)] : [];
        expect([...drawn, ...behind].sort()).toEqual([...seats.map((s) => s.pulse.key), ...bots.map((b) => b.id)].sort());
        if (more && more.kind === "more") expect(more.hidden).toBe(behind.length);
      }
    }
  });
});

describe("a Bots tab lists its own bot alone (D1719)", () => {
  test("botsTabsOf reads the bot each Bots tab names", () => {
    expect(botsTabsOf(["/home", "/tasks"])).toEqual(NO_BOTS_TABS);
    expect(botsTabsOf(["/home", "/bots"])).toEqual(NO_BOTS_TABS);
    expect(botsTabsOf(["/bots/b%202?x=1", "/bots/b1#top", "/bots/b1"])).toEqual({ ids: ["b 2", "b1"] });
    expect(botsTabsOf(["/botsy", "/folder/bots/b1"])).toEqual(NO_BOTS_TABS);
  });

  const was = new Set(["read", "card"]);
  const keep = (tabs: typeof NO_BOTS_TABS, card: string | null = null) => {
    const o = inboxBotKeep(tabs, card, []);
    return inboxKeep(["read", "card", "tab", "other"], (k) => k, () => false, { was, ...o });
  };

  test("an open Bots tab lists the bot it shows and keeps no other read bot", () => {
    expect(keep({ ids: [] })).toEqual([]);
    expect(keep({ ids: ["tab"] })).toEqual(["tab"]);
  });

  test("a read bot stays under its open card, with or without a Bots tab", () => {
    expect(keep(NO_BOTS_TABS, "card")).toEqual(["card"]);
    expect(keep({ ids: ["tab"] }, "card")).toEqual(["card", "tab"]);
  });
});
