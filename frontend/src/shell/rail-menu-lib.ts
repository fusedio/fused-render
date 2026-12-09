// THE SIDEBAR RAIL'S RIGHT-CLICK on a Recent icon (owner, 2026-12-09): the
// explorer's own menu for the thing — bar-menus' `entryMenu` for an app or a
// canvas, from the same row builders — then the rail's own group: the
// canvas's Rename…, the task verbs, and Hide. No Open / Open in new tab: a
// click on the icon opens it. A folder that is gone keeps the explorer rows,
// disabled; the rail group still acts on the desk row.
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

export function railRowMenu(
  row: { canvas: boolean; exists: boolean },
  rows: EntryMenuRows,
  on: RailRowActions,
): MenuEntry[] {
  const explorer = entryMenu(row.canvas ? "canvas" : "app", rows).map((r) =>
    r === "separator" || row.exists ? r : { ...r, disabled: true },
  );
  const rail: MenuEntry[] = [
    ...(row.canvas
      ? ([
          { label: "Rename…", icon: MenuIcons.rename, disabled: !on.onRenameCanvas, onClick: () => on.onRenameCanvas?.() },
          "separator",
        ] as MenuEntry[])
      : []),
    { label: "Mark all tasks as read", icon: MenuIcons.unread, onClick: on.onRead },
    { label: "Archive all tasks", icon: MenuIcons.compress, onClick: on.onArchive },
    "separator",
    { label: row.canvas ? "Hide from canvases" : "Hide from recents", icon: MenuIcons.trash, onClick: on.onHide },
  ];
  return explorer.length ? [...explorer, "separator", ...rail] : rail;
}
