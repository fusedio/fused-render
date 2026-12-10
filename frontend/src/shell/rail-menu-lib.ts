// THE SIDEBAR RAIL'S RIGHT-CLICK on a Recent icon (owner, 2026-12-09): the
// explorer's own menu for the thing — bar-menus' `entryMenu` for an app or a
// canvas, from the same row builders. An app's is that and nothing more
// (owner, 2026-12-09); a canvas keeps the rail's own group after it — its
// Rename…, the task verbs, and Hide. No Open / Open in new tab: a click on the
// icon opens it. A folder that is gone keeps the explorer rows, disabled.
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { entryMenu, type EntryMenuRows } from "@apps/explorer/lib/bar-menus";

export interface RailRowActions {
  /** A canvas's own Rename… (the server and the clone together); absent, the
   *  row shows disabled. Not on an app: its Rename app… is the explorer's. */
  onRenameCanvas?: () => void;
  onRead: () => void;
  onArchive: () => void;
  onHide: () => void;
}

/** A GROUP OF TASKS' TWO ROWS — read them all, archive them all: a canvas's
 *  tasks here, and the right rail's count item's hidden tasks (ClaudeRail
 *  `openMoreMenu`; owner, 2026-12-10: its right-click "consistent with the
 *  left rail canvas menu extras"). One copy of the words and marks. */
export function railTasksRows(on: { onRead: () => void; onArchive: () => void }): MenuEntry[] {
  return [
    { label: "Mark all tasks as read", icon: MenuIcons.unread, onClick: on.onRead },
    { label: "Archive all tasks", icon: MenuIcons.compress, onClick: on.onArchive },
  ];
}

export function railRowMenu(
  row: { canvas: boolean; exists: boolean },
  rows: EntryMenuRows,
  on: RailRowActions,
): MenuEntry[] {
  const explorer = entryMenu(row.canvas ? "canvas" : "app", rows).map((r) =>
    r === "separator" || row.exists ? r : { ...r, disabled: true },
  );
  if (!row.canvas) return explorer;
  const rail: MenuEntry[] = [
    { label: "Rename…", icon: MenuIcons.rename, disabled: !on.onRenameCanvas, onClick: () => on.onRenameCanvas?.() },
    "separator",
    ...railTasksRows(on),
    "separator",
    { label: "Hide from canvases", icon: MenuIcons.trash, onClick: on.onHide },
  ];
  return explorer.length ? [...explorer, "separator", ...rail] : rail;
}
