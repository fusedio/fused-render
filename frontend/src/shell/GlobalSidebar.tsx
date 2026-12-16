// THE sidebar — one for the whole app, on every route: a workspace host's
// left ICON RAIL, never expanded (owner, 2026-12-03: "we cannot expand the
// sidebar, it will always be left rail"; SidebarFrame). The Fused mark (Home)
// on top, then Tasks, Bots, AI Models, Community, a hairline, RECENT (apps and
// canvases in one list, last opened first) above the setup ring and
// Settings, fitted to the window's height with no scroll
// (shell/sidebar-rail-lib `fitTabsRail`). CARRYING THE TASK RAIL ("Tasks on
// the left") the top reads +, Bots, Tasks, New task with no hairline, AI
// Models heads the Settings menu as "AI models" (D1623) and Community is a row of the +
// menu (D1619; sidebar-rail-lib `railPages`) — Bots and Tasks there are the
// rail's own doors, with their window A cards (D1620), not icons of this bar. No favourites (owner, 2026-12-05:
// "bookmarks need to be removed from bottom left sidebar rail"; the tab
// strip's + menu still lists them). Settings opens a menu holding everything
// else (Config, Templates, Preferences, …).
//
// Lives in the shell layer on purpose: it composes platform chrome
// (SidebarFrame) with app-owned pieces (canvases, AI models, bots), which only
// the shell is allowed to import together (scripts/check-boundaries.mjs).
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import ContextMenu from "@platform/ui/ContextMenu";
import { fromKeyboard, markAllBotsRead, markAllTasksRead, railDoorRows } from "@shell/rail-menu-lib";
import { Store } from "lucide-react";
import { Badge } from "@platform/shadcn/ui/badge";
import { SidebarFrame } from "@platform/ui/sidebar/SidebarFrame";
import type { SidebarRailItem } from "@platform/ui/sidebar/SidebarFrame";
import { botsAvailable, type Config } from "@platform/lib/api";
import { FusedMark } from "@platform/ui/FusedMark";
import { navigateUrl } from "@platform/lib/router";
import { currentPageUrl, isWorkspaceHost, workspaceHost } from "@platform/lib/workspace-bridge";
import { useTasksLeft } from "@platform/lib/tasks-left-flag";
import { useHolidayDecorations } from "@platform/lib/holiday-flag";
import { setRailSeat, setRailTopSeat } from "@platform/lib/rail-seat";
import { openSettingsModal } from "@platform/lib/settings-modal";
import { isBrowserHandledClick } from "@platform/lib/appEntry";
import { ONBOARDING_PATH } from "@shell/onboarding/state";
import {
  PREFERENCES_ICON,
  settingsMenuEntries,
  type PrefsMenuEntry,
} from "@shell/settings-menu";
import { SetupProgressRing, useSetupMeter } from "@shell/onboarding/SetupProgress";
import { useUrlVersion } from "@platform/lib/hooks";
import { AppStar } from "@platform/ui/AppStar";
import { isRasterIconUrl, useThemedIconSrc } from "@platform/lib/app-icon-src";
import { appOpenUrl, appPageUrl, isAppHere, type CurrentApp } from "@shell/current-apps-lib";
import {
  botsRailDot,
  fitTabsRail,
  railPages,
  railRecents,
  refitTabsRail,
  type RailPage,
  tabsRail,
  tasksRailDot,
} from "@shell/sidebar-rail-lib";
import { BOTS_ICON, TASKS_ICON } from "@shell/nav-icons";
import { pulseTitle } from "@shell/tasks-lib";
import { isBotsPath } from "@apps/bots/routes";
import { hostOnHome } from "@shell/workspace/workspace-lib";
import { useCanvasesFeature } from "@apps/canvases/feature-flag";
import { useAiRuntime } from "@apps/ai_models/lib/aiRuntime";
import { isAiModelsPath, tabHref } from "@apps/ai_models/routes";
import { markTasksSeen, useTasksPulse } from "@shell/tasksPulse";
import { botsPulseTitle, useBotsPulse } from "@platform/lib/botsPulse";
import { marketplacePulseTitle, useMarketplacePulse } from "@platform/lib/marketplacePulse";
import { formatSize } from "@platform/lib/format";
import { RailRowMenu, canvasRowHref, useDeskAppsOrdered } from "@shell/CurrentAppsSection";
import { canvasNameFromPath } from "@apps/canvases/api";
import { CanvasTile } from "@apps/canvases/tile";
import { EnvCornerChip } from "@apps/canvases/EnvChip";
import { LEFT_BAR_GAP, railOnLeft } from "@platform/lib/rail-side";
import { setSettingsMenuOpen } from "@shell/claude-rail/plus-menu-store";

