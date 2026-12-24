import { describe, expect, test } from "bun:test";
import type { TaskPulseTask } from "@platform/lib/api";
import { botColumn, menuRank, mixMenuRows, taskPlace } from "./rail-menu-rows";

describe("the left +'s list order (D1630): status first, recency second", () => {
  test("the Tasks list's rank: Upcoming, In progress, Queued (D1831), Needs attention, Blocked, Done", () => {
    const lanes = ["done", "blocked", "needs_attention", "in_progress", "queued", "upcoming"];
    expect([...lanes].sort((a, b) => menuRank(a) - menuRank(b))).toEqual([
      "upcoming",
      "in_progress",
      "queued",
      "needs_attention",
      "blocked",
      "done",
    ]);
  });

  test("queued tasks stand in their line, next up first; a tie and a missing place fall back on recency", () => {
    const row = (key: string, status: string, queue_position: number | undefined, last_active: number) =>
      ({ key, ...taskPlace({ key, status, queue_position, last_active } as TaskPulseTask) });
    const rows = [
      row("none", "queued", undefined, 900),
      row("second", "queued", 2, 800),
      row("first-old", "queued", 1, 100),
      row("first-new", "queued", 1, 200),
      // A place left on a row that is no longer queued seats nothing.
      row("run-old", "in_progress", 1, 10),
      row("run-new", "in_progress", 0, 20),
      row("blocked", "blocked", 0, 999),
    ];
    expect(mixMenuRows(rows).map((r) => r.key)).toEqual([
      "run-new",
      "run-old",
      "first-new",
      "first-old",
      "second",
      "none",
      "blocked",
    ]);
  });

  test("a draft ranks with Upcoming; a lane this bundle does not know ranks with Done", () => {
    expect(menuRank("draft")).toBe(menuRank("upcoming"));
    expect(menuRank("someday")).toBe(menuRank("done"));
  });

  test("a bot's status reads as the lane that means the same", () => {
    expect(botColumn("running")).toBe("in_progress");
    expect(botColumn("waiting")).toBe("blocked");
    expect(botColumn("error")).toBe("needs_attention");
    expect(botColumn("idle")).toBe("done");
    expect(botColumn(undefined)).toBe("done");
  });

  test("tasks and bots mix: a working bot over a done task, newest first within a status, no time last", () => {
    const row = (id: string, column: string, at: number) => ({ id, rank: menuRank(column), at });
    const rows = [
      row("task-done-old", "done", 100),
      row("bot-idle-new", botColumn("idle"), 300),
      row("task-done-none", "done", 0),
      row("bot-running", botColumn("running"), 50),
      row("task-blocked", "blocked", 10),
      row("task-working-new", "in_progress", 400),
      row("bot-waiting", botColumn("waiting"), 20),
    ];
    expect(mixMenuRows(rows).map((r) => r.id)).toEqual([
      "task-working-new",
      "bot-running",
      "bot-waiting",
      "task-blocked",
      "bot-idle-new",
      "task-done-old",
      "task-done-none",
    ]);
    expect(rows[0].id).toBe("task-done-old"); // the input is left as it was
  });
});
