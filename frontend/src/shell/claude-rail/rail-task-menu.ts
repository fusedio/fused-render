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
import { markTaskUnread, markWholeTaskRead, setTaskFavourite, type Task } from "@platform/lib/api";
import { notify } from "@platform/lib/notifications";
import { pokeTasks } from "@shell/tasksPulse";
import { keepTaskUnread, letTaskRead } from "@shell/task-open-read";
import type { KebabProps } from "@apps/claude/ui/Kebab";
import { openInTasksItem } from "@platform/ui/openInTasks";
import { taskColumn } from "@shell/tasks-lib";
import type { RailRow } from "./claude-rail-lib";
import { errorWords } from "./rail-peek-lib";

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
    /** "Open chat": the chat into the right panel. Only where the chat is
     *  not on screen already (a ring's right-click, not its window's ⋮). */
    onOpenChat?: (() => void) | undefined;
    /** The head's star, as words (owner, 2026-12-11: "no option to add to
     *  fav"): whether it is on now, and its press. */
    star?: { on: boolean; onToggle: () => void } | undefined;
    /** "Mark as read" / "Mark as unread", whichever the task is not: whether
     *  it reads unread now, and its press. */
    read?: { unread: boolean; onToggle: () => void } | undefined;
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
      // The rail head's archive button asks on these same facts (RailPeek).
      archiveFacts: { status: t.status, kind: row?.kind ?? "task", background_jobs: t.background_jobs },
      queued: column === "queued",
      onErased: on.onFiled,
      onArchived: on.onFiled,
      ...(inTasks ? { extraItems: [inTasks] } : {}),
      ...(on.onOpenChat ? { openChat: on.onOpenChat } : {}),
      ...(on.star ? { favourite: on.star } : {}),
      ...(on.read ? { unread: { on: on.read.unread, onToggle: on.read.onToggle } } : {}),
    },
  };
}

/** THE MENU'S STAR, off any window (a ring's right-click): the server keeps
 *  the stars, the rail reads them back off the pulse it pokes. A refusal
 *  says so, as the head's star does. */
export async function starFromMenu(key: string, on: boolean, after?: () => void): Promise<void> {
  try {
    await setTaskFavourite(key, on);
  } catch (e) {
    notify({ title: errorWords(e, "The star could not be saved"), tone: "error" });
    return;
  }
  after?.();
  pokeTasks();
}

/** THE MENU'S READ MARK, both ways (owner, 2026-12-11: "no option to …
 *  mark unread"): the whole task read, or its newest message unread again
 *  (`/api/tasks/read` `unread`); the pulse poked to say so. */
export function readFromMenu(key: string, unread: boolean): void {
  if (!unread) {
    letTaskRead(key);
    void markWholeTaskRead(key)
      .catch(() => {})
      .finally(() => pokeTasks());
    return;
  }
  // A task with nothing that has happened yet (a scheduled one still
  // pending) has no message to take back: the server changes nothing, and
  // says so with a count of zero — said here, not passed off as done
  // (CodeRabbit, PR #2850).
  // A chat on screen keeps the mark: the open-task reader leaves it alone
  // until the chat is closed (task-open-read `keepTaskUnread`, D1640).
  keepTaskUnread(key);
  void markTaskUnread(key)
    .then((res) => {
      if (res.unread === 0) notify({ title: "Nothing to mark unread yet — no message has arrived" });
    })
    .catch(() => {})
    .finally(() => pokeTasks());
}
