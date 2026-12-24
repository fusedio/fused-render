// THE STRIP'S + (SPEC §56 WS-44; owner, 2026-12-01: "in new tab we open a
// page — instead of that, on click have a dropdown menu open"): a menu under
// the +, not a page in a tab. WHAT IT HOLDS (owner, 2026-12-03: "we keep
// search, projects nested menu, canvas nested menu and recent files nested
// menu and favourites nested menu, remove all other options"), in order:
//   - Search, heading it (below);
//   - the "+" rows, right under it ("shifted right below search"; they were
//     the first rows of their kinds' submenus): + App (/apps), + Canvas (the catalog; only with the
//     canvases feature);
//   - the kinds, each a row with its list behind it — Apps (the word
//     "Projects" is gone), Canvases, Recent files, Favourites (newtab-lib
//     `newTabMenu`). Each list's FIRST row is a search field over it (below).
// The pages (Home, Tasks, Bots, AI Models, Community) and the Settings menu
// left it: they live on the left rail. A pick opens in a NEW TAB by the
// host's open rules (a page already in a tab is switched to).
//
// SEARCH HEADS IT (owner, 2026-12-01: "add the search icon top of the menu,
// and on the same row, on the right side, the shortcut for it"): the
// sidebar's Search row — the window's in-app search (SPEC §57), its shortcut
// (⌘K, as Settings › Keyboard has it) at the row's right end.
//
// A LIST'S SEARCH FIELD (owner, 2026-12-03: "in nested menus the first item
// will be search … which will search inside the dropdown"): typing narrows
// that list (newtab-lib `filterNewTabRows`); it stays at the top while the
// list scrolls; "No matches" when nothing is left. It lives inside a Base UI
// menu, whose keys are built for rows, so (`KindMenu`):
//   - the field IS the list's first menu item (an <input> rendered as one),
//     so the menu's own arrows reach it: ↓ from it is the first match, ↑
//     from the first match is the field, and opening the list by keyboard
//     lands on it;
//   - its other keys are its own: they stop at the field (the menu's
//     typeahead and Home/End never see them) and skip the item's own
//     handlers (Enter and Space do not "click" it, Space is typed);
//     Enter opens the first match; Esc clears a query first, then closes as
//     before; ← on an empty field closes the list, as on a row;
//   - a letter typed while a row (or the list itself) has the keys — the
//     pointer moves them there — goes to the field, not to the typeahead;
//   - opened by a click on its row (or by keyboard) the field takes the
//     keys; opened by hover it does not, so the pointer's path out of it and
//     the parent's keys are as before.
// Each opening of a list starts it unfiltered.
//
// "BROWSER" closes the strip's menu where web pages open as tabs (SPEC §58;
// the feature on, the desktop app's Chromium window): a row under Files, no
// list behind it — a blank browser tab, its address field taking the
// keyboard. Nowhere else, and never in the left bar's copy.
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
// search), nowhere; closed by the window losing
// focus, nowhere — the reader put the keys where they are; by a press
// outside it (the menu's own backdrop takes a press on the page, so the
// page never hears it), to the tab on screen, which is what was pressed;
// with nothing picked otherwise (Esc, the +'s second click), back to the
// frame ⌘T was pressed in, else the +.
//
// ITS COPY ON THE LEFT BAR (`rail`; D1616; Akshil, 2026-12-11: "the + we
// have, bring it as is above the new chat icon … copy that plus here"): with
// the task rail on the left bar (WS-62) a second + stands over the New task
// door, the same menu behind it. It is a door of that bar — the bar's button,
// the rail's caption, the keyboard's Tab — and its menu opens beside the bar,
// where the rail's cards do. ⌘T stays the strip's.
//
// COMMUNITY, UNDER THE "+" ROWS (D1619; Akshil, 2026-12-11: "move community
// button from left sidebar rail to inside the + dropdown right below +
// canvas"): with the task rail on the left bar the bar's Community icon is
// this row, in both copies of the menu — the same page in a tab of its own,
// the Installed page while an update waits, the icon's dot at the row's end
// and, closed, on the bar's + itself.
//
// WITH THE TASK RAIL ON THE LEFT BAR (D1621; Akshil, 2026-12-11: "first item
// is search untouched; second item tasks, nested dropdown, first item + new
// task, then a separator and after that the list of tasks, reuse the +9
// dropdown menu here; third item if canvas … + canvas then a separator and
// recent canvases; fourth item local apps … + new app … recent apps; fifth
// item file, first item Home, and below favourites list; above the separator
// in a nested dropdown is not scrollable, visible every time, the rest is")
// both copies of the menu read Search, Tasks, Canvases (with the feature),
// Local apps, Files — each of the four a row with a list behind it
// (`NestMenu`): its head row ("+ New task", "+ Canvas", "+ App", "Home")
// stays in view, and under a hairline the list scrolls — the rail's own
// tasks, rowed as its count item's list rows them (rail-menu-tasks,
// RailMoreList `MoreRowCells`; a pick opens the chat as a pick there does),
// the recent canvases, the recent apps, the favourites (one saved on an
// app's page wears the app's name and glyph). A list with nothing in it
// says so under the hairline ("No apps yet"), and Files' head has a second
// row, S3, the S3 home that Home's S3 tile leads to (Akshil, 2026-12-11: "if
// empty show empty state below … and below home have another option s3 that
// opens s3 thing like we have in home page"). Community is the apps' second
// head row, under "+ App" and over the hairline (Akshil, 2026-12-11:
// "community should be inside apps below + new and above separator"). No
// list has a search field: Search is the menu's first row. And the bar's +
// is a door like its neighbours (Bots, Tasks, New task): the pointer resting
// on it PREVIEWS the menu, which goes when the pointer leaves door and menu;
// a click HOLDS it (the door wears the held look) until the door's next
// click, a press outside, Esc or a pick. A preview hands the keyboard back
// to where it was.
//
// D1624 (Akshil, 2026-12-12), over the above: the Tasks list is headed by
// "+ New task in <folder>" — the shown tab's folder, else Fused; the panel's
// new chat on it (`onNewTask`, `newTaskIn`) — and "Open tasks" (D1634; "Open all tasks" before), the Tasks
// page in a tab, now that the bar has no Tasks or New task door. The Files
// list is headed by the user's directory ("~", the account's name, its path)
// and "S3 Buckets" (s3://): an icon, a name and a path, as a favourite's row.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { spaLinkProps } from "@platform/lib/router";
import { REMOTE_HOME } from "@platform/lib/remote";
import { Clock, FolderOpen, Globe, Plus, Search, Settings2, Star, Store } from "lucide-react";
import { LEFT_BAR_GAP, railOnLeft, railOpensTo } from "@platform/lib/rail-side";
import { useTasksLeft } from "@platform/lib/tasks-left-flag";
import { marketplacePulseTitle, useMarketplacePulse } from "@platform/lib/marketplacePulse";
import { armBookmark } from "@platform/lib/bookmarks";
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
import type { MenuRootActions } from "@base-ui/react/menu";
import { hydrateRecents } from "@apps/explorer/lib/recents";
import { TabIcon } from "./TabStrip";
import { startPageUrl } from "./browser/browser-lib";
import { ProfileAvatar } from "./browser/ProfileAvatar";
import { openProfileDialog } from "./browser/ProfileDialogs";
import { preferredProfileId, profileList, profilesOn, useBrowserProfilesWhile } from "@platform/lib/browser-profiles";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import {
  filterNewTabRows,
  NEW_TAB_APPS_PAGE,
  NEW_TAB_CANVASES_PAGE,
  newTabMenu,
  newTabNestMenu,
  type NewTabMenuKind,
  type NewTabRow,
  type NewTabSectionId,
} from "./newtab-lib";
import { BOTS_ICON, TASKS_ICON } from "@shell/nav-icons";
import { useBotsRows, type BotPulseRow } from "@platform/lib/botsPulse";
import { useBotsAvailable, useBotsMissing } from "@platform/lib/bots-available";
import { botHref } from "@shell/claude-rail/BotPeek";
import { botColumn, menuRank, mixMenuRows } from "@shell/claude-rail/rail-menu-rows";
import { BotRowCells, MoreRowCells, botRowTitle, type MoreListItem } from "@shell/claude-rail/RailMoreList";
import { railMenuTasks } from "@shell/claude-rail/rail-menu-tasks";
import { setPlusMenuHeld, useRailWindowOpen } from "@shell/claude-rail/plus-menu-store";
import { RowIcon, useNewTabInput } from "./newtab-rows";

