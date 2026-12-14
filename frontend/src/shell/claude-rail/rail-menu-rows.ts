// THE LEFT +'S LIST: TASKS AND BOTS IN ONE ORDER (D1630; Akshil, 2026-12-13:
// "task items and bots items below the separator will be intermixed. based on
// status and recency. like we order tasks based on status as 1st priority and
// recency as 2nd priority").
//
// STATUS FIRST: the Tasks list's own rank (tasks-lib `LIST_ORDER`, the
// board's columns left to right) — a draft ranks with Upcoming, where the
// list draws it. A bot has no lane, so its status is read as the lane that
// means the same: working is In progress, waiting on you is Blocked (the
// word the bot's own row uses for it), an error is Needs attention, and
// anything else — idle, asleep, a status this bundle does not know — is Done.
//
// RECENCY SECOND: newest first within a rank; a row with no time goes last.
import { LIST_ORDER } from "@shell/tasks-lib";
import type { BoardColumn } from "@shell/schedule-lib";

/** A lane's rank, top of the list first; an unknown lane ranks with Done. */
export function menuRank(column: BoardColumn | string): number {
  const lane = column === "draft" ? "upcoming" : column;
  const at = LIST_ORDER.indexOf(lane as BoardColumn);
  return at === -1 ? LIST_ORDER.indexOf("done") : at;
}

/** The lane a bot's status reads as (header). */
export function botColumn(status: string | undefined): BoardColumn {
  if (status === "running") return "in_progress";
  if (status === "waiting") return "blocked";
  if (status === "error") return "needs_attention";
  return "done";
}

/** Rows in the list's order: rank, then newest first. Stable, so rows that
 *  tie keep the order they came in. Returns a new array. */
export function mixMenuRows<R extends { rank: number; at: number }>(rows: readonly R[]): R[] {
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => a.row.rank - b.row.rank || (b.row.at || 0) - (a.row.at || 0) || a.i - b.i)
    .map((x) => x.row);
}
