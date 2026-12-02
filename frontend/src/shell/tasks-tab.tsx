// THE TASKS PAGE AS A WORKSPACE TAB, the tab's React half (SPEC §56 WS-49;
// tasks-tab-lib is the pure half, workspace/TasksDialogHost the host's). A
// modal mounted in a tab's frame covers only that tab (owner, 2026-12-01:
// the Tasks page's dialogs must cover the whole window), so in a tab every
// dialog the Tasks views raise is asked of the host, which draws it in its
// own document and answers. With no host to take it (none, or one that
// refuses) the page draws its own, as it always did. Outside a tab nothing
// here does anything.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { WS_ROLE } from "@platform/lib/router";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { ConfirmDialog } from "@apps/explorer/FsDialogs";
import { isTasksDialogAnswer, WS_TASKS_DIALOG_EVENT, type TasksDialogAnswer, type TasksDialogRequest } from "./tasks-tab-lib";

/** Is this document a workspace TAB (the host's own document and a page off
 *  the flag are not)? */
export const IN_WS_TAB = WS_ROLE === "tab";

/** A request the host took: `close` lets it go (the host's dialog goes,
 *  unanswered); `stop` only stops listening (the dialog stays up). */
export interface HostDialog {
  close(): void;
  stop(): void;
}

/**
 * ASK THE HOST TO DRAW `req` over the whole window. `onAnswer` hears each
 * answer (`changed` any number of times; the others end it). Null when no
 * host took it — the caller draws its own.
 */
export function askHostDialog(req: TasksDialogRequest, onAnswer: (answer: TasksDialogAnswer) => void): HostDialog | null {
  if (!IN_WS_TAB || typeof window === "undefined") return null;
  const host = workspaceHost();
  if (!host?.tasksDialog) return null;
  let id: string | null;
  try {
    id = host.tasksDialog(window, req);
  } catch {
    return null;
  }
  if (!id) return null;
  let ended = false;
  const listen = (e: Event) => {
    const d = (e as CustomEvent<{ id?: unknown; answer?: unknown } | null>).detail;
    if (!d || d.id !== id || !isTasksDialogAnswer(d.answer)) return;
    if (d.answer !== "changed") {
      ended = true;
      window.removeEventListener(WS_TASKS_DIALOG_EVENT, listen);
    }
    onAnswer(d.answer);
  };
  window.addEventListener(WS_TASKS_DIALOG_EVENT, listen);
  const stop = () => window.removeEventListener(WS_TASKS_DIALOG_EVENT, listen);
  return {
    stop,
    close: () => {
      stop();
      if (ended) return;
      ended = true;
      try {
        host.closeTasksDialog?.(window, id);
      } catch {
        /* host gone */
      }
    },
  };
}

/** Focus back where it was before a host-drawn dialog took it, when that is
 *  still on the page. */
export function refocus(el: Element | null): void {
  if (el instanceof HTMLElement && el.isConnected && el !== document.body) el.focus({ preventScroll: true });
}

/**
 * A DIALOG A TASKS VIEW MOUNTS, drawn by the host while this document is a
 * tab: asked on mount, let go on unmount (the view dropped the question),
 * its answers handed to `onAnswer`. `local` is the page's own dialog, drawn
 * here when the host took nothing — and everywhere outside a tab.
 */
export function HostDrawn({ req, onAnswer, local }: { req: TasksDialogRequest; onAnswer: (answer: TasksDialogAnswer) => void; local: ReactNode }) {
  const [own, setOwn] = useState(!IN_WS_TAB);
  const reqRef = useRef(req);
  const answerRef = useRef(onAnswer);
  answerRef.current = onAnswer;
  // What had the keyboard when the dialog was asked for (the trash, the
  // archive button): it gets it back once the dialog is answered.
  const back = useRef<Element | null>(typeof document === "undefined" ? null : document.activeElement);
  useEffect(() => {
    if (own) return;
    const asked = askHostDialog(reqRef.current, (answer) => {
      if (answer !== "changed" && answer !== "left") refocus(back.current);
      answerRef.current(answer);
    });
    if (!asked) {
      setOwn(true);
      return;
    }
    return () => asked.close();
    // Asked once, for the life of this mount.
  }, []);
  return own ? <>{local}</> : null;
}

/** THE TASKS VIEWS' ARCHIVE QUESTION (archive-confirm, TaskBulk): the shared
 *  ConfirmDialog — the host's in a tab (header). */
export function TasksConfirmDialog(p: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const local = (
    <ConfirmDialog title={p.title} message={p.message} confirmLabel={p.confirmLabel} danger={p.danger ?? false} onConfirm={p.onConfirm} onCancel={p.onCancel} />
  );
  if (!IN_WS_TAB) return local;
  return (
    <HostDrawn
      req={{ kind: "confirm", title: p.title, message: p.message, confirmLabel: p.confirmLabel, danger: p.danger ?? false }}
      onAnswer={(answer) => {
        if (answer === "confirmed") p.onConfirm();
        else if (answer === "closed" || answer === "left") p.onCancel();
      }}
      local={local}
    />
  );
}
