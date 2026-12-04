// THE TABS-MODE RAIL'S "MORE" LISTS (owner, 2026-12-04): a group that cannot
// draw every item of its list as an icon ends in a "more" button
// (sidebar-rail-lib `railGroupShown`, "only on overflow", like Chrome's » on
// its bookmarks bar), and pressing it opens the whole list beside the rail —
// one menu for both groups (GlobalSidebar `railMenu`):
//   - the FAVOURITES': every favourite, in the sidebar's order, out of their
//     folders, a missing one left out (`railFavourites`), each row its emoji
//     or the rail's "★"; a row does what the favourite's rail icon does for a
//     page not on screen (armed, then a tab of its own), and the row of the
//     page on screen just closes the list (no icon picker from here);
//   - RECENT's ("on left rail we have recent apps, capped to 7, can we have a
//     ... there as well, there it lists all recents opened"): every app and
//     canvas the reader OPENED, last opened first, a row never opened left
//     out (`railRecentsListed`), each row the icon the rail draws for it; a
//     row does what its Recent icon does (its own tab, or the tab already on
//     it).
// Each row: its icon, its name (ellipsized, the whole name its tooltip), and
// the page on screen marked (`aria-current`, bold).
//
// The + menu's own menu and look (NewTabMenu: `.ws-newmenu`, workspace.css),
// with no trigger of its own: the rail's button is the frame's
// (SidebarFrame), so the list stands by it (`anchor`) — to its right, its
// bottom level with the button's; where that does not fit (Recent's button
// stands mid-rail) the menu flips to its top and then shifts, so it never
// leaves the window. The menu's keys: arrows walk the rows, Enter opens one,
// Escape closes and hands the keys back to the button. Its backdrop takes
// the pointer while it is up, so no rail icon's hint can come up over it.
import { useEffect, useRef, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@platform/shadcn/ui/dropdown-menu";

/** The favourites' button's name and tooltip, and its list's: the rail and
 *  the + menu say "Favourites" (BookmarksSection's heading, newtab-lib's
 *  kind). */
export const RAIL_FAVS_MORE_LABEL = "All favourites";
/** Recent's: the rail's word for that group is "Recent". */
export const RAIL_RECENTS_MORE_LABEL = "All recent";

export interface RailListRow {
  key: string;
  /** The row's glyph, in its own slot (`.ws-newtab-ico`). */
  icon: ReactNode;
  name: string;
  /** Its page is the one on screen (the host's active tab): marked. */
  current: boolean;
  /** What the row's press does; left out, the press only closes the list
   *  (a favourite already on screen). */
  onPick?: () => void;
}

export default function RailListMenu({
  anchor,
  open,
  label,
  rows,
  onClose,
}: {
  /** The rail's more button (the last one pressed): kept while the list
   *  closes, so its exit animation stays where it stood. */
  anchor: HTMLElement | null;
  open: boolean;
  /** The list's accessible name: its button's. */
  label: string;
  rows: readonly RailListRow[];
  onClose: () => void;
}) {
  // How this opening closed, for where the keys go (`finalFocus`): Escape
  // gives them back to the button, and so does a row that only closes the
  // list picked BY KEYBOARD (by the pointer, nowhere: the button's focus
  // would bring its hint up for nothing); a pick that opens a page leaves
  // them to its tab; a press outside or the window losing focus leaves them
  // where the reader put them.
  const how = useRef<"page" | "back" | "here" | null>(null);
  useEffect(() => {
    if (open) how.current = null;
  }, [open]);
  // The window losing focus closes it, as it closes the + menu and the
  // Settings menu.
  useEffect(() => {
    if (!open) return;
    window.addEventListener("blur", onClose);
    return () => window.removeEventListener("blur", onClose);
  }, [open, onClose]);
  return (
    <DropdownMenu
      open={open && anchor !== null}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details?.reason === "escape-key") how.current = "back";
        onClose();
      }}
    >
      <DropdownMenuContent
        anchor={anchor}
        side="right"
        align="end"
        sideOffset={8}
        aria-label={label}
        className="ws-newmenu w-auto sidebar-list-menu"
        finalFocus={(type) => {
          const back = how.current === "back" || (how.current === "here" && type === "keyboard");
          return back && anchor?.isConnected ? anchor : false;
        }}
      >
        {rows.map((r) => (
          <DropdownMenuItem
            key={r.key}
            className="ws-newmenu-item"
            title={r.name}
            aria-current={r.current ? "page" : undefined}
            onClick={() => {
              if (!r.onPick) {
                how.current = "here";
                return;
              }
              how.current = "page";
              r.onPick();
            }}
          >
            {r.icon}
            <span className="ws-newmenu-name">{r.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
