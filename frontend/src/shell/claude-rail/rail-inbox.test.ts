// The left bar's inbox: who is in it (rail-inbox.ts, D1632).
import { describe, expect, test } from "bun:test";
import type { TaskPulseTask } from "@platform/lib/api";
import type { BotPulseRow } from "@platform/lib/botsPulse";
import { inboxKeep, inboxWantsBot, inboxWantsTask } from "./rail-inbox";

const task = (over: Partial<TaskPulseTask>): TaskPulseTask =>
  ({ key: "k", status: "done", unread: 0, session_id: "s", ...over }) as TaskPulseTask;
const bot = (over: Partial<BotPulseRow>): BotPulseRow => ({ id: "b", status: "idle", seq: 3, ...over }) as BotPulseRow;
const none = new Set<string>();

describe("inboxWantsTask", () => {
  test("blocked, needs attention, in progress and unread are wanted", () => {
    expect(inboxWantsTask(task({ status: "blocked" }))).toBe(true);
    expect(inboxWantsTask(task({ status: "needs_attention" }))).toBe(true);
    expect(inboxWantsTask(task({ status: "in_progress" }))).toBe(true);
    expect(inboxWantsTask(task({ status: "done", unread: 2 }))).toBe(true);
  });

  test("a read, finished task is not; nor an archived one, nor a row with no chat", () => {
    expect(inboxWantsTask(task({ status: "done", unread: 0 }))).toBe(false);
    expect(inboxWantsTask(task({ status: "archived", unread: 3 }))).toBe(false);
    expect(inboxWantsTask(task({ status: "in_progress", session_id: "" }))).toBe(false);
  });
});

describe("inboxWantsBot", () => {
  test("waiting, in error, running and unread are wanted", () => {
    expect(inboxWantsBot(bot({ status: "waiting" }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "error" }))).toBe(true);
    expect(inboxWantsBot(bot({ status: "running" }))).toBe(true);
    expect(inboxWantsBot(bot({ news_seq: 5, seen_seq: 3 }))).toBe(true);
  });

  test("an idle, read bot is not; nor a hidden one or an expert", () => {
    expect(inboxWantsBot(bot({ news_seq: 3, seen_seq: 3 }))).toBe(false);
    expect(inboxWantsBot(bot({ status: "running", hidden: true }))).toBe(false);
    expect(inboxWantsBot(bot({ status: "running", expert: true } as Partial<BotPulseRow>))).toBe(false);
  });
});

describe("inboxKeep", () => {
  const rows = [task({ key: "a", unread: 1 }), task({ key: "b" }), task({ key: "c" })];
  const keys = (o: Parameters<typeof inboxKeep>[3]) => inboxKeep(rows, (t) => t.key, inboxWantsTask, o).map((t) => t.key);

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
