// THE RIGHT RAIL'S TASK MENU, ONE LIST (owner, 2026-12-10: "right-click on a
// task ring … the SAME items as that task's ⋮ kebab in its rail task head —
// one builder shared by kebab and right-click, never a second list").
//
// The rows themselves are the chat's ⋮'s (`@apps/claude/ui/Kebab`'s
// `useTaskMenu`: the terminal hand-offs, the download, Archive and Delete,
// their words and refusals). What a RAIL task hands that menu — its file, its
// session, whether it runs, the "Open in Tasks" door — is decided here, once:
// the rail window's ⋮ (RailPeek `kebabFor`) and a right-click on the task's
// ring or on its row in the count item's list (ClaudeRail `openTaskMenu`)
// both read `railTaskMenu`. The breakout row stays the window's: it needs the
// chat on screen to pick from, which a ring is not.
import type { Task } from "@platform/lib/api";
import type { KebabProps } from "@apps/claude/ui/Kebab";
import { openInTasksItem } from "@platform/ui/openInTasks";
import { taskColumn } from "@shell/tasks-lib";
import type { RailRow } from "./claude-rail-lib";

/** The task's ⋮ props, as every rail surface hands them. */
export function railTaskMenu(
  t: RailRow["pulse"],
  row: Task | null,
  on: {
    /** The task was filed or erased: the listing is re-read (and a window
     *  holding it lets go — the host's own). */
    onFiled: () => void;
    /** "Open in Tasks" pressed (off a workspace only): the host goes there. */
    onOpenInTasks: (href: string) => void;
  },
): { backend: string; props: KebabProps } {
  // OPEN IN TASKS (off the Tasks page): the host's hop to the Tasks page with
  // this task's panel up.
  const inTasks = openInTasksItem({
    on: true,
    taskKey: t.session_id ? t.key : null,
    onOpen: on.onOpenInTasks,
  });
  const column = taskColumn(t);
  return {
    backend: row?.backend ?? t.backend ?? "",
    props: {
      file: row?.target || t.target || t.project,
      sessionId: t.session_id,
      running: column === "in_progress" || column === "queued",
      asking: column === "needs_attention",
      queued: column === "queued",
      onErased: on.onFiled,
      onArchived: on.onFiled,
      ...(inTasks ? { extraItems: [inTasks] } : {}),
    },
  };
}
