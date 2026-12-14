// A RED TASK'S WAY OUT, above its chat's composer (D1654; platform/ui
// StuckBanner says why). Drawn by ClaudeChat, the one chat every task host
// mounts (the rail's windows, a pinned window, the Tasks page's side peek, the
// right panel, the full chat page), so each of them shows it alike.
//
// THE BOARD'S OWN TWO MOVES, not a second copy of either: Retry is the
// Blocked → In Progress drop's re-run (tasks-lib `rerunAction`, performed by
// ScheduleTaskViews `performRerun`), and is not offered when that answers
// null — there is nothing to send again, and a dead button is worse than none;
// Mark as archived is `api.archiveTask`, the Archive drop. Either one rings the
// tasks feed (`announceTasksChanged`), so the row, the ring and the inbox
// follow at once by their own rules.
import { archiveTask, type Task } from "@platform/lib/api";
import { announceTasksChanged } from "@platform/lib/tasksChanged";
import { StuckBanner, type StuckAction } from "@platform/ui/StuckBanner";
import { performRerun } from "@shell/ScheduleTaskViews";
import { rerunAction, showsStuckBanner, STUCK_TASK_LINE } from "@shell/tasks-lib";

export function TaskStuckBanner({ task }: { task: Task | null | undefined }) {
  if (!task || !showsStuckBanner(task)) return null;
  const rerun = rerunAction(task);
  const actions: StuckAction[] = [];
  if (rerun && (rerun.kind === "resend" || rerun.kind === "resay")) {
    actions.push({
      label: "Retry",
      busyLabel: "Retrying…",
      title: "Send the message whose run broke again",
      run: async () => {
        await performRerun(task, rerun);
        announceTasksChanged();
      },
    });
  }
  actions.push({
    label: "Mark as archived",
    busyLabel: "Archiving…",
    title: "File this task away; nothing is deleted",
    run: async () => {
      await archiveTask(task.key);
      announceTasksChanged();
    },
  });
  return (
    <StuckBanner
      line={STUCK_TASK_LINE}
      actions={actions}
      stamp={`${task.key}|${task.status}|${task.happened_at || task.last_active || 0}`}
    />
  );
}
