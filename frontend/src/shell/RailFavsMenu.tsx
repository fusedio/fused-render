// THE FAVOURITES' "MORE" ON THE TABS-MODE RAIL (owner, 2026-12-04: a more
// item "only on overflow", like Chrome's » on its bookmarks bar). When the
// rail cannot draw every favourite as an icon — more than its seven seats
// (D1577's cap), or the height fit took some — the group's last seat is a
// "more" button (sidebar-rail-lib `railFavsShown`), and pressing it opens
// this list beside the rail: EVERY favourite, in the sidebar's order, out of
// their folders, a missing one left out (`railFavourites`), each row its
// emoji or the rail's "★" and its name. A row does what the favourite's rail
// icon does for a page not on screen (GlobalSidebar `tabsFavs`: armed, then a
// tab of its own); the row of the page on screen just closes the list (no
// icon picker from here).
//
// The + menu's own menu and look (NewTabMenu: `.ws-newmenu`, workspace.css),
// with no trigger of its own: the rail's button is the frame's
// (SidebarFrame), so the list stands by it (`anchor`) — to its right, its
// bottom level with the button's, so it never leaves the window. The menu's
// keys: arrows walk the rows, Enter opens one, Escape closes and hands the
// keys back to the button. Its backdrop takes the pointer while it is up, so
// no rail icon's hint can come up over it.
import { useEffect, useRef } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@platform/shadcn/ui/dropdown-menu";
import type { Bookmark } from "@platform/lib/bookmarks";

/** The button's name and tooltip, and the list's: the rail and the + menu
 *  say "Favourites" (BookmarksSection's heading, newtab-lib's kind). */
export const RAIL_FAVS_MORE_LABEL = "All favourites";

export default function RailFavsMenu({
  anchor,
  open,
  favourites,
  here,
  onOpen,
  onClose,
}: {
  /** The rail's more button (the last one pressed): kept while the list
   *  closes, so its exit animation stays where it stood. */
  anchor: HTMLElement | null;
  open: boolean;
  favourites: readonly Bookmark[];
  /** The page on screen (the host's active tab): its row is marked. */
  here: string;
  /** A favourite picked that is not the page on screen. */
  onOpen: (b: Bookmark) => void;
  onClose: () => void;
}) {
  // How this opening closed, for where the keys go (`finalFocus`): Escape
  // gives them back to the button, and so does the row of the page on
  // screen picked BY KEYBOARD (by the pointer, nowhere: the button's focus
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
        aria-label={RAIL_FAVS_MORE_LABEL}
        className="ws-newmenu w-auto sidebar-favs-menu"
        finalFocus={(type) => {
          const back = how.current === "back" || (how.current === "here" && type === "keyboard");
          return back && anchor?.isConnected ? anchor : false;
        }}
      >
        {favourites.map((b) => {
          const current = b.url === here;
          return (
            <DropdownMenuItem
              key={b.id}
              className="ws-newmenu-item"
              title={b.name}
              aria-current={current ? "page" : undefined}
              onClick={() => {
                if (current) {
                  how.current = "here";
                  return;
                }
                how.current = "page";
                onOpen(b);
              }}
            >
              <span className="ws-newtab-ico" aria-hidden="true">
                <span className="ws-newtab-emoji">{b.icon ?? "★"}</span>
              </span>
              <span className="ws-newmenu-name">{b.name}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
