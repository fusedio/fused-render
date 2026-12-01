// THE STRIP'S + (SPEC §56 WS-44; owner, 2026-12-01: "in new tab we open a
// page — instead of that, on click have a dropdown menu open, which has
// canvases, projects, favourites, and recent files"): a menu under the +, not
// a page in a tab. Four kinds, in the order he named them, each a row with a
// submenu behind it — the kind's "+" row where it has one (New canvas, New
// app), then every row it has (newtab-lib `newTabMenu`). A pick opens in a
// NEW TAB by the host's open rules (a page already in a tab is switched to).
//
// The host's document draws it, over the tabs' frames, and it OUTLIVES ITS
// LISTS: the frames record the files they open and the sidebar's rows stamp
// the desk without a word to this component, so each opening reads the
// recents and the desk again. The window losing focus closes it (as it
// closes the shell's other menus). ⌘T opens it too, from any frame (the
// host's `newTab`), the keyboard on it; closed with nothing picked, the
// keyboard goes back to the frame it came from (`returnFocus`).
import { useEffect, useState, type ReactNode } from "react";
import { Clock, Plus, Star } from "lucide-react";
import { armBookmark } from "@platform/lib/bookmarks";
import { chordLabel, MOD_LABEL } from "@platform/lib/platform";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@platform/shadcn/ui/dropdown-menu";
import { hydrateRecents } from "@apps/explorer/lib/recents";
import { TabIcon } from "./TabStrip";
import { newTabMenu, type NewTabMenuKind, type NewTabRow, type NewTabSectionId } from "./newtab-lib";
import { RowIcon, stampDeskOpen, useNewTabInput } from "./newtab-rows";

const LUCIDE = { size: 14, strokeWidth: 2, "aria-hidden": true, className: "ws-tab-icon" } as const;

/** A kind's own glyph: the strip's icon for its pages where it has one. */
const KIND_GLYPH: Record<NewTabSectionId, ReactNode> = {
  canvases: <TabIcon tab={{ kind: "canvas", icon: null, home: false }} />,
  projects: <TabIcon tab={{ kind: "app", icon: null, home: false }} />,
  favourites: <Star {...LUCIDE} />,
  recent: <Clock {...LUCIDE} />,
};

const POPUP = "ws-newmenu w-auto";
const ITEM = "ws-newmenu-item";

export default function NewTabMenu({
  home,
  open,
  onOpenChange,
  onOpenPage,
  onNewApp,
  returnFocus,
}: {
  home: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open `href` in a new tab (the host's open rules). */
  onOpenPage: (href: string) => void;
  /** The sidebar's New app composer, in the window's modal. */
  onNewApp: () => void;
  /** Closed with nothing picked: where the keyboard goes back to, when it
   *  is not the + (⌘T pressed inside a tab's frame). Null: the default. */
  returnFocus?: () => HTMLElement | null;
}) {
  // Each opening reads the lists again (header).
  const [opens, setOpens] = useState(0);
  useEffect(() => {
    if (!open) return;
    setOpens((n) => n + 1);
    void hydrateRecents();
  }, [open]);
  const kinds = newTabMenu(useNewTabInput(home, opens));

  useEffect(() => {
    if (!open) return;
    const close = () => onOpenChange(false);
    window.addEventListener("blur", close);
    return () => window.removeEventListener("blur", close);
  }, [open, onOpenChange]);

  const pick = (r: NewTabRow) => {
    if (r.deskPath) stampDeskOpen(r.deskPath);
    // A favourite is armed before it opens, as the sidebar's row arms it:
    // in the host the arm is the open's that follows (WS-38).
    if (r.bookmark) armBookmark(r.bookmark.id, r.bookmark.url);
    onOpenPage(r.href);
  };

  const kindLabel = (k: NewTabMenuKind) => (
    <>
      <span className="ws-newtab-ico" aria-hidden="true">
        {KIND_GLYPH[k.id]}
      </span>
      <span className="ws-newmenu-name">{k.title}</span>
    </>
  );

  return (
    <DropdownMenu open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DropdownMenuTrigger
        render={
          // A pointer target like the arrows; the keyboard has ⌘T.
          <button
            type="button"
            className={"ws-strip-new" + (open ? " is-open" : "")}
            tabIndex={-1}
            aria-label="New tab"
            title={open ? undefined : `New tab (${chordLabel([MOD_LABEL, "T"])})`}
          >
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        }
      />
      <DropdownMenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        aria-label="New tab"
        className={POPUP}
        finalFocus={() => returnFocus?.() ?? true}
      >
        {kinds.map((k) =>
          // Nothing behind it: the row keeps its place, dimmed.
          !k.add && k.rows.length === 0 ? (
            <DropdownMenuItem key={k.id} disabled className={ITEM}>
              {kindLabel(k)}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuSub key={k.id}>
              <DropdownMenuSubTrigger className={ITEM}>{kindLabel(k)}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent sideOffset={6} aria-label={k.title} className={POPUP + " ws-newmenu-sub"}>
                {k.add && (
                  <DropdownMenuItem
                    className={ITEM + " ws-newmenu-add"}
                    onClick={() => (k.add!.href === null ? onNewApp() : onOpenPage(k.add!.href))}
                  >
                    <span className="ws-newtab-ico ws-newtab-plus" aria-hidden="true">
                      +
                    </span>
                    <span className="ws-newmenu-name">{k.add.label}</span>
                  </DropdownMenuItem>
                )}
                {k.add && k.rows.length > 0 && <DropdownMenuSeparator className="ws-newmenu-sep" />}
                {k.rows.map((r) => (
                  <DropdownMenuItem
                    key={r.key}
                    className={ITEM}
                    title={r.location ? `${r.name} — ${r.location}` : r.name}
                    onClick={() => pick(r)}
                  >
                    <RowIcon icon={r.icon} />
                    <span className="ws-newmenu-name">{r.name}</span>
                    {r.location && <span className="ws-newtab-place">{r.location}</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
