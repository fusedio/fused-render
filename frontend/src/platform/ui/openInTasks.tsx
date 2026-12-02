import { ListTodo } from "lucide-react";
import { TASK_ACTION_LABELS, openInTasksHref } from "@platform/lib/task-actions";
import { isWorkspaceHost } from "@platform/lib/workspace-bridge";

/** The ⋮ row "Open in Tasks" (a `KebabExtraItem`'s shape), or null when it
 *  does not apply — see `openInTasksHref`. `onOpen` is the host's own way of
 *  going to a page (its door's route, and whatever it does to close after). */
export function openInTasksItem(opts: {
  on: boolean;
  taskKey: string | null | undefined;
  pathname?: string;
  onOpen: (href: string) => void;
}): { label: string; icon: React.ReactNode; onClick: () => void } | null {
  const href = openInTasksHref({
    on: opts.on,
    taskKey: opts.taskKey,
    // A WORKSPACE HOST draws no page of its own: its location mirrors the
    // active tab, so a Tasks tab on screen would hide the row from the
    // panel's chat and the rail's cards, which are never on the Tasks page
    // (SPEC §56 WS-49).
    pathname: opts.pathname ?? (typeof location === "undefined" || isWorkspaceHost() ? "" : location.pathname),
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
