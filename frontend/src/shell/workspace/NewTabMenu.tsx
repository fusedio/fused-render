// THE STRIP'S + (SPEC §56 WS-44; owner, 2026-12-01: "in new tab we open a
// page — instead of that, on click have a dropdown menu open, which has
// canvases, projects, favourites, and recent files"): a menu under the +, not
// a page in a tab. Four kinds, in the order he named them, each a row with a
// submenu behind it — the kind's "+" row where it has one (New canvas, New
// app), then every row it has (newtab-lib `newTabMenu`). Around them, the
// pages the sidebar names (same day: "add home page, AI models page,
// community page, settings page"): Home, AI Models and Community above as
// plain rows, and Settings at the foot — the sidebar's own Settings menu
// (shell/settings-menu: its pages, and Help with the tours), not one page
// ("settings only opens preferences? check settings in the left side
// menu"). A pick opens in a NEW TAB by the host's open rules (a page already
// in a tab — Home always — is switched to).
//
// The host's document draws it, over the tabs' frames, and it OUTLIVES ITS
// LISTS: the frames record the files they open and the sidebar's rows stamp
// the desk without a word to this component, so each opening reads the
// recents and the desk again. The window losing focus closes it (as it
// closes the shell's other menus). ⌘T opens it too, from any frame (the
// host's `newTab`), the keyboard on it. WHERE THE KEYBOARD GOES WHEN IT
// CLOSES: after a pick of a page, to the tab that pick shows (a new one, or
// the one it switched to — so a pick of the page already on screen does not
// leave the keys nowhere); after one that opens something of its own (the
// New app modal, a tour), nowhere; with nothing picked, back to the frame ⌘T
// was pressed in, else the +.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Clock, Plus, Settings, Star } from "lucide-react";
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
import { tabHref } from "@apps/ai_models/routes";
import { hydrateRecents } from "@apps/explorer/lib/recents";
import { settingsMenuEntries, type PrefsMenuEntry } from "@shell/settings-menu";
import { TabIcon } from "./TabStrip";
import {
  newTabMenu,
  newTabMenuPages,
  type NewTabMenuKind,
  type NewTabMenuPage,
  type NewTabRow,
  type NewTabSectionId,
} from "./newtab-lib";
import { RowIcon, stampDeskOpen, useNewTabInput } from "./newtab-rows";

const LUCIDE = { size: 14, strokeWidth: 2, "aria-hidden": true, className: "ws-tab-icon" } as const;

/** A kind's own glyph: the strip's icon for its pages where it has one. */
const KIND_GLYPH: Record<NewTabSectionId, ReactNode> = {
  canvases: <TabIcon tab={{ kind: "canvas", icon: null, home: false }} />,
  projects: <TabIcon tab={{ kind: "app", icon: null, home: false }} />,
  favourites: <Star {...LUCIDE} />,
  recent: <Clock {...LUCIDE} />,
};

