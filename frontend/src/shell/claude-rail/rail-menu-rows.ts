// THE LEFT +'S LIST: TASKS AND BOTS IN ONE ORDER (D1630; Akshil, 2026-12-13:
// "task items and bots items below the separator will be intermixed. based on
// status and recency. like we order tasks based on status as 1st priority and
// recency as 2nd priority").
//
// STATUS FIRST: the order the Tasks list draws (tasks-lib `sortForList`): the
// board's columns left to right, bar one. A queued task waits UNDER the
// running ones, as the list's In Progress lane seats it (`groupByColumn`;
// D1831) — `LIST_ORDER` alone would put it over them. A draft ranks with
// Upcoming, where the list draws it. A bot has no lane, so its status is read as the lane that
// means the same: working is In progress, waiting on you is Blocked (the
// word the bot's own row uses for it), an error is Needs attention, and
// anything else — idle, asleep, a status this bundle does not know — is Done.
//
// RECENCY SECOND: newest first within a rank; a row with no time goes last.
// Queued tasks alone go by their place in the folder's line, next up first,
// and by recency only where two folders' places tie — the list's rule too.
import { LIST_ORDER, taskColumn } from "@shell/tasks-lib";
import type { BoardColumn } from "@shell/schedule-lib";
import type { TaskPulseTask } from "@platform/lib/api";
import { queuePosition } from "@platform/lib/queue";

/** `LIST_ORDER` with Queued moved under In progress (header). */
const MENU_ORDER: BoardColumn[] = LIST_ORDER.filter((c) => c !== "queued").flatMap((c) =>
  c === "in_progress" ? [c, "queued" as const] : [c],
);

/** A lane's rank, top of the list first; an unknown lane ranks with Done. */
export function menuRank(column: BoardColumn | string): number {
  const lane = column === "draft" ? "upcoming" : column;
  const at = MENU_ORDER.indexOf(lane as BoardColumn);
  return at === -1 ? MENU_ORDER.indexOf("done") : at;
}

/** What seats a row in the order (`mixMenuRows`). */
export interface MenuPlace {
  rank: number;
  /** A queued task's place in its folder's line, 1 first; 0 or absent: none. */
  line?: number;
  at: number;
}

/** A task's, off its pulse row: its status, its clock and, while it is queued,
 *  its place in the line. */
export function taskPlace(t: TaskPulseTask): MenuPlace {
  const column = taskColumn(t);
  return {
    rank: menuRank(column),
    line: column === "queued" ? queuePosition(t) : 0,
    at: t.happened_at || t.last_active || 0,
  };
}

/** The lane a bot's status reads as (header). */
export function botColumn(status: string | undefined): BoardColumn {
  if (status === "running") return "in_progress";
  if (status === "waiting") return "blocked";
  if (status === "error") return "needs_attention";
  return "done";
}

/** Rows in the list's order: rank, then place in the line (a row with none
 *  after those with one), then newest first. Stable, so rows that tie keep the
 *  order they came in. Returns a new array. */
export function mixMenuRows<R extends MenuPlace>(rows: readonly R[]): R[] {
  const line = (r: R): number => r.line || Number.MAX_SAFE_INTEGER;
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => a.row.rank - b.row.rank || line(a.row) - line(b.row) || (b.row.at || 0) - (a.row.at || 0) || a.i - b.i)
    .map((x) => x.row);
}
