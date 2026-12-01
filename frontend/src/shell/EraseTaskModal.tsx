// LIFTED to `platform/ui/EraseTaskModal.tsx` (Akshil, 2026-09-08: "Delete task:
// reuse the Tasks page modal, not a new design").
//
// The Claude chat's kebab needs this exact dialog — same words, same behaviour
// — and an app may not import from `shell` (check-boundaries). Its two
// dependencies were already platform-only (`eraseTask`, the shared `Modal`
// chassis), so the component moved down a layer and this file is the Tasks
// page's door onto it: the Tasks views keep importing `./EraseTaskModal`.
//
// IN A WORKSPACE TAB THE HOST DRAWS IT (SPEC §56 WS-49; owner, 2026-12-01:
// the Tasks page's dialogs cover the whole window, not the tab): the task's
// key and number go to the host as data, the erase runs there, and "done" or
// "closed" comes back (shell/tasks-tab `HostDrawn`). Everywhere else it is
// the platform's dialog, unchanged.
import type { ComponentProps } from "react";
import { EraseTaskModal as PlatformEraseTaskModal } from "@platform/ui/EraseTaskModal";
import { announceTasksChanged } from "@platform/lib/tasksChanged";
import { HostDrawn, IN_WS_TAB } from "./tasks-tab";

export function EraseTaskModal(props: ComponentProps<typeof PlatformEraseTaskModal>) {
  const local = <PlatformEraseTaskModal {...props} />;
  if (!IN_WS_TAB) return local;
  return (
    <HostDrawn
      req={{ kind: "erase", task: { key: props.task.key, task_id: props.task.task_id } }}
      onAnswer={(answer) => {
        if (answer === "done") {
          // The platform dialog's own order: the caller first, then this
          // document's listings (the host's erase woke only the host's).
          props.onDone();
          announceTasksChanged();
        } else if (answer === "closed" || answer === "left") props.onClose();
      }}
      local={local}
    />
  );
}
