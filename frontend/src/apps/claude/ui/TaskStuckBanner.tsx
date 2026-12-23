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
import { LIMIT_RETRY_HINT, LIMIT_RETRY_LABEL } from "@platform/lib/usage-limit";
import { StuckBanner, StuckNotLanded, type StuckAction } from "@platform/ui/StuckBanner";
import { canRetryLimit, performRetry, useLimitRetrying } from "@shell/ScheduleTaskViews";
import { showsStuckBanner, stuckRetryAction, stuckTaskLine } from "@shell/tasks-lib";

export interface TaskStuckBannerProps {
  task: Task | null | undefined;
  /** The chat's one Retry now (D1716), the press every limit button in the
   *  chat runs; the chat says its answer. Resolves to "" when the press was
   *  taken, else the refusal's sentence — the banner then stays with its
   *  controls. Absent: no Retry now here (a breakout, whose retry would drop
   *  its research-only policy). */
  onLimitRetry?: () => Promise<string>;
  /** A Retry the server took, with its note ("" when it simply went): the
   *  chat clears its warnings and says the note where a limit retry's goes
   *  (D1716). Absent: the note is said here. */
  onRetried?: (note: string) => void;
}

export function TaskStuckBanner({ task, onLimitRetry, onRetried }: TaskStuckBannerProps) {
  const retrying = useLimitRetrying(task?.session_id || task?.key || "");
  if (!task || !showsStuckBanner(task)) return null;
  const retry = stuckRetryAction(task);
  const actions: StuckAction[] = [];
  // ONE RETRY FOR THE USAGE LIMIT: a task the limit paused retries the way the
  // limit card's Retry now does — the same press (D1716), never a resay beside
  // it. Its one label, as on the card and the Tasks rows (D1707); "Retrying…"
  // while any press for this session is out.
  if (canRetryLimit(task)) {
    if (onLimitRetry) {
      actions.push({
        label: retrying ? "Retrying\u2026" : LIMIT_RETRY_LABEL,
        busyLabel: "Retrying\u2026",
        title: LIMIT_RETRY_HINT,
        run: async () => {
          // A refused press (a network failure, a 409) did not move the task:
          // the banner keeps its Retry and Archive (CodeRabbit #3062).
          const refused = await onLimitRetry();
          if (refused) throw new StuckNotLanded(refused);
        },
      });
    }
  } else if (retry) {
    actions.push({
      label: "Retry",
      busyLabel: "Retrying…",
      title: retry.kind === "run" ? "Send the message waiting on this task now" : "Send the message whose run broke again",
      run: async () => {
        const note = await performRetry(task, retry);
        announceTasksChanged();
        if (onRetried) onRetried(note);
        else if (note) throw new StuckNotLanded(note);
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