/** Where the Settings menu stands. `docked`: beside the gear, off the bar
 *  that carries the tasks (D1645), not over the bar above it. */
interface PrefsPos {
  left: number;
  bottom: number;
  docked?: boolean;
}

// The Bots and Tasks glyphs live in shell/nav-icons.tsx (beside the Git
// glyph the tab strip and the task head wear).

// The Inbox tray icon lived here. Inbox is GONE, not merely unadvertised
// (Akshil, 2026-08-18: "why do we have sessions route? i thought we remove
// sessions.. let's remove this we don't need this") — Tasks supersedes it, and
// a route nothing links to is a page nobody maintains.

// A processor die with its pins (ionicons' hardware-chip-outline): the AI
// Models entry is about what this machine can RUN, not about the bytes the
// Hugging Face cache is parking on disk — the stacked-disks storage icon it
// replaces read as the latter. Three pins a side, not ionicons' four: at 16px
// the fourth pair closes the gap into a smudge.
const AI_MODELS_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="5" width="14" height="14" rx="3" />
    <rect x="9" y="9" width="6" height="6" rx="1" />
    <path d="M8.5 5V2.5M12 5V2.5M15.5 5V2.5M8.5 19v2.5M12 19v2.5M15.5 19v2.5M5 8.5H2.5M5 12H2.5M5 15.5H2.5M19 8.5h2.5M19 12h2.5M19 15.5h2.5" />
  </svg>
);

// A shop front (lucide Store) for the Marketplace: where community apps are
// browsed and installed, sized like the lucide Tasks glyph above.
const MARKETPLACE_ICON = <Store size={16} strokeWidth={1.9} aria-hidden="true" />;

// The rail's Settings icon and its pop-up menu. The popover is a sibling of
// SidebarFrame rather than nested inside the icon's markup, its open/closed
// position owned by GlobalSidebar.

// Close-on-outside-pointerdown / Escape / window blur, for the Settings
// popover. `triggerRef`'s element is NOT outside: a click there is
// the trigger's own toggle-closed and must be left to that handler, or
// pointerdown closes the menu here first and the paired click — which re-checks
// "is it open" after React 18 has batched the setState — reopens it right back.
function useDismiss(
  rootRef: React.RefObject<HTMLElement | null>,
  triggerRef: React.RefObject<HTMLElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
}

// Whether a group of entries reserves the fixed icon column: true if any real
// entry in it carries an icon. Same rule (and same reason) as ContextMenu's
// `showIcon` — a flyout of pure-text rows sits flush rather than behind a 20px
// gutter nothing is ever drawn in.
function groupHasIcon(entries: (PrefsMenuEntry | "separator")[]): boolean {
  return entries.some((e) => e !== "separator" && e.icon != null);
}

