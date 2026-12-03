// THE STRIP'S + (SPEC §56 WS-44; owner, 2026-12-01: "in new tab we open a
// page — instead of that, on click have a dropdown menu open, which has
// canvases, projects, favourites, and recent files"): a menu under the +, not
// a page in a tab. Four kinds, in the left sidebar's order, each a row with a
// submenu behind it — the kind's "+" row where it has one (New canvas, New
// app), then every row it has (newtab-lib `newTabMenu`). Around them, the
// pages the sidebar names (same day: "add home page, AI models page,
// community page, settings page"): Home, AI Models and Community above as
// plain rows — Tasks right after Home and Bots after it, each a tab of its
// own since it left the panel (WS-49, WS-50; Bots only where the app offers
// it, the rail's old Bots door's gate) — and Settings at the foot — the sidebar's own Settings menu
// (shell/settings-menu: its pages, and Help with the tours), not one page
// ("settings only opens preferences? check settings in the left side
// menu"). A pick opens in a NEW TAB by the host's open rules (a page already
// in a tab — Home always — is switched to).
//
// SEARCH HEADS IT (owner, 2026-12-01: "add the search icon top of the menu,
// and on the same row, on the right side, the shortcut for it"): the
// sidebar's Search row — the window's in-app search (SPEC §57; owner,
// 2026-12-02: it was the native launcher panel, so a browser had no row), its
// shortcut (⌘K, as Settings › Keyboard has it) at the row's right end. On
// every platform. The `/new-tab` page is not a stand-in for it ("the new tab
// thing is gone").
//
// BROWSER right under it where web pages open as tabs (SPEC §58; the feature
// on, the desktop app's Chromium window): a blank browser tab, its address
// field taking the keyboard. Nowhere else.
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
// New app modal, a tour, the search), nowhere; closed by the window losing
// focus, nowhere — the reader put the keys where they are; by a press
// outside it (the menu's own backdrop takes a press on the page, so the
// page never hears it), to the tab on screen, which is what was pressed;
// with nothing picked otherwise (Esc, the +'s second click), back to the
// frame ⌘T was pressed in, else the +.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Clock, Plus, Search, Settings, Star } from "lucide-react";
import { armBookmark } from "@platform/lib/bookmarks";
import { useBotsAvailable } from "@platform/lib/bots-available";
import { useExpertsEnabled } from "@platform/lib/experts-flag";
import { chordLabel, MOD_LABEL } from "@platform/lib/platform";
import { useSearchKeyLabel } from "@platform/lib/search-key";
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
import { BROWSER_URL } from "./workspace-lib";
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
const AI_MODELS = tabHref("playground", "");

const POPUP = "ws-newmenu w-auto";
// ONE LIST BESIDE THE MENU, NOT A SUBMENU PER ROW (owner, 2026-12-01: moving
// down the rows "the nested dropdowns close and open, which is jumpy and
// flickery — like the rail popover: when we hover it shifts and changes
// content, that's it"). Each kind still owns its submenu (the menu keys, the
// hover timing and the pointer's safe path into a list are the menu's), but
// to the eye it is one list: none fades or zooms, and the one being left
// STAYS until the next stands (workspace.css `.ws-newmenu-sub[data-closed]`)
// — it used to go the moment the pointer left its row, up to 160 ms before
// the next came, which is the blink. `subClass` says which one that is.
const ITEM = "ws-newmenu-item";

