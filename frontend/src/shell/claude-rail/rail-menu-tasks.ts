// THE RAIL'S TASKS, FOR THE + MENU (D1621; Akshil, 2026-12-11: "second item
// tasks, nested dropdown … list of tasks, reuse the +9 dropdown menu here").
// With the task rail on the left bar the + menu's Tasks list is the rail's
// own: the rows its count item's list draws (RailMoreList `MoreListItem`),
// in the rail's order, and a pick that does what a pick there does (the chat
// in the panel). The rail that stands hands them over here; the menu reads
// them as it opens. One rail at a time — the last to register is the one.
import type { MoreListItem } from "./RailMoreList";

export interface RailMenuTasks {
  /** Every task the rail holds, as its count item's list would row it. */
  items: () => MoreListItem[];
  /** A row's press (ClaudeRail `pickMore`). */
  pick: (key: string) => void;
  /** The folder pill after the title (the Experimental flag). */
  placeEnd: () => boolean;
}

let current: RailMenuTasks | null = null;

/** The standing rail's tasks; returns the withdrawal. */
export function offerRailMenuTasks(tasks: RailMenuTasks): () => void {
  current = tasks;
  return () => {
    if (current === tasks) current = null;
  };
}

/** Null where no rail offers its tasks (the rail on the right, no rail). */
export function railMenuTasks(): RailMenuTasks | null {
  return current;
}