// One menu row, used for both the popover's own entries and a flyout's. The
// markup is deliberately the shared .context-menu-item / -icon / -label / -arrow
// vocabulary the explorer's right-click menu uses (ContextMenu.tsx), so the two
// surfaces stay one thing to restyle rather than two.
function PrefsRow({
  entry,
  open,
  showIcon,
  onActivate,
  onClose,
}: {
  entry: PrefsMenuEntry;
  /** This row's flyout is showing — the same `open` tint a submenu parent gets
      in the context menu. */
  open: boolean;
  showIcon: boolean;
  onActivate: () => void;
  /** Closes the whole popover — passed straight through so a real link (below)
      can close it even on a gesture the browser owns, one that never reaches
      `onActivate` because navigation itself is left to the anchor. */
  onClose: () => void;
}) {
  const hasSub = !!entry.submenu;
  // A row with neither a flyout nor an in-place action actually GOES
  // somewhere — that's the only shape a real `<a href>` makes sense for.
  // A flyout parent has no page, and a tour's onPick replays in place, so
  // both stay plain <div>s with nothing for the browser to open elsewhere.
  const isLink = !hasSub && !entry.onPick;
  const className =
    "context-menu-item" +
    (hasSub ? " has-submenu" : "") +
    (open ? " open" : "") +
    (entry.disabled ? " disabled" : "") +
    // A flyout parent is never "the page you are on": it has no page.
    (!hasSub && !entry.onPick && location.pathname === entry.href ? " active" : "");
  const content = (
    <>
      {showIcon && (
        <span className="context-menu-icon" aria-hidden="true">
          {entry.icon}
        </span>
      )}
      <span className="context-menu-label">{entry.label}</span>
      {entry.extra}
      {hasSub && <span className="context-menu-arrow">›</span>}
    </>
  );
  if (isLink) {
    return (
      <a
        href={entry.href}
        role="menuitem"
        className={className}
        onClick={(e) => {
          // Picking a real destination closes the popover either way. A
          // plain left click also hijacks the navigation into the SPA's own
          // route via onActivate (pick → navigateUrl); anything the browser
          // already owns (middle-click, ctrl/cmd/shift/alt-click) is left
          // alone so "open in new tab" and friends work on the real href
          // (see appEntry.isBrowserHandledClick).
          onClose();
          if (isBrowserHandledClick(e)) return;
          e.preventDefault();
          onActivate();
        }}
        // Middle-click never fires `click` in modern browsers — it fires
        // `auxclick` instead — so the close above would otherwise never run
        // for that gesture. `auxclick` also covers right-click, though, which
        // must reach the native context menu (copy link, open in new tab)
        // undisturbed — button 1 singles out the middle button.
        onAuxClick={(e) => {
          if (e.button === 1) onClose();
        }}
      >
        {content}
      </a>
    );
  }
  return (
    <div
      role="menuitem"
      aria-haspopup={hasSub ? "menu" : undefined}
      aria-expanded={hasSub ? open : undefined}
      aria-disabled={entry.disabled || undefined}
      className={className}
      onClick={entry.disabled ? undefined : onActivate}
    >
      {content}
    </div>
  );
}

