import { ListTodo } from "lucide-react";
import { TASK_ACTION_LABELS, openInTasksHref } from "@platform/lib/task-actions";
import { workspaceHost } from "@platform/lib/workspace-bridge";

/** The ⋮ row "Open in Tasks" (a `KebabExtraItem`'s shape), or null when it
 *  does not apply — see `openInTasksHref`. `onOpen` is the host's own way of
 *  going to a page (its door's route, and whatever it does to close after). */
export function openInTasksItem(opts: {
  on: boolean;
  taskKey: string | null | undefined;
  pathname?: string;
  onOpen: (href: string) => void;
}): { label: string; icon: React.ReactNode; onClick: () => void } | null {
  // NOT IN A WORKSPACE (owner, 2026-12-03: "also the Open in Tasks option in
  // the more-options dropdown" — gone, tabs mode only): the Tasks page is a
  // tab of its own there, one click away on the strip, and the row was one
  // more line in every chat's and card's menu. The host's own document (the
  // panel's chat, the rail's cards) and each tab's frame alike.
  if (workspaceHost()) return null;
  const href = openInTasksHref({
    on: opts.on,
    taskKey: opts.taskKey,
    pathname: opts.pathname ?? (typeof location === "undefined" ? "" : location.pathname),
  });
  if (!href) return null;
  return {
    label: TASK_ACTION_LABELS.openInTasks,
    icon: <ListTodo size={16} strokeWidth={1.6} aria-hidden="true" />,
    onClick: () => opts.onOpen(href),
  };
}

/** `<Kebab {...openInTasksProps(item)} />`: the row as `extraItems`, or no prop. */
export function openInTasksProps<T>(item: T | null): { extraItems?: T[] } {
  return item ? { extraItems: [item] } : {};
}
