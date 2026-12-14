// A RED TASK'S WAY OUT, above its chat's composer (D1668; platform/ui
// StuckBanner says why). Drawn by ClaudeChat, the one chat every task host
// mounts (the rail's windows, a pinned window, the Tasks page's side peek, the
// right panel, the full chat page), so each of them shows it alike.
//
// THE BOARD'S OWN TWO MOVES, not a second copy of either: Retry is exactly the
// Blocked → In Progress drop (tasks-lib `stuckRetryAction`, which is
// `dropAction(task, "in_progress")`: a message already waiting is fired, else
// the broken one is sent again), performed by the Board's own performer
// (ScheduleTaskViews `performRetry`), and offered exactly when that drop is —
// a dead button is worse than none; Mark as archived is `api.archiveTask`, the
// Archive drop. Either one rings the tasks feed (`announceTasksChanged`), so
// the row, the ring and the inbox follow at once by their own rules.
import { archiveTask, type Task } from "@platform/lib/api";
import { announceTasksChanged } from "@platform/lib/tasksChanged";
import { StuckBanner, type StuckAction } from "@platform/ui/StuckBanner";
import { performRetry } from "@shell/ScheduleTaskViews";
import { showsStuckBanner, stuckRetryAction, stuckTaskLine } from "@shell/tasks-lib";

export function TaskStuckBanner({ task }: { task: Task | null | undefined }) {
  if (!task || !showsStuckBanner(task)) return null;
  const retry = stuckRetryAction(task);
  const actions: StuckAction[] = [];
  if (retry) {
    actions.push({
      label: "Retry",
      busyLabel: "Retrying…",
      title: retry.kind === "run" ? "Send the message waiting on this task now" : "Send the message whose run broke again",
      run: async () => {
        await performRetry(task, retry);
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
  // Keyed by the task: a host that swaps tasks under one chat gets a fresh
  // banner, never the last task's busy press or refusal.
  return (
    <StuckBanner
      key={task.key}
      line={stuckTaskLine(task)}
      actions={actions}
      stamp={`${task.key}|${task.status}|${task.happened_at || task.last_active || 0}`}
    />
  );
}