export default function NewTabMenu({
  home,
  browser = false,
  open,
  onOpenChange,
  onOpenPage,
  onNewApp,
  onSearch,
  returnFocus,
}: {
  home: string;
  /** Browser tabs are on (SPEC §58): a "Browser" row under Search. */
  browser?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open `href` in a new tab (the host's open rules). */
  onOpenPage: (href: string) => void;
  /** The sidebar's New app composer, in the window's modal. */
  onNewApp: () => void;
  /** The window's in-app search (SPEC §57). */
  onSearch: () => void;
  /** Where the keyboard goes when the menu closes (header): the shown tab's
   *  frame (`toShownTab`: a page was picked, or the page was pressed); else
   *  the frame ⌘T was pressed in. Null: the menu's own default (the +).
   *  False: nowhere — something else took it (the search's key). */
  returnFocus?: (toShownTab: boolean) => HTMLElement | null | false;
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
  const closeTarget = useRef<HTMLElement | null | false | undefined>(undefined);
  const openNow = useRef(open);
  openNow.current = open;
  useEffect(() => {
    if (!open) return;
    picked.current = null;
    closeTarget.current = undefined;
    setOpens((n) => n + 1);
    void hydrateRecents().then(() => setRecentsRead((n) => n + 1));
  }, [open]);
  // BOTS (WS-50) where the app offers them: the server's bots, or the experts
  // without them (Windows) — the gate the rail's Bots door had (ClaudeRail
  // `botsDoor`).
  const botsOn = useBotsAvailable(true);
  const expertsOn = useExpertsEnabled();
  const pages = newTabMenuPages(AI_MODELS, { bots: botsOn || expertsOn });
  // SEARCH (header): its shortcut as Settings › Keyboard has it — it can be
  // rebound there. The search takes the keyboard itself.
  const searchKeys = useSearchKeyLabel();
  const search = () => {
    picked.current = "own";
    onSearch();
  };

  const input = useNewTabInput(home, opens);
  const kinds = newTabMenu(input);
  const settings = settingsMenuEntries(input.canvasesOn);

  // The window lost focus: the menu closes — and hands the keyboard to
  // nobody (`finalFocus`). The focus has gone where the reader put it, a
  // tab's frame they pressed or another app; sending it back to the frame ⌘T
  // came from, or to the +, would type into the wrong place.
  const blurred = useRef(false);
  // …or by a press outside it (header).
  const pressedOut = useRef(false);
  useEffect(() => {
    if (!open) return;
    blurred.current = false;
    pressedOut.current = false;
    const close = () => {
      blurred.current = true;
      onOpenChange(false);
    };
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
  // Which kind's list is up (the Settings list is one of them). A list that
  // is closing while ANOTHER is up has been replaced and goes at once; one
  // closing with the whole menu does not linger either.
  const [liveSub, setLiveSub] = useState<string | null>(null);
  const subProps = (id: string) => ({
    onOpenChange: (next: boolean) => setLiveSub((cur) => (next ? id : cur === id ? null : cur)),
  });
  const subClass = (id: string) =>
    POPUP + " ws-newmenu-sub" + (!open || (liveSub !== null && liveSub !== id) ? " is-replaced" : "");

  const finalFocus = () => {
    if (picked.current === "own" || blurred.current) return false;
    if (closeTarget.current === undefined) {
      closeTarget.current = returnFocus?.(picked.current === "page" || pressedOut.current) ?? null;
    }
    if (closeTarget.current === false) return false;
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
            <DropdownMenuSubContent
              finalFocus={subFinalFocus}
              sideOffset={6}
              aria-label={e.label}
              // A flyout of the Settings list (Help): it has no neighbour to
              // hand over to, so it never lingers — and it goes with its
              // parent, which a portal would otherwise outlive on screen.
              className={subClass("settings") + " no-linger"}
            >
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
    <DropdownMenu
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details?.reason === "outside-press") pressedOut.current = true;
        onOpenChange(next);
      }}
    >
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
        <DropdownMenuItem className={ITEM} onClick={search}>
          <span className="ws-newtab-ico" aria-hidden="true">
            <Search {...LUCIDE} />
          </span>
          <span className="ws-newmenu-name">Search</span>
          {searchKeys && <kbd className="ws-newmenu-kbd">{searchKeys}</kbd>}
        </DropdownMenuItem>
        {browser && (
          <DropdownMenuItem
            className={ITEM}
            onClick={() => {
              picked.current = "page";
              onOpenPage(BROWSER_URL);
            }}
          >
            <span className="ws-newtab-ico" aria-hidden="true">
              <TabIcon tab={{ kind: "web", icon: null, home: false }} />
            </span>
            <span className="ws-newmenu-name">Browser</span>
          </DropdownMenuItem>
        )}
        {pages.map(pageRow)}
        <DropdownMenuSeparator className="ws-newmenu-sep" />
        {kinds.map((k) =>
          // Nothing behind it: the row keeps its place, dimmed.
          !k.add && k.rows.length === 0 ? (
            <DropdownMenuItem key={k.id} disabled className={ITEM}>
              {kindLabel(k)}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuSub key={k.id} {...subProps(k.id)}>
              <DropdownMenuSubTrigger className={ITEM}>{kindLabel(k)}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent finalFocus={subFinalFocus} sideOffset={6} aria-label={k.title} className={subClass(k.id)}>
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
        <DropdownMenuSub {...subProps("settings")}>
          <DropdownMenuSubTrigger className={ITEM}>
            <span className="ws-newtab-ico" aria-hidden="true">
              <Settings {...LUCIDE} />
            </span>
            <span className="ws-newmenu-name">Settings</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent finalFocus={subFinalFocus} sideOffset={6} aria-label="Settings" className={subClass("settings") + " ws-newmenu-settings"}>
            {settingsRows(settings, "settings")}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
