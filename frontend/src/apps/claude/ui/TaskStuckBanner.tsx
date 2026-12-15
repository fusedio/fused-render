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
//
// A TASK THE USAGE LIMIT STOPPED IS NOT A BROKEN ONE (D1695). Its banner says
// what happened, when the limit resets and what the button does, and the
// button is the row's own Retry now — continue where it stopped
// (`api.retryAfterLimit`) — never a resend of the message under a second
// "Retry". The chat passes its own press (`onLimitRetry`) so its limit card,
// comeback card and this banner share one press state; without one the
// banner makes the call itself.
import { archiveTask, retryAfterLimit, type Task } from "@platform/lib/api";
import { announceTasksChanged } from "@platform/lib/tasksChanged";
import {
  isUsageLimited,
  LIMIT_RETRY_BUSY,
  LIMIT_RETRY_HINT,
  LIMIT_RETRY_LABEL,
  usageLimitBanner,
} from "@platform/lib/usage-limit";
import { StuckBanner, StuckNotLanded, type StuckAction } from "@platform/ui/StuckBanner";
import { performRetry } from "@shell/ScheduleTaskViews";
import { showsStuckBanner, stuckRetryAction, stuckTaskLine } from "@shell/tasks-lib";

export interface TaskStuckBannerProps {
  task: Task | null | undefined;
  /** Retry now for a usage-limited task: resolves to the server's note ("" when
   *  the continue went), throws on a refusal. */
  onLimitRetry?: () => Promise<string>;
  /** The reset the CLI reported on the failed turn, epoch seconds; 0 when it
   *  gave none (`protocol/quota` `limitResetOf`). */
  limitResetsAt?: number;
}

export function TaskStuckBanner({ task, onLimitRetry, limitResetsAt }: TaskStuckBannerProps) {
  if (!task || !showsStuckBanner(task)) return null;
  const limited = isUsageLimited(task);
  const actions: StuckAction[] = [];
  if (limited) {
    if (task.session_id) {
      actions.push({
        label: LIMIT_RETRY_LABEL,
        busyLabel: LIMIT_RETRY_BUSY,
        title: LIMIT_RETRY_HINT,
        run: async () => {
          const note = onLimitRetry ? await onLimitRetry() : (await retryAfterLimit(task.key)).note || "";
          announceTasksChanged();
          // The continue could not go this second (a turn still closing, the
          // folder held): the press is not lost, and the banner says why.
          if (note) throw new StuckNotLanded(note);
        },
      });
    }
  } else {
    const retry = stuckRetryAction(task);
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
  const words = limited
    ? usageLimitBanner({ resetsAt: limitResetsAt ?? 0, resumesAt: task.resumes_at ?? 0 })
    : { line: stuckTaskLine(task), detail: "" };
  // Keyed by the task: a host that swaps tasks under one chat gets a fresh
  // banner, never the last task's busy press or refusal.
  return (
    <StuckBanner
      key={task.key}
      line={words.line}
      {...(words.detail ? { detail: words.detail } : {})}
      actions={actions}
      stamp={`${task.key}|${task.status}|${task.happened_at || task.last_active || 0}`}
    />
  );
}