const LUCIDE = { size: 14, strokeWidth: 2, "aria-hidden": true, className: "ws-tab-icon" } as const;

/** A kind's own glyph: the strip's icon for its pages where it has one. */
const KIND_GLYPH: Record<NewTabSectionId, ReactNode> = {
  canvases: <TabIcon tab={{ kind: "canvas", icon: null, home: false }} />,
  projects: <TabIcon tab={{ kind: "app", icon: null, home: false }} />,
  favourites: <Star {...LUCIDE} />,
  recent: <Clock {...LUCIDE} />,
};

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
/** The S3 home (S3Home: every index of the account), the explorer's bare
 *  `s3://` location — where Home's S3 tile's "See all" goes. */
const S3_PAGE = spaLinkProps(REMOTE_HOME, { isDir: true }).href;

/** A bucket, in the menu icons' own stroke: S3's row (lucide's buckets are
 *  paint buckets). */
function BucketIcon() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="ws-tab-icon"
    >
      <ellipse cx="12" cy="6" rx="8" ry="3" />
      <path d="M4 6l2 12.5c.2 1.4 2.8 2.5 6 2.5s5.8-1.1 6-2.5L20 6" />
    </svg>
  );
}

function kindLabel(k: NewTabMenuKind) {
  return (
    <>
      <span className="ws-newtab-ico" aria-hidden="true">
        {KIND_GLYPH[k.id]}
      </span>
      <span className="ws-newmenu-name">{k.title}</span>
    </>
  );
}

/** One kind's row and its list, the search field heading the list (header:
 *  A LIST'S SEARCH FIELD). */