// The sidebar's own AI Models door (GlobalSidebar `AI_MODELS_HOME`).
const PAGES = newTabMenuPages(tabHref("playground", ""));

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
  /** Where the keyboard goes when the menu closes (header): the shown tab's
   *  frame after a page was picked; else the frame ⌘T was pressed in. Null:
   *  the menu's own default (the +). */
  returnFocus?: (pickedPage: boolean) => HTMLElement | null;
}) {
  // Each opening reads the lists again (header). The recents store says it
  // changed only when the sidebar's three slots did, so the read's own
  // answer draws the menu again — a reorder further down is still a reorder
  // of this list.
  const [opens, setOpens] = useState(0);
  const [, setRecentsRead] = useState(0);
  // What was picked in this opening (header): a page, or something that
  // takes the keyboard itself.
  const picked = useRef<"page" | "own" | null>(null);
  // Where this opening's close sends the keyboard, asked of the host ONCE:
  // the menu and every submenu standing at the close each ask.
  const closeTarget = useRef<HTMLElement | null | undefined>(undefined);
  const openNow = useRef(open);
  openNow.current = open;
  useEffect(() => {
    if (!open) return;
    picked.current = null;
    closeTarget.current = undefined;
    setOpens((n) => n + 1);
    void hydrateRecents().then(() => setRecentsRead((n) => n + 1));
  }, [open]);
  const input = useNewTabInput(home, opens);
  const kinds = newTabMenu(input);
  const settings = settingsMenuEntries(input.canvasesOn);

  useEffect(() => {
    if (!open) return;
    const close = () => onOpenChange(false);
    window.addEventListener("blur", close);
    return () => window.removeEventListener("blur", close);
  }, [open, onOpenChange]);

  const pick = (r: NewTabRow) => {
    picked.current = "page";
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

  // Where the keyboard goes on close (header). A function here overrides
  // the menu's own "focus has moved on" check, so after a pick that takes
  // the keyboard itself this must answer false: the default would pull it
  // back to the + over the modal.
  const finalFocus = () => {
    if (picked.current === "own") return false;
    if (closeTarget.current === undefined) closeTarget.current = returnFocus?.(picked.current === "page") ?? null;
    return closeTarget.current ?? true;
  };
  // A submenu closing by itself (←, the pointer moving on) hands the keys
  // back to its own row; closing WITH the menu it must give the menu's
  // answer, or its default — its row, gone, then the + — lands last.
  const subFinalFocus = () => (openNow.current ? true : finalFocus());

  const pageRow = (p: NewTabMenuPage) => (
    <DropdownMenuItem
      key={p.key}
      className={ITEM}
      onClick={() => {
        picked.current = "page";
        onOpenPage(p.href);
      }}
    >
      <span className="ws-newtab-ico" aria-hidden="true">
        <TabIcon tab={{ kind: p.kind, icon: null, home: false }} />
      </span>
      <span className="ws-newmenu-name">{p.title}</span>
    </DropdownMenuItem>
  );

  // THE SETTINGS MENU'S ENTRIES, as the sidebar's pop-up lists them: a page
  // opens in a tab, an `onPick` entry (a tour) runs in place, and Help is a
  // flyout of its own. `icons`: the group reserves the icon column only
  // where one of its entries has an icon (the tours are plain titles).
  const settingsRows = (entries: (PrefsMenuEntry | "separator")[], path: string): ReactNode => {
    const icons = entries.some((e) => e !== "separator" && e.icon != null);
    return entries.map((e, i) => {
      const key = path + "/" + (e === "separator" ? "sep" + i : e.href);
      if (e === "separator") return <DropdownMenuSeparator key={key} className="ws-newmenu-sep" />;
      const label = (
        <>
          {icons && (
            <span className="ws-newtab-ico" aria-hidden="true">
              {e.icon}
            </span>
          )}
          <span className="ws-newmenu-name">{e.label}</span>
        </>
      );
      if (e.submenu) {
        return (
          <DropdownMenuSub key={key}>
            <DropdownMenuSubTrigger className={ITEM}>{label}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent finalFocus={subFinalFocus} sideOffset={6} aria-label={e.label} className={POPUP + " ws-newmenu-sub"}>
              {settingsRows(e.submenu, key)}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        );
      }
      return (
        <DropdownMenuItem
          key={key}
          className={ITEM}
          disabled={!!e.disabled}
          onClick={() => {
            picked.current = e.onPick ? "own" : "page";
            if (e.onPick) e.onPick();
            else onOpenPage(e.href);
          }}
        >
          {label}
        </DropdownMenuItem>
      );
    });
  };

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
        finalFocus={finalFocus}
      >
        {PAGES.map(pageRow)}
        <DropdownMenuSeparator className="ws-newmenu-sep" />
        {kinds.map((k) =>
          // Nothing behind it: the row keeps its place, dimmed.
          !k.add && k.rows.length === 0 ? (
            <DropdownMenuItem key={k.id} disabled className={ITEM}>
              {kindLabel(k)}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuSub key={k.id}>
              <DropdownMenuSubTrigger className={ITEM}>{kindLabel(k)}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent finalFocus={subFinalFocus} sideOffset={6} aria-label={k.title} className={POPUP + " ws-newmenu-sub"}>
                {k.add && (
                  <DropdownMenuItem
                    className={ITEM + " ws-newmenu-add"}
                    onClick={() => {
                      picked.current = k.add!.href === null ? "own" : "page";
                      if (k.add!.href === null) onNewApp();
                      else onOpenPage(k.add!.href);
                    }}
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
        <DropdownMenuSeparator className="ws-newmenu-sep" />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={ITEM}>
            <span className="ws-newtab-ico" aria-hidden="true">
              <Settings {...LUCIDE} />
            </span>
            <span className="ws-newmenu-name">Settings</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent finalFocus={subFinalFocus} sideOffset={6} aria-label="Settings" className={POPUP + " ws-newmenu-sub ws-newmenu-settings"}>
            {settingsRows(settings, "settings")}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
