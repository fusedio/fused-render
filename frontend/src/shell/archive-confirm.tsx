// The one ask before a single-task archive stops a running task. The bulk bar
// has its own dialog (TaskBulk); every other door (Board drag and card button,
// List row, Workspace key and ring slot) goes through this hook, with the same
// wording (`confirmText`). A task that is not running archives with no prompt.
import { useCallback, useState } from "react";
import type { ReactNode } from "react";
// The shared ConfirmDialog — drawn by the workspace host while this page is
// a tab, over the whole window (SPEC §56 WS-49).
import { TasksConfirmDialog } from "@shell/tasks-tab";
import { archiveNeedsConfirm, confirmText } from "@shell/task-selection";
import type { ArchiveFacts } from "@shell/task-selection";
// The predicate and its facts, for an app that decides before asking (Kebab).
export { archiveNeedsConfirm, type ArchiveFacts } from "@shell/task-selection";

export function useArchiveConfirm(): {
  /** Run `go` now, or after the reader agrees when `task` is running. */
  guard: (task: ArchiveFacts, go: () => void) => void;
  /** Drop a pending ask unanswered (the view it was about is gone). */
  cancel: () => void;
  /** Render once, anywhere in the component. */
  node: ReactNode;
} {
  const [pending, setPending] = useState<{ go: () => void } | null>(null);
  const guard = useCallback((task: ArchiveFacts, go: () => void): void => {
    if (archiveNeedsConfirm(task)) setPending({ go });
    else go();
  }, []);
  const cancel = useCallback(() => setPending(null), []);
  const node: ReactNode = pending ? (
    <TasksConfirmDialog
      title="Archive task"
      message={confirmText(1, 1)}
      confirmLabel="Archive"
      danger
      onConfirm={() => {
        const go = pending.go;
        setPending(null);
        go();
      }}
      onCancel={() => setPending(null)}
    />
  ) : null;
  return { guard, cancel, node };
}