// The floating menu itself — a fixed-position panel growing UP from the
// Settings icon (it sits on the rail's bottom edge). Closes
// on outside pointerdown / Escape / blur, or on picking an entry.
function PreferencesPopover({
  pos,
  entries,
  onClose,
  triggerRef,
}: {
  pos: PrefsPos;
  entries: (PrefsMenuEntry | "separator")[];
  onClose: () => void;
  /** The element that opened this popover — see useDismiss. */
  triggerRef: React.RefObject<HTMLElement | null>;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useDismiss(rootRef, triggerRef, onClose);
  // Which row's flyout is open, keyed by href rather than index so a menu whose
  // gated entries change under it can't point the flyout at another row. One at
  // a time; null is none.
  const [openSub, setOpenSub] = useState<string | null>(null);

  // Picking anything — top level or inside the flyout — closes the WHOLE menu.
  // A settings page (Templates, Skills, Claude Code, Integrations, Preferences) opens as
  // the window's modal (D1582), the focus going back to the trigger when it
  // closes. Shift+click never gets here
  // (PrefsRow leaves it to the browser, a workspace makes it a tab).
  const pick = (entry: PrefsMenuEntry) => {
    onClose();
    if (entry.onPick) entry.onPick();
    else if (!openSettingsModal(entry.href, { from: triggerRef.current })) navigateUrl(entry.href);
  };

  const showIcon = groupHasIcon(entries);

  return (
    <div
      ref={rootRef}
      className="context-menu placed sidebar-prefs-menu"
      role="menu"
      style={{ left: pos.left, bottom: pos.bottom }}
      /* The pointer leaving the menu takes the flyout with it; while it is
         inside, entering any row is what closes the previous one (below). */
      onMouseLeave={() => setOpenSub(null)}
    >
      {entries.map((entry, i) =>
        entry === "separator" ? (
          <div key={"sep" + i} className="context-menu-sep" role="separator" />
        ) : (
          <div
            key={entry.href}
            className="context-menu-row"
            /* Hover opens the flyout and hovering any other row closes it —
               click also toggles it (PrefsRow's onActivate), which is the
               keyboard/touch path onto the same state. */
            onMouseEnter={() => setOpenSub(entry.submenu ? entry.href : null)}
          >
            <PrefsRow
              entry={entry}
              open={openSub === entry.href}
              showIcon={showIcon}
              onActivate={() =>
                entry.submenu
                  ? setOpenSub(openSub === entry.href ? null : entry.href)
                  : pick(entry)
              }
              onClose={onClose}
            />
            {entry.submenu && openSub === entry.href && (
              <div className="context-menu context-submenu placed" role="menu">
                {entry.submenu.map((sub) => (
                  <PrefsRow
                    key={sub.href}
                    entry={sub}
                    open={false}
                    showIcon={groupHasIcon(entry.submenu ?? [])}
                    onActivate={() => pick(sub)}
                    onClose={onClose}
                  />
                ))}
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
}

// A desk app on the rail: its own icon (the author's svg as is, a raster
// clipped round) or the generic AppStar.
function RailAppIcon({ app }: { app: CurrentApp }) {
  const src = useThemedIconSrc(app.iconUrl);
  return src ? (
    <img
      className={"sidebar-rail-app-icon" + (isRasterIconUrl(app.iconUrl) ? " is-raster" : "")}
      src={src}
      alt=""
      draggable={false}
    />
  ) : (
    <AppStar width={16} height={16} />
  );
}

// Where the AI Models icon points: the page's DEFAULT tab by name, not the bare
// prefix. Both work — App.tsx redirects the bare one — but a nav link that is
// rewritten the moment it lands puts a URL in the address bar that the user
// never clicked, and leaves the row's href disagreeing with where it went. An
// empty search, deliberately: this is an entry point, not a tab switch, so
// there is nothing to carry (see `tabHref`).
const AI_MODELS_HOME = tabHref("playground", "");

export default function GlobalSidebar({ config }: { config: Config }) {
  // Re-render on any nav/url change (active-item highlight).
  useUrlVersion();
  // THE TASK RAIL RIDES THIS COLUMN ("Tasks on the left", platform/lib
  // tasks-left-flag; below, where the rail's parts are put together).
  const railRides = useTasksLeft() && isWorkspaceHost();
  // The Santa hat on the mark, Dec 1 – Jan 7 while the switch is on (D1683).
  const holiday = useHolidayDecorations();

  // A model resident in memory is the one piece of app state that costs
  // something while you are not looking at it — surfaced as a dot on the
  // AI Models icon itself now that it is primary nav.
  const aiRuntime = useAiRuntime();
  const residentModels = aiRuntime.loaded.filter((m) => m.state === "ready");

  // `.sidebar-rail-dot`, the SAME dot the Tasks icon wears, since 2026-08-24
  // (Akshil: "the dots in left sidebar are not consistent, make dot on ai models
  // page similar to one we have in tasks page"). It wore
  // `.account-signedin-dot` before — a class from account.css that happens to be
  // 7px too, and that is where the resemblance stopped. Two differences, both
  // visible on the rail: that class positions at `top: -2px; right:
  // -3px`, which against the 28px rail BUTTON lands outside its corner instead of
  // on the glyph, so the mark floated off to the right while the Tasks dot hugged
  // its icon; and it is border-box against the other's `content-box`, so its 1px
  // ring ate the dot down to 5px of fill beside a 7px neighbour. One dot
  // vocabulary in this sidebar, one class that draws it.
  const residentDot = residentModels.length ? (
    <span
      className="sidebar-rail-dot is-resident"
      title={
        `In memory: ${residentModels.map((m) => m.model).join(", ")}` +
        (aiRuntime.totalResidentBytes ? ` — ${formatSize(aiRuntime.totalResidentBytes)}` : "")
      }
    />
  ) : undefined;

  const pathname = location.pathname;
  const tasksActive = pathname === "/tasks";
  // THE FEATURE HAS TO BE ON (D427, default off): "does this machine offer
  // Canvases". That is the WHOLE gate now (owner, 2026-10-22) — no sign-in
  // half. It decides whether Recent lists canvases (the settings menu has no
  // Canvases entry since owner, 2026-12-04).
  const canvasesEnabled = useCanvasesFeature();
  // THE COMMUNITY ICON SAYS WHAT THE INSTALLED PAGE'S "UPDATES" SECTION SAYS
  // (owner, 2026-11-03: "notification dot in the community similar to bots
  // and tasks"): a dot while an installed app has a reviewed release waiting.
  // Read from platform/lib/marketplacePulse — the store's own catalog reads
  // feed it, so an Update that lands clears it on the same read. Accent, the
  // hue the Settings icon's "update available" dot already wears: one state,
  // one colour. Nothing is dismissed by a visit (see the store): the dot holds
  // until the update is applied. WITH A DOT, THE ICON LANDS ON
  // /marketplace/installed — the page the dot is about — instead of Discover.
  const marketplacePulse = useMarketplacePulse();
  const marketplaceTip = marketplacePulseTitle(marketplacePulse);
  const marketplaceHref = marketplacePulse.updates > 0 ? "/marketplace/installed" : "/marketplace";
  const marketplaceDot =
    marketplacePulse.updates > 0 ? <span className="sidebar-rail-dot is-update" title={marketplaceTip} /> : undefined;
  // THE FRONT DOOR: Home. Same answer as App.tsx's "/" redirect — the rail's
  // Fused mark (below), which activates the Home tab.
  const frontDoor = "/home";

  // WHAT THE TASKS ENTRY KNOWS: what is running, and what finished with
  // something unread (shell/tasksPulse — one poll shared with the page, which
  // publishes into it). Two facts rather than a badge count, because they are two
  // different sentences: yellow is "the machine is working for you", green is
  // "go and look". Yellow WINS whenever both are true — a reader being told work
  // is still in flight does not also need sending to the page mid-run, and the
  // trip is still waiting when it settles.
  const pulse = useTasksPulse();
  // LANDING ON THE PAGE IS THE DISMISSAL — OF THE DOT, and only the dot. Not a
  // button and not a per-row read: "an in-progress task completed" is news
  // exactly until the reader has been where it is shown. Repeated on every pulse
  // while the entry is active so the mark stays gone while the page is open; it
  // comes back only for a completion stamped after the visit
  // (tasks-lib.seenAfterVisit), which is why the dismissal is a stamp per task
  // and not a flag.
  //
  // It fires on the FIRST render here too, before any answer has landed, and the
  // store is what makes that harmless: markTasksSeen is a no-op until a real
  // fetch has come back, because stamping "everything on screen" over an empty
  // store would write an empty map and throw away every dismissal the reader
  // had (bugbot, 2026-08-18).
  useEffect(() => {
    if (tasksActive) markTasksSeen();
  }, [tasksActive, pulse]);
  // The rail's Tasks and Bots icons each open that page's tab (owner,
  // 2026-12-03; below), dotted from the Tasks and Bots pulses. No poll where the server runs no bots (Windows).
  const botsPulse = useBotsPulse(botsAvailable(config));

  // Everything that is not primary nav lives in the bottom menu: the settings
  // pages and the Help flyout (shell/settings-menu, shared with the tab
  // strip's + menu so the two lists are one).
  const menuEntries = settingsMenuEntries();

  // The Settings icon is the only sidebar chrome that can show "you are on
  // one of the menu's pages" — highlight it on any of them. /canvases is not
  // in the list, so the catalog lights nothing here.
  const prefsActive = menuEntries.some(
    (e) => e !== "separator" && e.href === pathname
  );

  // Owned here, not inside the icon, because the popover renders as a
  // sibling of SidebarFrame.
  const [prefsPos, setPrefsPos] = useState<PrefsPos | null>(null);
  // Which trigger opened it — the popover's outside-click check must not
  // treat a re-click on this element as "outside" (see PreferencesPopover).
  const prefsTriggerRef = useRef<HTMLElement | null>(null);
  // ONE OF THE BAR'S WINDOWS WHILE IT IS UP (plus-menu-store): the + beside
  // it does not preview its menu over this one, nor a ring its card.
  const prefsOpen = prefsPos !== null;
  useEffect(() => {
    setSettingsMenuOpen(prefsOpen);
    return () => setSettingsMenuOpen(false);
  }, [prefsOpen]);
  // PLACED ONCE, FOR THE BAR IT OPENED ON: when the tasks move onto or off
  // the bar under an open menu (the flag flipped in another tab), the place
  // is the other layout's, so the menu closes instead of standing there.
  useEffect(() => {
    setPrefsPos(null);
  }, [railRides]);
  const togglePrefsMenu = (el: HTMLElement) => {
    if (prefsPos) {
      setPrefsPos(null);
      return;
    }
    prefsTriggerRef.current = el;
    const r = el.getBoundingClientRect();
    // BESIDE THE BAR WHEN THE BAR CARRIES THE TASKS (D1645): 4px off its
    // edge and level with the gear's foot, as every window the bar opens;
    // the gear is held meanwhile (`menuOpen`).
    const bar = railOnLeft() ? el.closest("#sidebar") : null;
    if (bar) {
      const left = bar.getBoundingClientRect().right + LEFT_BAR_GAP;
      setPrefsPos({ left, bottom: window.innerHeight - r.bottom, docked: true });
      return;
    }
    // Grows upward: pinned by its bottom edge just above the trigger.
    setPrefsPos({ left: r.left, bottom: window.innerHeight - r.top + 4 });
  };

  // THE SETUP METER (shell/onboarding/progress): how far first-run setup has
  // got, as a ring on the rail leading back into the wizard. Null = nothing
  // to show (never started, or finished).
  const setupMeter = useSetupMeter(config);

  // THE DESK (the apps and canvases Recent lists), re-read when it changes.
  const desk = useDeskAppsOrdered(true);
  // The page on screen — the host's ACTIVE TAB's own URL (the host's adds
  // `_tabs`).
  const here = currentPageUrl();
  const herePath = here.split(/[?#]/, 1)[0];
  const [railRowMenu, setRailRowMenu] = useState<{ x: number; y: number; app: CurrentApp } | null>(null);
  /** THE TASKS AND BOTS DOORS' RIGHT-CLICK (owner, 2026-12-11; rail-menu-lib
   *  `railDoorRows`): at the pointer, as the Recent icons' menus are. */
  const [doorMenu, setDoorMenu] = useState<{ x: number; y: number; door: "tasks" | "bots"; kbd: boolean } | null>(null);
  const doorMenuAt = (door: "tasks" | "bots") => (e: ReactMouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDoorMenu({ x: e.clientX, y: e.clientY, door, kbd: fromKeyboard(e) });
  };

  // The rail's foot: the setup meter and Settings.
  const setupDoor: SidebarRailItem | null = setupMeter
    ? {
        key: "setup",
        label: setupMeter.title,
        icon: <SetupProgressRing percent={setupMeter.percent} />,
        href: ONBOARDING_PATH,
      }
    : null;
  const prefsDoor: SidebarRailItem = {
    key: "preferences",
    label: "Preferences",
    icon: PREFERENCES_ICON,
    href: "/preferences",
    // …and, carrying the task rail, on the AI Models page: its row is in
    // this menu then (D1619; `settingsEntries`, below).
    active: prefsActive || (railRides && isAiModelsPath(herePath)),
    // The Settings popover, not a straight nav — the rail otherwise has no
    // way to reach Templates/etc.
    onClick: (e) => togglePrefsMenu(e.currentTarget),
    menuOpen: prefsPos?.docked === true,
    // NO DOT ON SETTINGS (D1639; Akshil, 2026-12-13: "in settings icon
    // there should be no dot, it doesn't make sense remove it"): an update
    // waiting is the status bar's Updates chip, a model in memory the AI
    // Models row's own mark.
  };

  // ---- THE RAIL (owner, 2026-12-03) ----------------------------------------
  //
  // "We cannot expand the sidebar, it will always be left rail. Instead of
  // expand icon on top left we have fused icon which is now our pinned home."
  // Top to bottom: the Fused mark (Home, the frame's head), Tasks, Bots, AI
  // Models, Community, a hairline, RECENT, the setup ring and Settings (no
  // favourites since owner, 2026-12-05). No Search and no "+" doors (the tab strip's + menu has both).
  // Each icon lights while its page is the host's ACTIVE TAB (`here`).
  const hereCanvas = canvasNameFromPath(herePath);
  const tasksHere = herePath === "/tasks";
  // The Tasks and Bots icons' dots and words (sidebar-rail-lib).
  const railDot = (cls: string | null) =>
    cls ? <span className={"sidebar-rail-dot " + cls} aria-hidden="true" /> : undefined;
  const tasksTip = pulseTitle(pulse);
  const botsTip = botsPulseTitle(botsPulse);
  const railHead: SidebarRailItem = {
    key: "home",
    label: "Home",
    icon: (
      <span className="sidebar-rail-logo" aria-hidden="true">
        <FusedMark size={20} hat={holiday} />
      </span>
    ),
    href: frontDoor,
    // Home is the page on screen — including a host sitting on /home while
    // a /render tab shows (workspace-lib `hostOnHome`). A plain navigation
    // to /home shows the Home tab (the host's open rules).
    active: hostOnHome(location.pathname + location.search),
  };
  // The four page icons open their page as the + menu's page rows did (they
  // moved here from that menu): a TAB OF ITS OWN — the host opens one or
  // switches to the one already open (workspace-lib `planOpen` with
  // `newTab`), and never takes over the tab the reader is on. A plain
  // navigation would: from a Bots tab, AI Models would replace Bots.
  const pageTab = (href: string) => () => {
    const host = workspaceHost();
    if (host) host.openPage(href, { newTab: true });
    else navigateUrl(href);
  };
  const pageDoors: Record<RailPage, SidebarRailItem> = {
    tasks: {
      key: "tasks",
      label: tasksTip ? `Tasks — ${tasksTip}` : "Tasks",
      icon: TASKS_ICON,
      href: "/tasks",
      onClick: pageTab("/tasks"),
      onContextMenu: doorMenuAt("tasks"),
      active: tasksHere,
      badge: railDot(tasksRailDot(pulse, tasksHere)),
    },
    // Always: the Bots page opens everywhere — the experts stand there even
    // where the server runs no bots (Windows; docs/experts.md).
    bots: {
      key: "bots",
      label: botsTip ? `Bots — ${botsTip}` : "Bots",
      icon: BOTS_ICON,
      href: "/bots",
      onClick: pageTab("/bots"),
      onContextMenu: doorMenuAt("bots"),
      active: isBotsPath(herePath),
      badge: railDot(botsRailDot(botsPulse)),
    },
    "ai-models": {
      key: "ai-models",
      label: "AI Models",
      icon: AI_MODELS_ICON,
      href: AI_MODELS_HOME,
      onClick: pageTab(AI_MODELS_HOME),
      active: isAiModelsPath(herePath),
      badge: residentDot,
    },
    marketplace: {
      key: "marketplace",
      label: marketplaceTip ? `Community — ${marketplaceTip}` : "Community",
      icon: MARKETPLACE_ICON,
      href: marketplaceHref,
      onClick: pageTab(marketplaceHref),
      active: herePath === "/marketplace" || herePath.startsWith("/marketplace/"),
      badge: marketplaceDot,
    },
  };
  // WHICH OF THEM, IN WHICH ORDER (sidebar-rail-lib `railPages`; D1619):
  // carrying the task rail the bar reads +, Bots, Tasks, New task — AI Models
  // and Community are reached from the Settings menu and the + menu.
  const tabsTop: SidebarRailItem[] = railPages(railRides).map((k) => pageDoors[k]);
  // THE MODELS ROW HEADS THE SETTINGS MENU THEN (D1619; Akshil, 2026-12-11:
  // "we move ai models page from left sidebar to settings dropdown 1st item
  // … UI change no functionality change"): the icon's own open — the page in
  // a tab of its own (`pageTab`), not the window's modal the settings pages
  // open in.
  const settingsEntries: (PrefsMenuEntry | "separator")[] = railRides
    ? [
        {
          href: AI_MODELS_HOME,
          label: "AI models",
          icon: AI_MODELS_ICON,
          // The Beta badge Preferences' Experimental flags wears (SettingRow).
          extra: (
            <Badge variant="outline" className="settings-badge-beta">
              Beta
            </Badge>
          ),
          onPick: pageTab(AI_MODELS_HOME),
        },
        ...menuEntries,
      ]
    : menuEntries;
  // RECENT: apps and canvases in one list, last opened first (sidebar-rail-lib
  // `railRecents`) — each icon the rail's app or canvas door. An app's door
  // is THE APP, its entry page in the explorer (current-apps-lib
  // `appOpenUrl`, D1595), its page only when it has none; it lights only
  // where it lands (`isAppHere`), so a lit icon's click is a switch. A click
  // asks the
  // host for a tab of its own (`pageTab`) and STAMPS NOTHING: the host stamps the row's open
  // itself when a tab opens on it (WorkspaceHost → newtab-rows
  // `stampDeskOpen`), and a click on one whose tab is already open is a
  // switch, which must not reorder the list. No unread dot: with no stamp on
  // a switch nothing here could clear it.
  const tabsRecents: SidebarRailItem[] = railRecents(desk, canvasesEnabled).map((app) => {
    const href = app.canvas ? (canvasRowHref(app) ?? appPageUrl(app.path)) : appOpenUrl(app);
    return {
      key: (app.canvas ? "canvas:" : "app:") + app.path,
      label: app.name,
      icon: app.canvas ? (
        <span className="sidebar-rail-canvas-glyph" aria-hidden="true">
          <CanvasTile name={app.canvas.name} size={24} />
          <EnvCornerChip env={app.canvas.env} />
        </span>
      ) : (
        <RailAppIcon app={app} />
      ),
      href,
      active: app.canvas
        ? !!hereCanvas && hereCanvas.env === app.canvas.env && hereCanvas.name === app.canvas.name
        : isAppHere(here, app),
      // A tab of its own, never the reader's tab taken over (owner,
      // 2026-12-03: "from left sidebar don't replace the tab, always a new
      // tab from recents") — the host switches to the one already open.
      onClick: pageTab(href),
      // Its right-click menu: the explorer's for the app or canvas, then the
      // rail's own rows (CurrentAppsSection `RailRowMenu`).
      onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
        e.preventDefault();
        e.stopPropagation();
        setRailRowMenu({ x: e.clientX, y: e.clientY, app });
      },
    };
  });
  const tabsFoot: SidebarRailItem[] = [...(setupDoor ? [setupDoor] : []), prefsDoor];
  // THE HEIGHT FIT: the frame measures its item column (`onRailSpace`) and
  // Recent gives up icons — whole icons, no scroll (sidebar-rail-lib `fitTabsRail`). Measured before the first paint,
  // so no icon shows and then goes.
  //
  // A RESIZE RE-RENDERS THIS SIDEBAR ONLY WHEN THE FIT CHANGES (D1572): the
  // height changes every frame of a window drag, the fit about every 32px.
  // So the latest height lives in a ref (read here, always exact), and the
  // frame's callback asks for a render only when the fit it gives differs
  // from the one on screen (`refitTabsRail`) — every other frame costs one
  // sum and no render.
  // THE TASK RAIL RIDES THIS COLUMN ("Tasks on the left", platform/lib
  // tasks-left-flag; Akshil, 2026-12-11: "one column, we remove recent apps
  // and move right rail into left one"): in a workspace host with the
  // preference on, Recent leaves the bar and the room between Community and
  // the foot is the rail's seat (platform/lib/rail-seat) — its New chat door
  // and chats under the hairline, its favourites and pinned bots just above
  // the setup ring and Settings. No host, no rail: the bar is as it was.
  // THE +'S BOX OVER THE ICONS (D1619; `railTop`): the host draws its + there
  // (WorkspaceHost, rail-seat `setRailTopSeat`), and no hairline stands
  // between the icons and the seat.
  const tabsParts = { top: tabsTop, recents: railRides ? [] : tabsRecents, foot: tabsFoot };
  const railPx = useRef<number | null>(null);
  const tabsFit = fitTabsRail(tabsParts, railPx.current);
  const railShown = useRef({ parts: tabsParts, fit: tabsFit });
  railShown.current = { parts: tabsParts, fit: tabsFit };
  const [, setRailRefit] = useState(0);
  const onRailSpace = useCallback((px: number) => {
    railPx.current = px;
    const { parts, fit } = railShown.current;
    if (refitTabsRail(fit, parts, px) !== null) setRailRefit((n) => n + 1);
  }, []);

  const railItems = tabsRail(tabsParts, tabsFit);

  return (
    <>
      {railRowMenu && (
        <RailRowMenu
          key={railRowMenu.app.path + "@" + railRowMenu.x + "," + railRowMenu.y}
          x={railRowMenu.x}
          y={railRowMenu.y}
          app={railRowMenu.app}
          home={config.home}
          bots={botsAvailable(config)}
          onClose={() => setRailRowMenu(null)}
        />
      )}
      {doorMenu && (
        <ContextMenu
          key={doorMenu.door + "@" + doorMenu.x + "," + doorMenu.y}
          x={doorMenu.x}
          y={doorMenu.y}
          // At the pointer, growing away from the rail (right and down — the
          // right rail's menus grow left), up near the bottom.
          flipUp
          autoFocus={doorMenu.kbd}
          items={railDoorRows(
            doorMenu.door === "tasks"
              ? { onOpen: pageTab("/tasks"), onRead: markAllTasksRead }
              : { onOpen: pageTab("/bots"), onRead: markAllBotsRead },
          )}
          onClose={() => setDoorMenu(null)}
        />
      )}
      <SidebarFrame
        rail={railItems}
        railHead={railHead}
        onRailSpace={onRailSpace}
        {...(railRides ? { railSeat: setRailSeat, railTop: setRailTopSeat } : {})}
      />
      {prefsPos && (
        <PreferencesPopover
          pos={prefsPos}
          entries={settingsEntries}
          onClose={() => setPrefsPos(null)}
          triggerRef={prefsTriggerRef}
        />
      )}
    </>
  );
}