function KindMenu({
  kind,
  menuOpen,
  className,
  onLive,
  finalFocus,
  onPick,
  bound,
}: {
  kind: NewTabMenuKind;
  /** The whole menu is up. */
  menuOpen: boolean;
  className: string;
  /** This list opened (true) or closed (false). */
  onLive: (open: boolean) => void;
  finalFocus: () => boolean | HTMLElement;
  onPick: (r: NewTabRow) => void;
  /** The box the list keeps to (the menu's `bound`, D1681). */
  bound?: Element;
}) {
  const [query, setQuery] = useState("");
  const rows = filterNewTabRows(kind.rows, query);
  // The list's width while it is up: held at what it opened with once a
  // query narrows it, so the list never jumps sideways as rows come and go
  // (at "No matches" it would shrink to its minimum).
  const [heldWidth, setHeldWidth] = useState<number | null>(null);
  const actions = useRef<MenuRootActions | null>(null);
  // On the rendered <input> and a plain <div>: the shadcn item wrapper is
  // not a forwardRef, so a `ref` on it would never attach (React 18).
  const field = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement>(null);
  // Whether this list is up, and whether the field is owed the keys (an
  // opening by click or keyboard, not by hover).
  const subOpen = useRef(false);
  const wantFocus = useRef(false);
  // The whole menu opening or closing closes every list, whether or not the
  // list hears of it.
  useEffect(() => {
    subOpen.current = false;
    wantFocus.current = false;
  }, [menuOpen]);

  // After the frame: the menu's own handlers for the press that asked
  // (its row's focus on click) run first.
  const focusField = () => {
    requestAnimationFrame(() => {
      const f = field.current;
      if (!wantFocus.current || !subOpen.current || !f || !f.isConnected) return;
      wantFocus.current = false;
      f.focus({ preventScroll: true });
    });
  };

  // The field mounting (its list opened by click, before it stood) takes
  // the keys it is owed. Stable, so it is not re-run on every draw.
  const focusFieldRef = useRef(focusField);
  focusFieldRef.current = focusField;
  const attachField = useCallback((el: HTMLInputElement | null) => {
    field.current = el;
    if (el) focusFieldRef.current();
  }, []);

  return (
    <DropdownMenuSub
      actionsRef={actions}
      onOpenChange={(next, details) => {
        subOpen.current = next;
        if (next) {
          // Each opening starts unfiltered, at its own width.
          setQuery("");
          setHeldWidth(null);
          // By keyboard (→, Enter) the menu lands on the field itself, its
          // first item; asking too is harmless. Never on hover.
          if (details.reason === "list-navigation" || details.reason === "trigger-press") {
            wantFocus.current = true;
            focusField();
          }
        } else {
          wantFocus.current = false;
        }
        onLive(next);
      }}
    >
      <DropdownMenuSubTrigger
        className={ITEM}
        // A click on the row: the list (already up by hover, or coming) hands
        // the keys to its field.
        onClick={() => {
          wantFocus.current = true;
          focusField();
        }}
      >
        {kindLabel(kind)}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        finalFocus={finalFocus}
        sideOffset={6}
        collisionBoundary={bound}
        aria-label={kind.title}
        // Over the tabs, a row is not the covered tab's caption (D1688).
        data-hint-stop=""
        className={className + " ws-newmenu-searchable"}
        style={heldWidth === null ? undefined : { width: heldWidth }}
        onKeyDown={(e) => {
          // ESC CLOSES THIS LIST ONLY (owner's tester, 2026-12-03: one Esc
          // took the whole menu): the menu's own Esc is a document listener
          // per menu, and which of the two runs first is not ours to rely
          // on, so neither hears it — this list closes, its row takes the
          // keys (finalFocus), and the next Esc, on that row, is the menu's.
          // (An Esc that clears a query never gets here: the field keeps it.)
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            e.preventBaseUIHandler();
            actions.current?.close();
            return;
          }
          // A letter typed on a row (or on the list, where the pointer
          // leaving a row puts the keys) goes to the field, not to the
          // typeahead: the keys move before the character lands, so it
          // lands in the field.
          const f = field.current;
          if (!f || e.target === f || e.metaKey || e.ctrlKey || e.altKey) return;
          if ((e.key.length === 1 && e.key !== " ") || e.key === "Backspace") {
            e.preventBaseUIHandler();
            e.stopPropagation();
            f.focus({ preventScroll: true });
          }
        }}
      >
        <div className="ws-newmenu-search">
          <span className="ws-newtab-ico" aria-hidden="true">
            <Search {...LUCIDE} />
          </span>
          <DropdownMenuItem
            className="ws-newmenu-field"
            closeOnClick={false}
            // Nothing for the typeahead to match.
            label=""
            role="searchbox"
            aria-label={kind.search}
            onKeyDown={(e) => {
              // A key the MENU handles is passed on untouched. NOT
              // `preventBaseUIHandler` for these: React hands the same event
              // object up to the list, so the flag would also switch off the
              // list's own handler (↓ did nothing).
              const k = e.key;
              const composing = e.nativeEvent.isComposing;
              if (!composing) {
                // The menu walks on: ↓ the first match, ↑ the last row, Tab out.
                if (k === "ArrowDown" || k === "ArrowUp" || k === "Tab") return;
                // An empty field's Esc closes the list only, as on a row (below).
                if (k === "Escape" && !query) return;
                // ← on an empty field closes the list, as on a row; else the caret.
                if (k === "ArrowLeft" && !query) return;
                // The app's shortcuts (⌘W, ⌘K…) are still heard.
                if ((e.metaKey || e.ctrlKey) && k.length === 1) return;
              }
              // Everything else is the field's, and goes no further: no
              // typeahead, no Home/End jump, and the item's own keys never
              // run (Enter and Space do not press the field; Space is typed).
              e.preventBaseUIHandler();
              e.stopPropagation();
              // A key mid-composition (an IME) is the composer's, Enter too.
              if (composing) return;
              if (k === "Escape") {
                // A query is cleared first; the list stays.
                e.preventDefault();
                setQuery("");
                return;
              }
              if (k === "Enter") {
                e.preventDefault();
                // The first match, opened as its own click opens it.
                list.current?.querySelector<HTMLElement>('[role="menuitem"]')?.click();
              }
            }}
            render={
              <input
                // Base UI merges the rendered element's ref with its own.
                ref={attachField}
                type="text"
                value={query}
                onChange={(e) => {
                  // The first narrowing holds the width the list opened with.
                  if (heldWidth === null) {
                    const popup = e.currentTarget.closest<HTMLElement>('[role="menu"]');
                    const w = popup?.getBoundingClientRect().width ?? 0;
                    if (w > 0) setHeldWidth(w);
                  }
                  setQuery(e.target.value);
                }}
                placeholder={kind.search}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
              />
            }
          />
        </div>
        <DropdownMenuSeparator className="ws-newmenu-sep" />
        <div className="ws-newmenu-list" ref={list}>
          {rows.length === 0 ? (
            <div className="ws-newmenu-empty">No matches</div>
          ) : (
            rows.map((r) => (
              <DropdownMenuItem
                key={r.key}
                className={ITEM}
                title={r.location ? `${r.name} — ${r.location}` : r.name}
                onClick={() => onPick(r)}
              >
                <RowIcon icon={r.icon} />
                <span className="ws-newmenu-name">{r.name}</span>
                {r.location && <span className="ws-newtab-place">{r.location}</span>}
              </DropdownMenuItem>
            ))
          )}
        </div>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** ONE ROW WITH A LIST BEHIND IT, the nested menu's (header; D1621): `head`
 *  — the list's first row — stays in view; under a hairline `children`, the
 *  list's rows, scroll. No rows: `empty`, a line saying so, in their place. */
function NestMenu({
  label,
  glyph,
  head,
  children,
  rows,
  empty,
  dot = false,
  listClass = "",
  className,
  onLive,
  finalFocus,
  bound,
}: {
  label: string;
  glyph: ReactNode;
  /** None (Browser): the rows alone, no hairline. */
  head?: ReactNode;
  children: ReactNode;
  /** How many rows `children` holds. */
  rows: number;
  /** What the list reads with no rows ("No apps yet"). */
  empty: string;
  /** A mark at the row's end: something in the list waits (Community's
   *  updates, under Local apps) — where the bar's + showed its own dot. */
  dot?: boolean;
  listClass?: string;
  className: string;
  onLive: (open: boolean) => void;
  finalFocus: () => boolean | HTMLElement;
  /** The box the list keeps to (the menu's `bound`, D1681). */
  bound?: Element;
}) {
  const actions = useRef<MenuRootActions | null>(null);
  return (
    <DropdownMenuSub actionsRef={actions} onOpenChange={(next) => onLive(next)}>
      <DropdownMenuSubTrigger className={ITEM}>
        <span className="ws-newtab-ico" aria-hidden="true">
          {glyph}
        </span>
        <span className="ws-newmenu-name">{label}</span>
        {dot && <span className="ws-newmenu-dot" aria-hidden="true" />}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        finalFocus={finalFocus}
        sideOffset={6}
        collisionBoundary={bound}
        aria-label={label}
        data-hint-stop=""
        className={className + " ws-newmenu-nest"}
        onKeyDown={(e) => {
          // Esc closes this list only (`KindMenu`'s rule, above).
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            e.preventBaseUIHandler();
            actions.current?.close();
          }
        }}
      >
        {head && (
          <>
            {head}
            <DropdownMenuSeparator className="ws-newmenu-sep" />
          </>
        )}
        {rows > 0 ? (
          <div className={"ws-newmenu-list" + (listClass ? " " + listClass : "")}>{children}</div>
        ) : (
          <div className="ws-newmenu-empty">{empty}</div>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** What has the keyboard, through the tabs' frames: a tab's frame that holds
 *  it answers with the element inside (a composer's field), frame within
 *  frame while they can be read. Focusing a FRAME hands the keys to its
 *  document, not back to the field that had them, so the field itself is
 *  what a preview must give them back to. Null: nothing (the body). */
// A right-click's point as the menu's anchor (Base UI's virtual element).
function pointAnchor(at: { x: number; y: number }) {
  return { getBoundingClientRect: () => DOMRect.fromRect({ x: at.x, y: at.y, width: 0, height: 0 }) };
}

function keyboardHolder(): HTMLElement | null {
  let el: Element | null = document.activeElement;
  while (el && el.tagName === "IFRAME") {
    let inner: Element | null = null;
    try {
      const doc = (el as HTMLIFrameElement).contentDocument;
      inner = doc && doc.activeElement !== doc.body ? doc.activeElement : null;
    } catch {
      inner = null;
    }
    if (!inner) break;
    el = inner;
  }
  if (!el || el === document.body || typeof (el as HTMLElement).focus !== "function") return null;
  return el as HTMLElement;
}

export default function NewTabMenu({
  home,
  browser = false,
  open,
  onOpenChange,
  onOpenPage,
  onNewTask,
  newTaskIn = "Fused",
  onSearch,
  returnFocus,
  rail = false,
  holdSeq = 0,
  at = null,
}: {
  home: string;
  /** Browser tabs are on (SPEC §58): a "Browser" row closes the strip's menu. */
  browser?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open `href` in a new tab (the host's open rules). */
  onOpenPage: (href: string) => void;
  /** "New task in …" of the Tasks list: the host opens the panel on that
   *  folder's new chat (D1624). */
  onNewTask: () => void;
  /** The folder that row names: the shown tab's, else "Fused" (D1624). */
  newTaskIn?: string;
  /** The window's in-app search (SPEC §57), opened on `seed` when the
   *  menu's Search field was typed or pasted into (D1636). */
  onSearch: (seed?: string) => void;
  /** Where the keyboard goes when the menu closes (header): the shown tab's
   *  frame (`toShownTab`: a page was picked, or the page was pressed); else
   *  the frame ⌘T was pressed in. Null: the menu's own default (the +).
   *  False: nowhere — something else took it (the search's key). */
  returnFocus?: (toShownTab: boolean) => HTMLElement | null | false;
  /** The left bar's copy (header): the bar's door, its menu beside it. */
  rail?: boolean;
  /** Counts up when the host wants the standing menu HELD (⌘T pressed while
   *  the bar's copy only previews): a preview becomes a held menu. */
  holdSeq?: number;
  /** Opened by a right-click on its bar's empty space (WorkspaceHost): the
   *  menu stands at that point, as a context menu does, not at the +. */
  at?: { x: number; y: number } | null;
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
  // SEARCH (header): its shortcut as Settings › Keyboard has it — it can be
  // rebound there. The search takes the keyboard itself.
  const searchKeys = useSearchKeyLabel();
  const search = (seed?: string) => {
    picked.current = "own";
    onSearch(seed);
    onOpenChange(false);
  };
  // SEARCH IS THE MENU'S FIRST, ACTIVE FIELD (D1636; Akshil, 2026-12-13:
  // "when we click on + the first thing active will be search so search will
  // be active input and will have cursor blinking … when you type or paste
  // the cmd k prompt will show up"): the row is a field that takes the keys
  // as the menu opens; the first character typed or pasted hands over to the
  // window's search, opened on that text. An IME's composition is handed
  // over whole, at its end.
  const rootField = useRef<HTMLInputElement | null>(null);
  const composing = useRef(false);
  // (The left bar's copy has no Search: D1631.)
  const leftBar = useTasksLeft();
  const hasRootField = !(leftBar && rail);
  // THE BOX THE TAB BAR'S MENU STAYS IN (D1681; Akshil, 2026-12-14: "the
  // dropdown … shouldn't overlap with right panel … it opens only in left
  // tab … unless there is width issue"): the tabs' column (`.ws-left`), so
  // the menu slides left and its lists open to the left rather than over the
  // right panel; only a column too narrow for them lets one spill over. The
  // left bar's copy (`rail`) keeps to the window, as every menu.
  const [plusEl, setPlusEl] = useState<HTMLButtonElement | null>(null);
  const bound = (!rail && plusEl?.closest(".ws-left")) || undefined;
  useEffect(() => {
    if (!open || !hasRootField) return;
    let raf = 0;
    let tries = 0;
    const take = () => {
      const f = rootField.current;
      if (f && f.isConnected) {
        f.focus({ preventScroll: true });
        if (document.activeElement === f) return;
      }
      if (tries++ < 20) raf = requestAnimationFrame(take);
    };
    raf = requestAnimationFrame(take);
    return () => cancelAnimationFrame(raf);
  }, [open, hasRootField]);

  const input = useNewTabInput(home, opens);
  // THE USER'S DIRECTORY (D1624): the Files list's first row — its name the
  // account's, its path the folder's, its page the explorer's on it.
  const userDir = home.replace(/\/+$/, "") || "/";
  const userName = userDir.slice(userDir.lastIndexOf("/") + 1) || userDir;
  const userDirPage = spaLinkProps(userDir, { isDir: true }).href;
  // COMMUNITY (header; D1619): the bar's icon, as a row.
  const community = useTasksLeft();
  // NESTED with the task rail on the left bar (header; D1621).
  const nest = community ? newTabNestMenu(input) : null;
  const { adds, kinds } = newTabMenu(input);
  // The rail's tasks, read as the menu opens (rail-menu-tasks).
  const rail_ = nest && rail && open ? railMenuTasks() : null;
  // WHAT THE + MAKES, IN ITS NAME (D1688): the left bar's + is the tasks list
  // with "New task in …" at its head, so it says "New task"; the tab bar's +
  // (and the left one without the nested menu) opens a tab.
  const plusWord = nest && rail ? "New task" : "New tab";
  const taskRows = rail_ ? rail_.items() : [];
  // THE BOTS, AMONG THE TASKS (D1630): the left +'s list is one list — every
  // bot the Bots page lists, EXPERTS TOO (D1638; Akshil, 2026-12-13: "it
  // should show expert bots" — the server lists an expert's session as no
  // task, so without its row here it was nowhere in the menu). Hidden ones
  // are off every list. Seated by status and then by its last message
  // (rail-menu-rows), as the tasks are.
  // A server that runs no bots (Windows) still has experts: the rows are
  // read there too, and are the experts alone.
  const botsOffered = useBotsAvailable(!!nest && rail);
  const botsMissing = useBotsMissing(!!nest && rail);
  const botRows = useBotsRows(!!nest && rail && (botsOffered || botsMissing));
  type MenuRow = { rank: number; line?: number; at: number } & ({ task: MoreListItem } | { bot: BotPulseRow });
  const listRows: MenuRow[] = rail_
    ? mixMenuRows<MenuRow>([
        ...taskRows.map((it) => ({ task: it, rank: it.rank ?? menuRank("done"), line: it.line, at: it.at ?? 0 })),
        ...botRows
          .filter((b) => !b.hidden && (botsOffered || b.expert === true))
          .map((b) => ({ bot: b, rank: menuRank(botColumn(b.status)), at: b.last_ts || b.last_user_ts || b.created || 0 })),
      ])
    : [];
  // THE BAR'S + IS A DOOR (header; D1621): `held` — a click opened it, or
  // took its preview; false while the pointer's rest alone shows it.
  const [held, setHeld] = useState(true);
  const heldNow = useRef(held);
  heldNow.current = held;
  // Did the door's press in hand begin on a preview? (See `onOpenChange`.)
  const pressOnPreview = useRef(false);
  const pressTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(pressTimer.current), []);
  // The host's ask (⌘T over a preview): hold what stands.
  const holdSeen = useRef(holdSeq);
  useEffect(() => {
    if (holdSeen.current === holdSeq) return;
    holdSeen.current = holdSeq;
    if (open) setHeld(true);
  }, [holdSeq, open]);
  // What had the keyboard when a preview came up: it gets it back.
  const previewFrom = useRef<HTMLElement | null>(null);
  const market = useMarketplacePulse(community);
  const marketTip = marketplacePulseTitle(market);
  const marketWaits = community && market.updates > 0;
  const hovers = rail && community;
  // ONE WINDOW AT A TIME WITH THE RAIL'S (plus-menu-store; D1622): while a
  // window of the rail's is open — pinned or clicked — the door does not
  // preview, as no ring or door of the rail does; and the menu HELD quiets
  // the rail's previews in turn.
  const railOpen = useRailWindowOpen();
  // CLICK ONLY (D1660; owner, 2026-12-14: "in one window this hover '+' and on
  // other window it is click. it should be click always now … on hover we
  // show tooltip instead"): the door never previews — with a rail window open
  // it already did not, which is the two behaviours the owner saw. A click
  // opens the menu held; resting on the door shows its caption.
  useEffect(() => {
    if (!hovers) return;
    setPlusMenuHeld(open && held);
    return () => setPlusMenuHeld(false);
  }, [hovers, open, held]);

  // …and a window of the rail's that opens while the door PREVIEWS (a pin
  // restored late, a key) takes the preview's place: `previews` only stops
  // the next one.
  useEffect(() => {
    if (railOpen && open && hovers && !heldNow.current) onOpenChange(false);
  }, [railOpen, open, hovers, onOpenChange]);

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
      // A PREVIEW never had the keyboard (below): the window's blur is the
      // frame the reader types in taking it back, not a press elsewhere —
      // while this window still has the focus, that is. Another app or
      // window taking it closes a preview as it closes a held menu.
      if (hovers && !heldNow.current && document.hasFocus()) return;
      blurred.current = true;
      onOpenChange(false);
    };
    window.addEventListener("blur", close);
    return () => window.removeEventListener("blur", close);
  }, [open, onOpenChange, hovers]);

  // A PREVIEW DOES NOT TAKE THE KEYBOARD (D1622; the hover cards of the
  // other doors never did): the menu library focuses its popup on every
  // opening, a hover's included, so words typed in a composer went nowhere
  // while the pointer rested on the +, and the caret was lost when it left.
  // While the menu only previews, focus landing in it goes straight back to
  // what had it. Held — a click, the key — the menu takes the keyboard as
  // any menu does.
  useEffect(() => {
    if (!open || !hovers || held) return;
    const giveBack = () => {
      const from = previewFrom.current;
      if (!from || !from.isConnected) return;
      if (!document.activeElement?.closest(".ws-newmenu")) return;
      from.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", giveBack);
    // The popup may already have it (this effect runs after the opening).
    giveBack();
    return () => document.removeEventListener("focusin", giveBack);
  }, [open, hovers, held]);
  // …and a preview HELD (the door's click, the key) takes it then.
  const heldSeen = useRef(held);
  useEffect(() => {
    const was = heldSeen.current;
    heldSeen.current = held;
    if (!open || !hovers || !held || was) return;
    const popup = document.querySelector<HTMLElement>(".ws-newmenu:not(.ws-newmenu-sub)");
    if (popup && !popup.contains(document.activeElement)) popup.focus({ preventScroll: true });
  }, [open, hovers, held]);

  // A PREVIEW GOES WHEN THE POINTER LEAVES A NESTED LIST TOO (D1621): the
  // menu's own hover rule watches the door and the menu's first popup, so a
  // pointer that went into a list and left from THERE kept the preview up.
  // Once it has been in a list, a move onto anything that is not the menu or
  // its door closes the preview after the same 250 ms of grace.
  useEffect(() => {
    if (!open || !hovers || held) return;
    let timer = 0;
    let wasInList = false;
    const over = (e: MouseEvent) => {
      const at = e.target instanceof Element ? e.target : null;
      if (at?.closest('.ws-newmenu, [data-rail-door="new-tab"]')) {
        window.clearTimeout(timer);
        timer = 0;
        wasInList = wasInList || !!at.closest(".ws-newmenu-sub");
        return;
      }
      if (!wasInList || timer) return;
      timer = window.setTimeout(() => onOpenChange(false), 250);
    };
    document.addEventListener("mouseover", over);
    return () => {
      document.removeEventListener("mouseover", over);
      window.clearTimeout(timer);
    };
  }, [open, hovers, held, onOpenChange]);

  const pick = (r: NewTabRow) => {
    picked.current = "page";
    // An app or canvas is stamped on the desk by the host as its tab opens
    // (workspace-lib `deskOpenStamp`), not here.
    // A favourite is armed before it opens, as the sidebar's row arms it:
    // in the host the arm is the open's that follows (WS-38).
    if (r.bookmark) armBookmark(r.bookmark.id, r.bookmark.url);
    onOpenPage(r.href);
  };

  // Which kind's list is up. A list that is closing while ANOTHER is up has
  // been replaced and goes at once; one closing with the whole menu does
  // not linger either.
  const [liveSub, setLiveSub] = useState<string | null>(null);
  const onLive = (id: string) => (next: boolean) => setLiveSub((cur) => (next ? id : cur === id ? null : cur));
  const subClass = (id: string) =>
    POPUP + " ws-newmenu-sub" + (!open || (liveSub !== null && liveSub !== id) ? " is-replaced" : "");

  // Where the keyboard goes on close (header). A function here overrides
  // the menu's own "focus has moved on" check, so after a pick that takes
  // the keyboard itself this must answer false: the default would pull it
  // back to the + over the modal.
  const finalFocus = () => {
    if (picked.current === "own" || blurred.current) return false;
    // A preview that came and went with nothing picked (D1621): the
    // keyboard never left what had it (D1622, below) — nothing to hand over.
    // (Had the menu kept it all the same, it goes back now.)
    const from = previewFrom.current;
    // THE HOST IS ASKED FIRST, on every path that would hand the keyboard
    // back to that field: the search's key closing the menu is the host's
    // to know (`returnFocus` answers false, once, and the search keeps the
    // keyboard). Not asking left its note standing for the next close.
    const hostSays = () => {
      if (closeTarget.current === undefined) {
        closeTarget.current = returnFocus?.(picked.current === "page" || pressedOut.current) ?? null;
      }
      return closeTarget.current;
    };
    if (!heldNow.current && picked.current === null && !pressedOut.current && from) {
      if (hostSays() === false) return false;
      if (from.isConnected && document.activeElement?.closest(".ws-newmenu")) from.focus({ preventScroll: true });
      return false;
    }
    // The bar's copy, closed by a press outside it: it is not modal
    // (below), so the press LANDED — on a door, a ring, a field — and what
    // was pressed has the keyboard. Sending it to the tab's frame instead
    // blurred the window, and the card that press had just opened closed.
    if (hovers && pressedOut.current) return false;
    // A preview HELD (the key, the door's click) and closed with nothing
    // picked: the field that had the keyboard before the preview has it
    // again. The tab's frame alone would leave the caret nowhere, and the
    // next letters would go to the page's own keys.
    if (hovers && picked.current === null && from?.isConnected) {
      if (hostSays() === false) return false;
      from.focus({ preventScroll: true });
      return false;
    }
    const target = hostSays();
    if (target === false) return false;
    return target ?? true;
  };
  // A submenu closing by itself (←, the pointer moving on) hands the keys
  // back to its own row; closing WITH the menu it must give the menu's
  // answer, or its default — its row, gone, then the + — lands last.
  const subFinalFocus = () => (openNow.current ? true : finalFocus());

  const plusIco = (
    <span className="ws-newtab-ico ws-newtab-plus" aria-hidden="true">
      +
    </span>
  );
  // THE TASKS LIST'S ROWS (D1624), in the bar's + itself (D1629): the two
  // head rows, then the rail's tasks.
  const taskHead = (
    <>
      <DropdownMenuItem
        className={ITEM + " ws-newmenu-add"}
        title={`New task in ${newTaskIn}`}
        onClick={() => {
          // The panel's new chat on the folder the row names —
          // the shown tab's, else Fused — opened if it is closed
          // (D1624; the bar has no New task door any more).
          picked.current = "own";
          onNewTask();
        }}
      >
        {plusIco}
        {/* The folder is its tag, the pill the task rows under
            it wear (`.place-tag`; Akshil, 2026-12-12: "the tag
            fused same css in New task in fused"). */}
        <span className="ws-newmenu-name ws-newmenu-tagged">
          New task in <span className="place-tag">{newTaskIn}</span>
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem
        className={ITEM}
        onClick={() => {
          // The Tasks page in its tab: what the bar's Tasks door
          // opened (D1624).
          picked.current = "page";
          onOpenPage("/tasks");
        }}
      >
        <span className="ws-newtab-ico" aria-hidden="true">
          {TASKS_ICON}
        </span>
        <span className="ws-newmenu-name">Open tasks</span>
      </DropdownMenuItem>
      {botsOffered && (
        <DropdownMenuItem
          className={ITEM}
          onClick={() => {
            // The Bots page in its tab: what the bar's Bots door opened
            // (D1630: the door left the bar's foot for this row).
            picked.current = "page";
            onOpenPage("/bots");
          }}
        >
          <span className="ws-newtab-ico" aria-hidden="true">
            {BOTS_ICON}
          </span>
          <span className="ws-newmenu-name">Open bots</span>
        </DropdownMenuItem>
      )}
    </>
  );
  const taskList = (
    <>
      {listRows.map((row) => {
        if ("bot" in row) {
          // A BOT'S ROW (D1630): its face where a task wears its ring, then
          // a task row's cells (D1643) — its name in the folder's pill, the
          // last thing said where the title is — how many messages, how
          // long ago.
          const b = row.bot;
          const name = b.name || b.id;
          return (
            <DropdownMenuItem
              key={"bot:" + b.id}
              className="claude-rail-more-row ws-newmenu-botrow"
              title={botRowTitle(b)}
              label={name}
              onClick={() => {
                picked.current = "page";
                onOpenPage(botHref(b.id));
              }}
            >
              {/* The row's cells, the count item's list's too (RailMoreList). */}
              <BotRowCells b={b} />
            </DropdownMenuItem>
          );
        }
        const it = row.task;
        return (
          <DropdownMenuItem
            key={it.key}
            className={"claude-rail-more-row" + (it.current ? " is-current" : "") + (it.off ? " is-off" : "")}
            {...(it.current ? { "aria-current": "true" as const } : {})}
            // A cut title's whole words, as the menu's other rows say theirs.
            title={it.place ? `${it.title} — ${it.place}` : it.title}
            label={it.title}
            onClick={() => {
              picked.current = "own";
              rail_?.pick(it.key);
            }}
          >
            <MoreRowCells it={it} />
          </DropdownMenuItem>
        );
      })}
    </>
  );
  // BROWSER PROFILES (D1741): the + menu's Browser opens the default one;
  // off (no route, an engine without them), the default store as before.
  // Either way on the start page (D1740).
  // Read only with the tabs on (`browser`): off, the menu never asks.
  const webStore = useBrowserProfilesWhile(browser);
  const webOn = !!webStore && profilesOn(webStore) && workspaceHost()?.browser?.profilesNative?.() !== false;
  const webProfiles = webStore && webOn ? profileList(webStore) : [];
  const webDefault = webStore && webOn ? preferredProfileId(webStore) : null;
  const openBrowserIn = (profile: string | null) => {
    picked.current = "page";
    onOpenPage(startPageUrl(profile));
  };

  /** One page row of a nested list: its glyph, its name, its place. */
  const rowOf = (r: NewTabRow) => (
    <DropdownMenuItem key={r.key} className={ITEM} title={r.location ? `${r.name} — ${r.location}` : r.name} onClick={() => pick(r)}>
      <RowIcon icon={r.icon} />
      <span className="ws-newmenu-name">{r.name}</span>
      {r.location && <span className="ws-newtab-place">{r.location}</span>}
    </DropdownMenuItem>
  );

  return (
    <DropdownMenu
      open={open}
      // The bar's copy is a window among the rail's, not a modal: a press on
      // another door closes it AND reaches that door (a modal menu's backdrop
      // took the press, and a preview held by a click had none — two
      // behaviours for one menu).
      modal={!hovers}
      onOpenChange={(next, details) => {
        const reason = details?.reason;
        if (hovers) {
          if (next) {
            const byHover = reason === "trigger-hover";
            previewFrom.current = byHover ? keyboardHolder() : null;
            setHeld(!byHover);
          } else if (reason === "trigger-hover" && heldNow.current) {
            // Held: the pointer leaving does not take it.
            details?.cancel();
            return;
          } else if (reason === "trigger-press" && (!heldNow.current || pressOnPreview.current)) {
            // The door's click on its preview holds it. `pressOnPreview`:
            // the press BEGAN on a preview — the menu's own answer to it
            // can come after the click below has already held the menu
            // (WebKit), and read as a second press that closes it.
            details?.cancel();
            setHeld(true);
            return;
          } else if (reason === "focus-out") {
            // Focus leaving the menu never closes the bar's copy: a preview
            // gives the keyboard back on purpose (above), and a held menu
            // is a window — a press outside, Esc, a pick or its door close
            // it. (WebKit does not focus a pressed button: the door's own
            // click on a preview read as focus leaving, and closed what it
            // had just held.)
            details?.cancel();
            return;
          }
        }
        if (!next && reason === "outside-press") pressedOut.current = true;
        onOpenChange(next);
      }}
    >
      <DropdownMenuTrigger
        render={
          rail ? (
            // The bar's door (header): its caption is the rail's own row
            // hint, gone while the menu stands; no window of the rail's.
            <button
              type="button"
              data-rail-door="new-tab"
              className={"sidebar-rail-btn claude-rail-item" + (open ? " is-open" + (hovers && held ? " is-pinned" : "") : "")}
              aria-label={plusWord}
              onPointerDown={() => {
                pressOnPreview.current = hovers && openNow.current && !heldNow.current;
                window.clearTimeout(pressTimer.current);
                pressTimer.current = window.setTimeout(() => {
                  pressOnPreview.current = false;
                }, 600);
              }}
              // A click the menu lets pass (just after its preview came up)
              // still holds it.
              onClick={() => {
                if (hovers && openNow.current && !heldNow.current) setHeld(true);
              }}
              // Its caption on a hover (D1660), gone while the menu stands.
              data-hint={open ? "" : plusWord}
              data-hint-side={railOpensTo()}
              {...(open ? {} : { "data-hint-row": "", "data-hint-title": plusWord, "data-hint-window": "none" })}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
          ) : (
            // A pointer target like the arrows; the keyboard has ⌘T.
            <button
              ref={setPlusEl}
              type="button"
              className={"ws-strip-new" + (open ? " is-open" : "")}
              tabIndex={-1}
              aria-label="New tab"
              // The app's instant caption (platform/lib/hints), not the
              // browser's slow `title` (D1688); gone while the menu stands.
              data-hint={open ? "" : "New tab"}
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          )
        }
      />
      <DropdownMenuContent
        side={at ? "bottom" : rail ? railOpensTo() : "bottom"}
        align="start"
        collisionBoundary={bound}
        // The bar's copy: clear of the bar (its edge is 10px past the door)
        // by the 8px the rail's cards keep from it. On the left bar, the
        // 4px its windows keep (9px, its 1px line, `LEFT_BAR_GAP`; D1645).
        // At a right-click's point: right at it (`at`).
        sideOffset={at ? 0 : rail ? (railOnLeft() ? 10 + LEFT_BAR_GAP : 18) : 4}
        {...(at ? { anchor: pointAnchor(at) } : {})}
        aria-label={plusWord}
        // A right-click on the strip opens it over the tabs: its rows (and its
        // lists', above) are not the covered tab's caption (platform/lib/hints
        // `data-hint-stop`; D1688).
        data-hint-stop=""
        className={POPUP + (nest && rail ? " ws-newmenu-nest ws-newmenu-roottasks" : "")}
        finalFocus={finalFocus}
      >
        {/* SEARCH HEADS THE TAB BAR'S MENU, NOT THE LEFT BAR'S (D1631; Akshil,
            2026-12-13: "remove search from the left rail +"): the left + is
            the tasks and bots list, and Search has its own row in the bar. */}
        {!(nest && rail) && (
          <div className="ws-newmenu-search ws-newmenu-rootsearch">
            <span className="ws-newtab-ico" aria-hidden="true">
              <Search {...LUCIDE} />
            </span>
            <DropdownMenuItem
              className="ws-newmenu-field"
              closeOnClick={false}
              // Nothing for the typeahead to match.
              label=""
              role="searchbox"
              aria-label="Search"
              onKeyDown={(e) => {
                const k = e.key;
                if (!e.nativeEvent.isComposing) {
                  // The menu's own keys pass on: the rows, Tab, Esc.
                  if (k === "ArrowDown" || k === "ArrowUp" || k === "Tab" || k === "Escape") return;
                  // The app's shortcuts (⌘W, ⌘K…) are still heard.
                  if ((e.metaKey || e.ctrlKey) && k.length === 1 && k.toLowerCase() !== "v") return;
                }
                // Everything else is the field's: no typeahead, and Enter or
                // Space never "press" it.
                e.preventBaseUIHandler();
                e.stopPropagation();
                if (e.nativeEvent.isComposing) return;
                if (k === "Enter") {
                  e.preventDefault();
                  search();
                }
              }}
              render={
                <input
                  ref={rootField}
                  type="text"
                  value=""
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    composing.current = false;
                    const text = e.currentTarget.value || e.data;
                    if (text) search(text);
                  }}
                  onChange={(e) => {
                    if (composing.current) return;
                    if (e.target.value) search(e.target.value);
                  }}
                  placeholder="Search"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
              }
            />
            {searchKeys && <kbd className="ws-newmenu-kbd">{searchKeys}</kbd>}
          </div>
        )}
        {nest && rail ? (
          // THE BAR'S + IS THE TASKS LIST (header; D1629): its two head rows
          // and, under a hairline, the rail's tasks — in the menu itself.
          <>
            {taskHead}
            <DropdownMenuSeparator className="ws-newmenu-sep" />
            {listRows.length > 0 ? (
              <div className="ws-newmenu-list ws-newmenu-tasks">{taskList}</div>
            ) : (
              <div className="ws-newmenu-empty">No tasks yet</div>
            )}
          </>
        ) : nest ? (
          <>
            {nest.canvases && (
              <NestMenu
                bound={bound}
                label="Canvases"
                glyph={KIND_GLYPH.canvases}
                className={subClass("canvases")}
                onLive={onLive("canvases")}
                finalFocus={subFinalFocus}
                rows={nest.canvases.length}
                empty="No canvases yet"
                head={
                  <DropdownMenuItem
                    className={ITEM + " ws-newmenu-add"}
                    onClick={() => {
                      picked.current = "page";
                      onOpenPage(NEW_TAB_CANVASES_PAGE);
                    }}
                  >
                    {plusIco}
                    <span className="ws-newmenu-name">Canvas</span>
                  </DropdownMenuItem>
                }
              >
                {nest.canvases.map(rowOf)}
              </NestMenu>
            )}
            <NestMenu
              bound={bound}
              label="Local apps"
              glyph={KIND_GLYPH.projects}
              className={subClass("projects")}
              onLive={onLive("projects")}
              finalFocus={subFinalFocus}
              rows={nest.apps.length}
              empty="No apps yet"
              dot={marketWaits}
              head={
                <>
                  <DropdownMenuItem
                    className={ITEM + " ws-newmenu-add"}
                    onClick={() => {
                      picked.current = "page";
                      onOpenPage(NEW_TAB_APPS_PAGE);
                    }}
                  >
                    {plusIco}
                    <span className="ws-newmenu-name">App</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={ITEM}
                    title={marketTip || undefined}
                    onClick={() => {
                      picked.current = "page";
                      onOpenPage(marketWaits ? "/marketplace/installed" : "/marketplace");
                    }}
                  >
                    <span className="ws-newtab-ico" aria-hidden="true">
                      <Store {...LUCIDE} />
                    </span>
                    <span className="ws-newmenu-name">Community</span>
                    {marketWaits && <span className="ws-newmenu-dot" aria-hidden="true" />}
                  </DropdownMenuItem>
                </>
              }
            >
              {nest.apps.map(rowOf)}
            </NestMenu>
            <NestMenu
              bound={bound}
              label="Files"
              glyph={<FolderOpen {...LUCIDE} />}
              className={subClass("files")}
              onLive={onLive("files")}
              finalFocus={subFinalFocus}
              rows={nest.favourites.length}
              empty="No favourites yet"
              head={
                <>
                  {/* THE USER'S DIRECTORY AND S3 (D1624), each a favourite's
                      row: icon, name, path. */}
                  <DropdownMenuItem
                    className={ITEM}
                    title={`${userName} — ${userDir}`}
                    onClick={() => {
                      picked.current = "page";
                      onOpenPage(userDirPage);
                    }}
                  >
                    <span className="ws-newtab-ico ws-newtab-tilde" aria-hidden="true">
                      ~
                    </span>
                    <span className="ws-newmenu-name">{userName}</span>
                    <span className="ws-newtab-place">{userDir}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={ITEM}
                    title="S3 Buckets — s3://"
                    onClick={() => {
                      picked.current = "page";
                      onOpenPage(S3_PAGE);
                    }}
                  >
                    <span className="ws-newtab-ico" aria-hidden="true">
                      <BucketIcon />
                    </span>
                    <span className="ws-newmenu-name">S3 Buckets</span>
                    <span className="ws-newtab-place">s3://</span>
                  </DropdownMenuItem>
                </>
              }
            >
              {nest.favourites.map(rowOf)}
            </NestMenu>
            {browser &&
              (webProfiles.length >= 2 ? (
                // BROWSER PROFILES (D1741, BT-15): with two or more, Browser is a
                // list, in the profile circle's order (ProfileButton, D1830):
                // each profile, Add profile, Manage profiles.
                <NestMenu
                  bound={bound}
                  label="Browser"
                  glyph={<Globe {...LUCIDE} />}
                  className={subClass("browser")}
                  onLive={onLive("browser")}
                  finalFocus={subFinalFocus}
                  rows={webProfiles.length + 2}
                  empty=""
                >
                  {webProfiles.map((p) => (
                    <DropdownMenuItem key={p.id} className={ITEM} title={p.name} onClick={() => openBrowserIn(p.id)}>
                      <span className="ws-newtab-ico" aria-hidden="true">
                        <ProfileAvatar name={p.name} colour={p.colour} size={16} />
                      </span>
                      <span className="ws-newmenu-name">{p.name}</span>
                      {p.id === webDefault && <span className="ws-newtab-place">Default</span>}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuItem
                    className={ITEM}
                    onClick={() => {
                      // The new profile's first tab, once it is made.
                      picked.current = "own";
                      openProfileDialog({ kind: "add", onSaved: (p) => openBrowserIn(p.id) });
                    }}
                  >
                    <span className="ws-newtab-ico" aria-hidden="true">
                      <Plus {...LUCIDE} />
                    </span>
                    <span className="ws-newmenu-name">Add profile</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={ITEM}
                    onClick={() => {
                      picked.current = "own";
                      openProfileDialog({ kind: "manage" });
                    }}
                  >
                    <span className="ws-newtab-ico" aria-hidden="true">
                      <Settings2 {...LUCIDE} />
                    </span>
                    <span className="ws-newmenu-name">Manage profiles</span>
                  </DropdownMenuItem>
                </NestMenu>
              ) : (
                <DropdownMenuItem className={ITEM} onClick={() => openBrowserIn(webDefault)}>
                  <span className="ws-newtab-ico" aria-hidden="true">
                    <Globe {...LUCIDE} />
                  </span>
                  <span className="ws-newmenu-name">Browser</span>
                </DropdownMenuItem>
              ))}
          </>
        ) : (
          <>
            {adds.map((a) => (
              <DropdownMenuItem
                key={a.key}
                className={ITEM + " ws-newmenu-add"}
                onClick={() => {
                  picked.current = "page";
                  onOpenPage(a.href);
                }}
              >
                {plusIco}
                <span className="ws-newmenu-name">{a.label}</span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator className="ws-newmenu-sep" />
            {kinds.map((k) =>
              // Nothing behind it: the row keeps its place, dimmed.
              k.rows.length === 0 ? (
                <DropdownMenuItem key={k.id} disabled className={ITEM}>
                  {kindLabel(k)}
                </DropdownMenuItem>
              ) : (
                <KindMenu
                  bound={bound}
                  key={k.id}
                  kind={k}
                  menuOpen={open}
                  className={subClass(k.id)}
                  onLive={onLive(k.id)}
                  finalFocus={subFinalFocus}
                  onPick={pick}
                />
              ),
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
