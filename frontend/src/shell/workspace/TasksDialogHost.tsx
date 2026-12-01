// THE TASKS PAGE'S DIALOGS, OVER THE WHOLE WINDOW (SPEC §56 WS-49; Akshil,
// 2026-12-01): a modal mounted inside a tab's frame covers only that tab, so
// the Tasks page in a tab asks the host (workspace-bridge `tasksDialog`) and
// this — in the HOST's document — draws it. Plain data in (shell/tasks-tab-lib
// `TasksDialogRequest`), an answer out (`TasksDialogAnswer`).
//
// THE FORM IS THE PAGE'S OWN, NOT A COPY: the host mounts the Tasks page
// itself in its dialog mode (Scheduled `dialog`), which renders nothing but
// the New task form it already owns and runs the opening through the very
// code the page runs — the blank card, a slot's time, an edit, a draft, a
// chat hop. The erase and the archive question are the shared dialogs
// themselves (EraseTaskModal, ConfirmDialog), drawn here.
import { Component, lazy, Suspense, useMemo, type ReactNode } from "react";
import { EraseTaskModal } from "@platform/ui/EraseTaskModal";
import { ConfirmDialog } from "@apps/explorer/FsDialogs";
import type { TasksDialogAnswer, TasksDialogRequest } from "@shell/tasks-tab-lib";

// The page's own chunk (App.tsx lazy-loads the same module): loaded on the
// first ask, not with the host.
const Scheduled = lazy(() => import("@shell/Scheduled"));

/** The dialog up: its id, the tab's window that asked, and what it asked. */
export interface HeldTasksDialog {
  id: string;
  win: Window;
  req: TasksDialogRequest;
}

/** A chunk that fails to load (an app updated under this window) says so as a
 *  closed dialog, never at the shell's boundary. */
class FormBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error("the Tasks form failed to render", error);
    this.props.onFail();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function TasksDialogHost({ dialog, onAnswer }: { dialog: HeldTasksDialog | null; onAnswer: (id: string, answer: TasksDialogAnswer) => void }) {
  const id = dialog?.id ?? "";
  const req = dialog?.req ?? null;
  // One object per dialog: the page's form runs its opening once, on mount.
  const form = useMemo(
    () =>
      req?.kind === "form"
        ? {
            open: req.open,
            planning: req.planning,
            onChanged: () => onAnswer(id, "changed"),
            onClosed: () => onAnswer(id, "closed"),
          }
        : null,
    // `onAnswer` is the host's, re-made each render; the dialog is the identity.
    [id],
  );
  const scope = useMemo(
    () => (req?.kind === "form" && req.scope ? { project: req.scope.project, entry: req.scope.entry } : undefined),
    [id],
  );
  if (!dialog || !req) return null;
  if (req.kind === "form" && form) {
    return (
      <FormBoundary key={id} onFail={() => onAnswer(id, "closed")}>
        <Suspense fallback={null}>
          <Scheduled scope={scope} dialog={form} />
        </Suspense>
      </FormBoundary>
    );
  }
  if (req.kind === "erase") {
    return <EraseTaskModal key={id} task={req.task} onClose={() => onAnswer(id, "closed")} onDone={() => onAnswer(id, "done")} />;
  }
  if (req.kind === "confirm") {
    return (
      <ConfirmDialog
        key={id}
        title={req.title}
        message={req.message}
        confirmLabel={req.confirmLabel}
        danger={req.danger}
        onConfirm={() => onAnswer(id, "confirmed")}
        onCancel={() => onAnswer(id, "closed")}
      />
    );
  }
  return null;
}
