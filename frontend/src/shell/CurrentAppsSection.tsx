// "Current apps" — the sidebar section above Bookmarks (D487, redesigned
// 2026-08-26): the apps on the user's desk, read from a STORE of their own
// (`GET /api/current-apps`, fused_render/current_apps.py) — every kind of app,
// workspace or linked. A row opens the app's PAGE (`/apps/<folder>`,
// shell/AppPage.tsx, D488) — the one door that page has; its cross REMOVES the
// app from the desk and, as the side effect, archives every task under it.
//
// The desk is NOT the task list. A new task puts its app on the desk; nothing
// takes it off but the cross. So this section fetches the table itself, and
// re-fetches when the task pulse shows a task key it has not seen — the only
// event that can add a row. The pulse is still read for one thing: the running
// dot. That is a subscription this sidebar already holds, not a second poll.
//
// The ORDER is the server's: `apps` arrives BY RECENCY — newest task activity
// under each folder first, a row with no tasks by when it was added — and is
// drawn as it arrives (current-apps-lib.ts, current_apps.py `list_apps`).
// Nothing here numbers, sorts, drags or remembers an order of its own (owner,
// 2026-10-23: "only by recency, no user order, no dragging").
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  archiveCurrentAppTasks,
  getCurrentApps,
  openCurrentApp,
  readCurrentAppTasks,
  removeCurrentApp,
  renameCurrentApp,
  type CurrentAppEntry,
} from "@platform/lib/api";
import { setSidebarSectionOpen, useSidebarSectionOpen } from "@platform/ui/sidebar/sidebar-accordion";
import SectionFold from "@platform/ui/sidebar/SectionFold";
import { sidebarDoorProps, useSidebarDoor } from "@platform/ui/sidebar/sidebar-doors";
import { applyIconPick } from "@platform/lib/app-icon";
import { AppStar } from "@platform/ui/AppStar";
import IconPicker, { type IconPick } from "@platform/ui/IconPicker";
import {
  SECTION_BODY_CLASS,
  useSectionContentCap,
} from "@platform/ui/sidebar/useSectionContentCap";
import { navigate, navigateUrl } from "@platform/lib/router";
import { isWorkspaceHost, newTabHost, workspaceHost, type OpenGesture } from "@platform/lib/workspace-bridge";
import { notify } from "@platform/lib/notifications";
import { exportAppFileOnly, openShareApp } from "@platform/lib/share-app";
import { openUninstallApp } from "@platform/lib/uninstall-app";
import { useAppShareOffered } from "@platform/lib/share-app-flag";
import ContextMenu, { type MenuEntry } from "@platform/ui/ContextMenu";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { Modal } from "@platform/ui/modal/Modal";
import { HeroComposer } from "@apps/builder/HomeHero";
import { inFlight, isQueued, liveJobRow, opensElsewhere, queuedLabel, statusColumn } from "@shell/tasks-lib";
import { pokeTasks, useTasksPulseRows } from "@shell/tasksPulse";
import { announceCurrentAppsChanged, CURRENT_APPS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { isRasterIconUrl, useThemedIconSrc } from "@platform/lib/app-icon-src";
import {
  DESK_MEMO_KEY,
  appPageTabFromSearch,
  appPageUrl,
  appPathFromPath,
  currentApps,
  deskMemoText,
  parseDeskMemo,
  type CurrentApp,
} from "@shell/current-apps-lib";
import {
  ENV_NAMES,
  canvasNameFromPath,
  canvasPagePath,
  isWorkbenchEnv,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { CanvasTile } from "@apps/canvases/tile";
import { RenameCanvasDialog } from "@apps/canvases/RenameCanvasDialog";

/** Which half of the desk a section draws (owner, 2026-10-20: "add all
 *  options on canvas sidebar as we have on folder sidebar"). ONE store, one
 *  table (`GET /api/current-apps`), one row component and one set of verbs
 *  — the cross, the dots, the menu — split on the row's `canvas` stamp:
 *  `projects` draws the app folders, `canvases` the canvas clones, each
 *  half in the server's recency order. */
export type DeskSection = "projects" | "canvases";

function inSection(app: { canvas: unknown }, section: DeskSection): boolean {
  return (app.canvas !== null) === (section === "canvases");
}

// A cross-window nudge, not a store: set to the stamp after POST
// /api/current-apps/open lands, so the other windows' sections refetch the
// desk (the server row is the truth; this only says "look again").
export const DESK_CHANGED_KEY = "fused-render:current-apps-changed";

// The last table this document fetched, kept at module level so the rows do not
// blink empty on every per-navigation remount of the sidebar while the fetch
// round-trips. Before the first answer of this document it is the last table
// this ORIGIN was answered (current-apps-lib "the first paint's memo"), so a
// reload paints the desk in its place at once instead of inserting it ~600 ms
// later under rows it then pushes down.
function readDeskMemo(): CurrentAppEntry[] {
  try {
    return parseDeskMemo(localStorage.getItem(DESK_MEMO_KEY));
  } catch {
    return []; // no storage (a blocked origin, a test runtime): no first guess
  }
}
let knownApps: CurrentAppEntry[] = readDeskMemo();
/** Has a SERVER answer landed in this document? Until then `knownApps` is
 *  only the memo's guess — see `provisional` below. */
let knownLive = false;
/** The memo text last written from here: an unchanged table (the common
 *  refetch) writes nothing, so no other document gets a `storage` event for it. */
let memoWritten: string | null = null;

/** A server answer: the rows from now on, and the next load's first guess. */
function rememberDesk(apps: CurrentAppEntry[]): void {
  knownApps = apps;
  knownLive = true;
  const text = deskMemoText(apps);
  if (text === memoWritten) return;
  memoWritten = text;
  try {
    localStorage.setItem(DESK_MEMO_KEY, text);
  } catch {
    /* no store: the next load paints as a first visit does */
  }
}

/** Tell the OTHER windows the desk changed — `storage` fires only in other
 *  documents, and their sections refetch on it. The value is a stamp so two
 *  changes in one second still differ. */
export function announceDeskChanged(stamp: number): void {
  try {
    localStorage.setItem(DESK_CHANGED_KEY, String(stamp));
  } catch {
    /* no store: this window is up to date, the others catch up on their own */
  }
}

/** The desk's table, fetched on mount and again whenever `signal` changes —
 *  the caller passes a digest of the task pulse (`pulseSignal`), since a task
 *  appearing adds a row and a task finishing flips a row's `unread`, both on
 *  the server. Errors keep the last answer: a failed read is not an empty desk.
 *  `enabled` false skips the fetch (the rail's copy while the sidebar is open). */
function useCurrentApps(
  signal: string,
  refreshEpoch: number,
  enabled = true,
): { entries: CurrentAppEntry[]; adopt: (apps: CurrentAppEntry[]) => void; provisional: boolean } {
  const [apps, setApps] = useState<CurrentAppEntry[]>(knownApps);
  // The rows are the memo's guess until this document's first answer (above).
  const [live, setLive] = useState(knownLive);
  // Every table this hook shows is SEQUENCED: a read applies only if nothing
  // newer was issued while it was in flight. Without this a slow fetch started
  // before an open could land after the open's answer and put the pre-stamp
  // row — dot and all — back on screen (Bugbot, 2026-09-07). Latest issued
  // wins; a stale answer is dropped, not merged.
  const seq = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const mine = ++seq.current;
    getCurrentApps().then(
      (r) => {
        if (mine !== seq.current) return;
        rememberDesk(r.apps ?? []);
        setApps(knownApps);
        setLive(true);
      },
      () => {},
    );
  }, [signal, refreshEpoch, enabled]);
  // A table handed in from elsewhere — the open's answer carries one — takes
  // the newest sequence, so any read still in flight is stale by definition.
  const adopt = useCallback((next: CurrentAppEntry[]) => {
    seq.current++;
    rememberDesk(next);
    setApps(next);
    setLive(true);
  }, []);
  return { entries: apps, adopt, provisional: !live };
}

/** The desk in the order the sections show it — for the collapsed rail's app
 *  and canvas icons. Fetches only while `enabled` (the rail is on screen), on
 *  mount and on the same add/open nudges the sections hear; no pulse-driven
 *  refetch, and no running/queued/unread state (the rail draws icons only).
 *  The order is the server's array as fetched (by recency) — the same one the
 *  sections draw; the rail splits it on `canvas` as they do (sidebar-rail-lib
 *  railExtras). */
export function useDeskAppsOrdered(enabled: boolean, nonce = 0): CurrentApp[] {
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  // `nonce`: a caller's own "look again" (the strip's + menu, each time it
  // opens) — a sidebar row's open in this same document sends no event here.
  const { entries } = useCurrentApps("", refreshEpoch + nonce, enabled);
  useEffect(() => {
    if (!enabled) return;
    const refetch = () => setRefreshEpoch((n) => n + 1);
    const onStorage = (e: StorageEvent) => {
      if (e.key === DESK_CHANGED_KEY) refetch();
    };
    window.addEventListener(CURRENT_APPS_CHANGED_EVENT, refetch);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CURRENT_APPS_CHANGED_EVENT, refetch);
      window.removeEventListener("storage", onStorage);
    };
  }, [enabled]);
  // Expanded: the rail is not drawn and `entries` is the snapshot of the last
  // collapse.
  if (!enabled) return [];
  return currentApps(entries, [], new Set(), []);
}

// A canvas row's verbs: Open (the canvas editor, the two panes with Claude),
// Open in new tab (a workspace host's), Rename (server + clone together, owner 2026-11-13),
// the task verbs, and the cross by name. No Share / Export / Uninstall: a
// canvas is the workbench's to share and delete; the clone is a window
// onto it.
export function canvasRowMenuItems(
  app: CurrentApp,
  on: { onRename: (env: WorkbenchEnv, name: string) => void; onHidden: () => void },
): MenuEntry[] {
  return [
    // OPEN, the canvas itself, here; in a workspace host also OPEN IN NEW TAB
    // (owner, 2026-11-29: "first option should be open, second open in new
    // tab … remove the open from explorer thing").
    {
      label: "Open",
      icon: MenuIcons.open,
      disabled: !app.canvas || !isWorkbenchEnv(app.canvas.env),
      onClick: () => {
        if (app.canvas && isWorkbenchEnv(app.canvas.env)) navigateUrl(canvasPagePath(app.canvas.env, app.canvas.name));
      },
    },
    ...(isWorkspaceHost()
      ? [
          {
            label: "Open in new tab",
            icon: MenuIcons.newTab,
            disabled: !app.canvas || !isWorkbenchEnv(app.canvas.env),
            onClick: () => {
              if (app.canvas && isWorkbenchEnv(app.canvas.env)) {
                workspaceHost()?.openPage(canvasPagePath(app.canvas.env, app.canvas.name), { newTab: true });
              }
            },
          },
        ]
      : []),
    {
      label: "Rename…",
      icon: MenuIcons.rename,
      disabled: !app.canvas || !isWorkbenchEnv(app.canvas.env),
      onClick: () => {
        if (app.canvas && isWorkbenchEnv(app.canvas.env)) {
          on.onRename(app.canvas.env, app.canvas.name);
        }
      },
    },
    "separator",
    {
      label: "Mark all tasks as read",
      icon: MenuIcons.unread,
      onClick: () => {
        readCurrentAppTasks(app.path)
          .catch(() => {})
          .finally(() => pokeTasks());
      },
    },
    {
      label: "Archive all tasks",
      icon: MenuIcons.compress,
      onClick: () => {
        archiveCurrentAppTasks(app.path)
          .catch(() => {})
          .finally(() => pokeTasks());
      },
    },
    "separator",
    {
      label: "Hide from canvases",
      icon: MenuIcons.trash,
      onClick: () => {
        removeCurrentApp(app.path)
          .catch(() => {})
          .finally(() => {
            pokeTasks();
            on.onHidden();
          });
      },
    },
  ];
}

/** A CANVAS ROW'S RIGHT-CLICK MENU on its own (owner, 2026-11-29: "this right
 *  click we have works for canvases in expanded sidebar it should be working
 *  collapsed view as well"): the menu and the rename dialog it opens, for the
 *  collapsed rail's canvas icons (GlobalSidebar). The section draws its own,
 *  beside its other dialogs; both build the same entries. */
export function CanvasRowMenu({ x, y, app, onClose }: { x: number; y: number; app: CurrentApp; onClose: () => void }) {
  const [renaming, setRenaming] = useState<{ env: WorkbenchEnv; name: string } | null>(null);
  const [menuUp, setMenuUp] = useState(true);
  // Set by Rename's pick.
  const renamingRef = useRef(false);
  const items = canvasRowMenuItems(app, {
    onRename: (env, name) => {
      renamingRef.current = true;
      setRenaming({ env, name });
    },
    onHidden: announceCurrentAppsChanged,
  });
  return (
    <>
      {menuUp && (
        <ContextMenu
          x={x}
          y={y}
          items={items}
          onClose={() => {
            setMenuUp(false);
            // The menu closes BEFORE it runs the pick (ContextMenu): look once
            // the pick has run — Rename keeps this mounted for its dialog.
            queueMicrotask(() => {
              if (!renamingRef.current) onClose();
            });
          }}
        />
      )}
      {renaming && (
        <RenameCanvasDialog
          env={renaming.env}
          name={renaming.name}
          onClose={() => {
            setRenaming(null);
            onClose();
          }}
          onRenamed={() => {
            pokeTasks();
            announceCurrentAppsChanged();
          }}
        />
      )}
    </>
  );
}

/** A canvas row's door: the canvas's editor (/canvases/<env>/<name>). Null
 *  for a clone of an unknown environment, which has no editor route — the
 *  caller falls back to the folder's app page. Exported for the collapsed
 *  rail's canvas doors (GlobalSidebar), the same door as the row. */
export function canvasRowHref(app: CurrentApp): string | null {
  const c = app.canvas;
  if (!c || !isWorkbenchEnv(c.env)) return null;
  return canvasPagePath(c.env, c.name);
}

function CurrentAppRow({
  app,
  active,
  showEnv,
  onRemoved,
  onGlyphClick,
  onMenu,
  onSeen,
  provisional,
}: {
  app: CurrentApp;
  active: boolean;
  /** A canvas row in a section listing both environments: say which. */
  showEnv: boolean;
  onRemoved: () => void;
  onGlyphClick: (e: React.MouseEvent<HTMLSpanElement>, path: string) => void;
  onMenu: (e: React.MouseEvent, app: CurrentApp) => void;
  /** The user opened this app — stamp its completions seen (clears the dot). */
  onSeen: (path: string) => void;
  /** The row is the reload memo's guess, not yet the server's (the section's
   *  `provisional`): its door works, its folder and desk verbs wait. */
  provisional: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const iconSrc = useThemedIconSrc(app.iconUrl);
  // The destination keeps the TAB the user is on (owner, 2026-08-26): switching
  // apps from the Files tab lands on the next app's Files tab, so the sidebar
  // reads as "same view, other app". Only `_tab` rides along — a tab's own
  // params (`?file=`, `?view=`) name things inside ONE app and are dropped.
  // Off an app page the default tab it is. Read at render: the sidebar
  // remounts on every navigation (App.tsx), so the href cannot go stale.
  const onAppPage = appPathFromPath(location.pathname) !== null;
  const tab = onAppPage ? appPageTabFromSearch(location.search) : undefined;
  const href = canvasRowHref(app) ?? appPageUrl(app.path, tab);
  // The dot clears on the OPEN gesture, whatever the tasks under the app say
  // (owner, 2026-09-07) — and on the row already active, since a completion
  // landing while the user is on the app's page is one they are looking at.
  // Safe to key on `app.unread`: onSeen hides the dot at once and a failed
  // POST leaves it hidden (see onSeen), so this cannot re-fire into a retry loop.
  // Not on the memo's guess: the answer re-runs this with the server's flag.
  useEffect(() => {
    if (active && app.unread && !provisional) onSeen(app.path);
  }, [active, app.unread, app.path, onSeen, provisional]);
  const onOpen = (e: React.MouseEvent<HTMLAnchorElement>) => {
    // Middle/modified clicks keep the browser's own new-tab gesture on the href.
    if (opensElsewhere(e)) return;
    e.preventDefault();
    if (!provisional) onSeen(app.path);
    // The row for the page already on screen, on the tab it already shows, is
    // a no-op; the tab's own params would be the only thing the click cleared.
    if (!active) navigateUrl(href);
  };
  const onRemove = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    try {
      // One call: the server drops the row AND archives every task under the
      // folder (the side effect the owner asked for). The tasks surfaces learn
      // through the poke; the desk through the refetch the caller runs.
      await removeCurrentApp(app.path);
    } catch {
      // A failed remove leaves the row; the refetch below shows the truth.
    } finally {
      setBusy(false);
      pokeTasks();
      onRemoved();
    }
  };
  // SIDEBAR PREVIEWS (shell/left-rail): the row's hover card, when the
  // sidebar's owner offers one — the collapsed rail icon's own card.
  const door = useSidebarDoor((app.canvas ? "canvas:" : "app:") + app.path);
  const tip =
    app.path +
    (app.canvas && isWorkbenchEnv(app.canvas.env) ? " — " + ENV_NAMES[app.canvas.env].label : "") +
    (app.kind === "linked" ? " — linked app" : "") +
    (app.exists ? "" : " — folder missing") +
    (app.running ? " — running" : "") +
    (app.queued > 0 ? " — " + queuedLabel(app.queued) : "");
  return (
    <div
      className={
        "bookmark-row current-app-row" +
        (active ? " active" : "") +
        (app.exists ? "" : " is-missing") +
        (app.running ? " is-running" : "") +
        (app.unread && !app.running ? " is-unread" : "")
      }
      title={door?.quietTip ? undefined : tip}
      {...sidebarDoorProps(door)}
      onContextMenu={(e) => {
        door?.onContextMenu?.(e);
        // The memo's guess has no verbs yet (section `provisional`) — and no
        // native menu over it either.
        if (provisional) {
          e.preventDefault();
          return;
        }
        onMenu(e, app);
      }}
    >
      {/* The glyph is the icon picker's toggle — the Bookmarks pattern
          (BookmarksSection.onBookmarkGlyphClick), except the pick lands on
          disk as the folder's icon.svg rather than in the bookmarks tree. */}
      {/* `current-app-icon-toggle` marks the glyphs that toggle THIS
          section's picker — the selector the IconPicker below whitelists.
          The "+ New app" glyph deliberately lacks it, so a click there
          closes an open picker instead of leaving it under the modal. */}
      {app.canvas ? (
        // A canvas wears its initials tile (CanvasTile — the Home widget's
        // and the tab strip's), fixed: its identity is the workbench's, not a
        // file in the clone to pick an icon for.
        <span className="bookmark-glyph current-app-glyph canvas-row-glyph" aria-hidden="true">
          <CanvasTile name={app.canvas.name} size={24} />
        </span>
      ) : (
      <span
        className="bookmark-glyph current-app-glyph current-app-icon-toggle"
        title="Change icon"
        onClick={(e) => (provisional ? e.preventDefault() : onGlyphClick(e, app.path))}
      >
        {iconSrc ? (
          // The app's own icon.svg in the generic mark's slot, drawn as is —
          // the author's colours, no mask or tint (owner, 2026-08-27); a
          // picker-written glyph names its colour and useThemedIconSrc
          // resolves it for the live theme. An icon.png (the raster fallback)
          // is the one exception: `is-raster` clips it to the rounded square
          // (sidebar.css), since a photo-like file has no plate of its own.
          <img
            className={
              "current-app-icon" + (isRasterIconUrl(app.iconUrl) ? " is-raster" : "")
            }
            src={iconSrc}
            alt=""
          />
        ) : (
          // The brand's four-point star (AppStar — the app icon's sparkle, the
          // same drawing the /apps cards and the app page's header show) as
          // the generic mark, on currentColor so it follows the glyph's tokens
          // (muted at rest, accent on the active row) — the SidebarFrame
          // cube's own posture.
          <AppStar className="current-app-star" width={16} height={16} />
        )}
      </span>
      )}
      <a
        className="bookmark-name"
        href={href}
        aria-current={active ? "page" : undefined}
        // Two environments can hold a clone of one name: the visible tag is
        // aria-hidden, so the link's own name says which (CodeRabbit).
        aria-label={
          showEnv && app.canvas && isWorkbenchEnv(app.canvas.env)
            ? `${app.name} (${ENV_NAMES[app.canvas.env].label})`
            : undefined
        }
        onClick={onOpen}
      >
        {app.name}
      </a>
      {/* The env chip, last in the row by CSS order and flush with its right
          edge (canvases.css), so every row's chip sits in one column; the
          running/unread dot and a "· N queued" count stay after the name. Both
          spellings are rendered and a container query picks one: the word, or
          its initial when the section is narrow. The hover ✕ overlays it. */}
      {showEnv && app.canvas && isWorkbenchEnv(app.canvas.env) && (
        <span className="canvas-row-env" aria-hidden="true">
          <span className="canvas-row-env-full">{ENV_NAMES[app.canvas.env].tag}</span>
          <span className="canvas-row-env-initial">{ENV_NAMES[app.canvas.env].initial}</span>
        </span>
      )}
      {/* The running dot sits AFTER the name (owner, 2026-08-27), so it never
          covers the app's icon: the glyph slot is identity, the dot is state. */}
      {app.running && (
        <span
          className="sidebar-rail-dot is-running current-app-running"
          aria-hidden="true"
        />
      )}
      {/* The unread dot: a task under this app finished since the user last
          opened it — the Tasks row's green, worn per app, in the running dot's
          own slot after the name (owner, 2026-08-31). Yellow outranks green
          (one dot per row, the Tasks rule), so it hides while anything runs.
          It clears when the APP is opened, not when the task is read — the
          app's own state (owner, 2026-09-07; current-apps-lib.projectUnread). */}
      {app.unread && !app.running && (
        <span
          className="sidebar-rail-dot is-unread current-app-unread"
          aria-hidden="true"
        />
      )}
      {/* "· 2 queued" — work asked for in this folder that is waiting on the run
          in it (the project queue). WORDS AND NOT A DOT, which is the whole
          difference from the two marks above: a dot says "something is true
          here" and one is already spoken for by the running state, while what a
          reader wants from a queue is the NUMBER. It is drawn beside the running
          dot rather than instead of it — the two are different facts about one
          folder, and a folder with a run and a line behind it should say both.
          Nothing at all at 0, so a machine with the queue off grows no ink. */}
      {app.queued > 0 && (
        <span className="current-app-queued">{"· " + queuedLabel(app.queued)}</span>
      )}
      <span className="bookmark-actions">
        <button
          className="icon-btn delete-btn current-app-archive"
          title={`Hide from ${app.canvas ? "canvases" : "projects"} (archives its tasks)`}
          aria-label={`Hide ${app.name} from ${app.canvas ? "canvases" : "projects"} and archive its tasks`}
          disabled={busy || provisional}
          onClick={onRemove}
        >
          ✕
        </button>
      </span>
    </div>
  );
}

export default function CurrentAppsSection({ section = "projects" }: { section?: DeskSection } = {}) {
  const canvases = section === "canvases";
  const rows = useTasksPulseRows();
  // When to refetch the desk: a digest of the pulse — per task its key, lane,
  // read state and activity — so the table reloads when a task appears or
  // leaves (the one thing that adds a row) AND when one changes lane or speaks
  // (the things that flip a row's `unread` on the server, which is computed
  // inside the same listing the pulse reads). The activity term is
  // `happened_at`, the clock `observe` itself compares — NOT `last_active`,
  // which keeps a scheduled due time and so does not move when a recurring
  // run finishes early (Bugbot, 2026-09-07). Sorted, so a re-ordered pulse
  // does not refetch.
  //
  // ...and whether the row is READ (owner, 2026-11-11: one unread state): the
  // desk's dot now also dies when its task is read anywhere
  // (current_apps._unread), which moves no clock at all — a read in the peek
  // left the server's flag off and this sidebar's dot on until something else
  // happened. A boolean term, not the count: 3 unread becoming 2 is not news
  // the desk draws.
  const pulseSignal = useMemo(
    () =>
      rows
        .map((r) => `${r.key} ${r.status} ${r.happened_at ?? 0} ${r.unread > 0 ? 1 : 0}`)
        .sort()
        .join("\n"),
    [rows],
  );
  const runningProjects = useMemo(
    () => rows.filter((r) => inFlight(statusColumn(r.status)) || liveJobRow(r)).map((r) => r.project || ""),
    [rows],
  );
  // The same pulse rows read for the other half of the sentence: tasks WAITING
  // on their folder (the project queue). A separate memo rather than one pass
  // producing both, for the reason `runningProjects` beside it is its own memo:
  // one list, one question, and neither has to know the other's filter.
  //
  // IT DOES NOT PRESERVE ARRAY IDENTITY and never claimed to be able to. The
  // pulse publishes a fresh `tasks` array on every poll (`tasksPulse.ts`), so
  // this memo and its neighbour both rebuild four times a minute whatever they
  // return — which is why the thing the desk's refetch is keyed on is
  // `pulseSignal`, a STRING digest, and not either of these arrays. (An earlier
  // comment here asserted the opposite; nothing was ever built on it.)
  const queuedProjects = useMemo(
    () => rows.filter((r) => isQueued(r)).map((r) => r.project || ""),
    [rows],
  );
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  // `provisional`: the rows are still the memo's guess (a reload, before the
  // first answer). A row in it may be one the desk no longer has — removed in
  // another window, or its folder deleted — so until the answer lands the
  // rows keep their door (an app page copes with a missing folder, as for any
  // `exists: false` row) but not the verbs that act on the folder or the
  // desk: the ✕, the menu, the icon picker, the open stamp (`CurrentAppRow`).
  const { entries, adopt, provisional } = useCurrentApps(pulseSignal, refreshEpoch);
  // The rows the user opened in THIS window whose open the server has not yet
  // answered — so the dot dies on the click rather than on the refetch. A path
  // leaves the set the moment the POST's answer (which carries the stamped
  // table) is adopted (`onSeen`): from then on the server's flag is drawn as
  // is, so a completion after the stamp — or an `observe` that raced the open
  // — shows rather than being masked for the page's lifetime (Bugbot,
  // 2026-09-07).
  const [clearedHere, setClearedHere] = useState<ReadonlySet<string>>(() => new Set());
  const uncover = useCallback(
    (path: string) =>
      setClearedHere((s) => {
        if (!s.has(path)) return s;
        const next = new Set(s);
        next.delete(path);
        return next;
      }),
    [],
  );
  // Drawn in the order `entries` arrive: the server's array IS the display
  // order (by recency, current_apps.py), so there is nothing to sort here.
  // This section's HALF of the desk (`inSection`): the other half is the
  // other section's, drawn from the same table.
  const apps = useMemo(
    () =>
      currentApps(entries, runningProjects, clearedHere, queuedProjects).filter((a) =>
        inSection(a, section),
      ),
    [entries, runningProjects, queuedProjects, clearedHere, section],
  );
  // Both environments on the desk: each canvas row says which it is.
  const showEnv = useMemo(
    () => canvases && new Set(apps.map((a) => a.canvas?.env)).size > 1,
    [apps, canvases],
  );
  // The user opened `path`: clear the dot here at once, tell the server (POST
  // /api/current-apps/open — the row's `opened_at` and `unread` are its to
  // keep), then read the table back and hand the row to the server's flag.
  const refetch = useCallback(() => setRefreshEpoch((n) => n + 1), []);
  const onSeen = useCallback(
    (path: string) => {
      // NOT IN A WORKSPACE HOST (owner, 2026-12-03): there the host stamps
      // the open itself (WorkspaceHost → newtab-rows `stampDeskOpen`) when a
      // tab opens on an app or canvas, and never on a switch — a second stamp
      // here, or one on switching to an unread app's tab, would reorder the
      // rail's Recent (sidebar-rail-lib `recentAt`). A host draws only the
      // rail, so this section is not on screen there anyway; this is the
      // guarantee, not the mechanism.
      if (isWorkspaceHost()) return;
      setClearedHere((s) => new Set(s).add(path));
      openCurrentApp(path).then(
        async (r) => {
          // Tell the OTHER windows the desk changed. Without this a second
          // window keeps the dot until something else makes it refetch (Bugbot,
          // 2026-09-07).
          announceDeskChanged(r.opened_at);
          // The answer carries the table after the stamp: adopt it and lift the
          // cover in the same tick. No second read to race, and `adopt` takes
          // the newest sequence so a fetch still in flight from before the POST
          // is dropped rather than putting the pre-stamp row back.
          adopt(r.apps ?? []);
          uncover(path);
        },
        () => {
          // The server never heard. The dot stays hidden for this page — it
          // comes back on the next load, since the server still says unread.
          // Deliberately NOT restored: the active-row effect above keys on
          // `app.unread`, and a restore would re-fire it into a retry loop at
          // network-error cadence.
        },
      );
    },
    [adopt, uncover],
  );
  // NOTHING is saved from here. A new app, a removed one, a fetch landing — all
  // of those are the server's own writes, and the order is the server's
  // recency sort. A persist effect keyed on the app list looks harmless and is
  // not: two windows then take turns saving their own view of a world they
  // briefly disagree about (Bugbot twice, 2026-08-26 — a second tab clobbering
  // a change, then an outright write loop). (The first-paint memo is not such
  // a save: `rememberDesk` copies a server answer into a cache nothing reads
  // back until the next load — current-apps-lib "the first paint's memo".)

  // Which row is the page on screen. Read at render: the sidebar remounts on
  // every navigation (App.tsx), so a stale read cannot outlive a route change.
  // For a canvas row: its editor.
  const onPath = appPathFromPath(location.pathname);
  const onCanvas = canvasNameFromPath(location.pathname);
  const isActive = (app: CurrentApp): boolean =>
    app.canvas
      ? !!onCanvas && onCanvas.env === app.canvas.env && onCanvas.name === app.canvas.name
      : app.path === onPath;

  // The explorer's "Open in project" button adds a row (POST
  // /api/current-apps/add) and announces it over the window — apps cannot
  // import this section — so the new row lands on top as its page opens,
  // rather than on the next task pulse (platform/lib/tasksChanged).
  // The same nudge from ANOTHER window (DESK_CHANGED_KEY): an open there
  // stamped a row on the server, and this window's dot has to follow.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === DESK_CHANGED_KEY) refetch();
    };
    window.addEventListener(CURRENT_APPS_CHANGED_EVENT, refetch);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CURRENT_APPS_CHANGED_EVENT, refetch);
      window.removeEventListener("storage", onStorage);
    };
  }, [refetch]);

  // ---- the icon picker -------------------------------------------------------
  // The glyph toggles the shared IconPicker (emoji + branded lucide icons),
  // anchored to itself. A pick is written as a standalone svg to the folder's
  // icon.svg (POST /api/apps/icon) — the file the row and the tab favicon
  // already read — and the refetch brings back the new mtime, which is what
  // busts the <img> cache. Remove deletes the file; the row falls back to the
  // generic mark.
  const [iconPicker, setIconPicker] = useState<{
    path: string;
    top: number;
    left: number;
  } | null>(null);
  const onGlyphClick = useCallback(
    (e: React.MouseEvent<HTMLSpanElement>, path: string) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      setIconPicker((cur) =>
        cur?.path === path ? null : { path, top: rect.top, left: rect.left },
      );
    },
    [],
  );
  // Closing is the picker's own call (it stays open on a shuffle), so this
  // only writes.
  const onPickIcon = async (pick: IconPick | null) => {
    const target = iconPicker;
    if (!target) return;
    try {
      // The pick → disk rule is shared with the app page's header mark
      // (platform/lib/app-icon): remove, or store the svg an icon pick
      // arrives as, or wrap an emoji in one.
      await applyIconPick(target.path, pick);
    } catch {
      // A failed write leaves the old glyph; the refetch shows the truth.
    }
    refetch();
  };

  // ---- the row's right-click menu ---------------------------------------------
  // "Open in Explorer" is the app card menu's own entry (appCardMenu.ts) — the
  // app's folder as a listing. The rest are the desk's own verbs — the dot, the
  // tasks, the row itself.
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    app: CurrentApp;
  } | null>(null);
  const onRowMenu = useCallback((e: React.MouseEvent, app: CurrentApp) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, app });
  }, []);

  // The rename dialog: prefilled with the folder's current name; submit renames
  // the FOLDER on disk and the server carries the app's sessions and stores
  // along (the D548 move settlement).
  const [renaming, setRenaming] = useState<CurrentApp | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const startRename = (app: CurrentApp) => {
    setRenameDraft(app.name);
    setRenaming(app);
  };
  const submitRename = async () => {
    const app = renaming;
    const name = renameDraft.trim();
    if (!app || renameBusy) return;
    if (!name || name === app.name) {
      setRenaming(null);
      return;
    }
    setRenameBusy(true);
    try {
      const r = await renameCurrentApp(app.path, name);
      // The row keeps its place: the server rewrites the entry where it stands
      // in the stored array, so the refetch below brings it back in the same
      // slot under its new path.
      setRenaming(null);
      pokeTasks();
      // Refetch UNCONDITIONALLY — the desk row changed either way. Then, if
      // we are on the renamed app's page, follow it to the new folder.
      refetch();
      if (app.path === onPath) {
        navigateUrl(appPageUrl(r.path, appPageTabFromSearch(location.search)));
      }
    } catch (e) {
      notify({
        title: "Could not rename " + app.name + ": " + (e as Error).message,
        tone: "error",
      });
    } finally {
      setRenameBusy(false);
    }
  };

  // Share sits right under "Open in Explorer": the same flag-branched entry the app
  // card menu carries (appCardMenu.ts) — the unified sheet with the flag on,
  // the plain `.fused` export with it off. A hook, not the sync getter: this
  // menu is built inside a component, so it follows the flag live.
  const sharing = useAppShareOffered();
  // The canvas rename dialog (apps/canvases/RenameCanvasDialog): renames the
  // canvas on the server AND its clone folder, through the host — never the
  // folder alone (the folder name IS the canvas name the push uses).
  const [renamingCanvas, setRenamingCanvas] = useState<
    { env: WorkbenchEnv; name: string } | null
  >(null);

  const canvasMenuItems = (app: CurrentApp): MenuEntry[] =>
    canvasRowMenuItems(app, {
      onRename: (env, name) => setRenamingCanvas({ env, name }),
      onHidden: refetch,
    });
  const menuItems = (app: CurrentApp): MenuEntry[] => canvases ? canvasMenuItems(app) : [
    // In a workspace host, OPEN IN NEW TAB first: the project's page — what
    // the row's click opens — in a new tab, as a canvas row's menu has it
    // (§56 WS-42, WS-51).
    ...(isWorkspaceHost()
      ? [
          {
            label: "Open in new tab",
            icon: MenuIcons.newTab,
            disabled: !app.exists,
            onClick: () => workspaceHost()?.openPage(appPageUrl(app.path), { newTab: true }),
          },
        ]
      : []),
    {
      // The app's ENTRY PAGE in the explorer — the file view, crumb bar and
      // all — not the bare folder listing (owner, 2026-09-21: "open in
      // explorer should open the index.html not only the folder"). The
      // record already carries `entry`; a folder with no page falls back to
      // its listing, the rule appEntry.ts (D269) applies to app cards.
      label: "Open in Explorer",
      icon: MenuIcons.folder,
      disabled: !app.exists,
      onClick: () =>
        app.entry ? navigate(app.entry) : navigate(app.path, { isDir: true }),
    },
    sharing
      ? {
          label: "Share…",
          icon: MenuIcons.share,
          disabled: !app.exists,
          onClick: () => openShareApp({ path: app.path, name: app.name }),
        }
      : {
          label: "Export App File",
          icon: MenuIcons.download,
          disabled: !app.exists,
          onClick: () => void exportAppFileOnly({ path: app.path, name: app.name }),
        },
    {
      label: "Rename…",
      icon: MenuIcons.rename,
      disabled: !app.exists,
      onClick: () => startRename(app),
    },
    "separator",
    {
      label: "Mark all tasks as read",
      icon: MenuIcons.unread,
      onClick: () => {
        readCurrentAppTasks(app.path)
          .catch(() => {})
          .finally(() => pokeTasks());
      },
    },
    {
      label: "Archive all tasks",
      icon: MenuIcons.compress,
      onClick: () => {
        archiveCurrentAppTasks(app.path)
          .catch(() => {})
          .finally(() => pokeTasks());
      },
    },
    "separator",
    // The ✕'s gesture, by name: off the desk, tasks archived with it.
    {
      label: "Hide from projects",
      icon: MenuIcons.trash,
      onClick: () => {
        removeCurrentApp(app.path)
          .catch(() => {})
          .finally(() => {
            pokeTasks();
            refetch();
          });
      },
    },
    // Off EVERY list and, by the user's choice, off disk — the shared dialog
    // says which first (UninstallAppModal, same entry as the app card menu).
    {
      label: "Uninstall…",
      icon: MenuIcons.trash,
      danger: true,
      onClick: () => openUninstallApp({ path: app.path, name: app.name }),
    },
  ];

  const render = useCallback(
    (app: CurrentApp) => (
      <CurrentAppRow
        key={app.path}
        app={app}
        active={isActive(app)}
        showEnv={showEnv}
        onRemoved={refetch}
        onGlyphClick={onGlyphClick}
        onMenu={onRowMenu}
        onSeen={onSeen}
        provisional={provisional}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isActive closes over the location
    [onPath, onCanvas, showEnv, refetch, onGlyphClick, onRowMenu, onSeen, provisional],
  );
  // The "+ New app" row at the foot of the list opens the /apps composer in a
  // modal (D489). The section ALWAYS renders: a door to "make one" is exactly
  // what an empty desk wants.
  const [composing, setComposing] = useState(false);
  // The "+" row's hover card (Left sidebar preview): the hub, or the catalog.
  const newDoor = useSidebarDoor(canvases ? "new-canvas" : "new-app");
  // "+ Canvas" goes to the catalog; Shift in a workspace host opens it in a
  // NEW TAB (SPEC §56 WS-45) — the row is no link, so the host's Shift rule
  // for sidebar links never sees it. No host: the same page, as before.
  const openCanvases = (e: OpenGesture) => {
    const host = newTabHost(e, workspaceHost());
    if (host) host.openPage("/canvases", { newTab: true });
    else navigateUrl("/canvases");
  };
  // Whole-section fold: the sidebar's sections are an accordion (one open at a
  // time, platform/ui/sidebar/sidebar-accordion.ts), the flags in the ui-layout
  // doc (`ui_layout.json`, D1386). The count chip carries the collapsed signal.
  const sectionKey = canvases ? "canvases" : "projects";
  const collapsed = !useSidebarSectionOpen(sectionKey);
  const toggleCollapsed = () => setSidebarSectionOpen(sectionKey, collapsed);
  // This section and Bookmarks share the sidebar's free height (equal halves,
  // each its own scroll; a short or folded one yields its remainder) — the
  // hook writes the content-height cap flexbox needs for that. The rows live in
  // the always-mounted body wrapper it measures; the pop-ups below stay out.
  const sectionRef = useRef<HTMLDivElement>(null);
  useSectionContentCap(sectionRef);
  return (
    <div
      className={"sidebar-section sidebar-current-apps" + (canvases ? " sidebar-canvases" : "")}
      ref={sectionRef}
    >
      <div className={SECTION_BODY_CLASS}>
        <div
          className={
            "sidebar-heading recents-heading current-apps-heading" +
            (collapsed ? " collapsed" : "")
          }
          title={(collapsed ? "Show " : "Hide ") + (canvases ? "canvases" : "projects")}
          // A fold the keyboard can work too (CodeRabbit): focusable, a
          // button to assistive tech, Enter / Space toggle it.
          role="button"
          tabIndex={0}
          aria-expanded={!collapsed}
          onClick={toggleCollapsed}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleCollapsed();
            }
          }}
        >
          {canvases ? "Canvases" : "Projects"}
          <span className="sidebar-heading-chevron" aria-hidden="true" />
          {collapsed && <span className="sidebar-count-chip">{apps.length}</span>}
        </div>
        {/* The composer trigger sits ABOVE the app rows — the first thing
            in the list, where a new app will also land (the server inserts
            new apps at index 0, D1386). Replaces the heading + reverted in
            #1303. Projects only: a canvas reaches the desk by being opened
            (the catalog's door) or by a task under its clone, not from here
            (owner, 2026-10-20: "remove open canvas option from sidebar"). */}
        <SectionFold open={!collapsed}>
        {!canvases && (
          <div
            className="bookmark-row current-app-row current-app-new"
            role="button"
            tabIndex={0}
            title={newDoor?.quietTip ? undefined : "New app"}
            {...sidebarDoorProps(newDoor)}
            onClick={() => setComposing(true)}
            onKeyDown={(e) => {
              newDoor?.onKeyDown?.(e);
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setComposing(true);
              }
            }}
          >
            <span className="bookmark-glyph current-app-glyph" aria-hidden="true">
              +
            </span>
            <span className="bookmark-name">New app</span>
          </div>
        )}
        {/* The Canvases half's door: "+ Canvas" opens the catalog (/canvases),
            where create and clone live — the one way in now that the
            primary nav has no Canvases row (owner, 2026-10-20). */}
        {canvases && (
          <div
            className="bookmark-row current-app-row current-app-new"
            role="button"
            tabIndex={0}
            title={newDoor?.quietTip ? undefined : "Open or create a canvas"}
            {...sidebarDoorProps(newDoor)}
            onClick={(e) => openCanvases(e)}
            onKeyDown={(e) => {
              newDoor?.onKeyDown?.(e);
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openCanvases(e);
              }
            }}
          >
            <span className="bookmark-glyph current-app-glyph" aria-hidden="true">
              +
            </span>
            <span className="bookmark-name">Canvas</span>
          </div>
        )}
        {apps.map(render)}
        </SectionFold>
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.app)}
          onClose={() => setMenu(null)}
        />
      )}
      {renaming && (
        <Modal
          title={"Rename " + renaming.name}
          busy={renameBusy}
          onClose={() => setRenaming(null)}
          width={420}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={renameBusy}
                onClick={() => setRenaming(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={renameBusy || !renameDraft.trim()}
                onClick={submitRename}
              >
                {renameBusy ? "Renaming…" : "Rename"}
              </button>
            </>
          }
        >
          <p>
            Renames the app&apos;s folder on disk. Its tasks and Claude
            sessions move with it.
          </p>
          <input
            type="text"
            className="field-control"
            value={renameDraft}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submitRename();
              }
            }}
          />
        </Modal>
      )}
      {renamingCanvas && (
        <RenameCanvasDialog
          env={renamingCanvas.env}
          name={renamingCanvas.name}
          onClose={() => setRenamingCanvas(null)}
          onRenamed={() => {
            pokeTasks();
            refetch();
          }}
        />
      )}
      {iconPicker && (
        <IconPicker
          anchor={iconPicker}
          toggleSelector=".current-app-icon-toggle"
          onPick={(pick) => onPickIcon(pick)}
          onRemove={() => onPickIcon(null)}
          onClose={() => setIconPicker(null)}
        />
      )}
      {composing && <NewAppModal onClose={() => setComposing(false)} />}
    </div>
  );
}

/** The New-app composer's two parts — the optional name field and the
 *  composer — with the state between them, for the modal (`NewAppModal`) and
 *  the sidebar's "+ New app" hover card (`NewAppInline`). */
function useNewAppCompose(onCreated: () => void): { nameInput: React.ReactNode; composer: React.ReactNode } {
  const [name, setName] = useState("");
  const [nameNeeded, setNameNeeded] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  // Enter in the name field is Build: the composer fills this with its own
  // submit, so a name typed after onNameNeeded resumes the create from the
  // keyboard, as the ask row it replaces did.
  const submitRef = useRef<(() => void) | null>(null);
  return {
    nameInput: (
      <input
        ref={nameRef}
        className="current-apps-compose-name"
        aria-label="App name (optional)"
        aria-invalid={nameNeeded || undefined}
        placeholder={nameNeeded ? "Type a name" : "Untitled (optional)"}
        value={name}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          setName(e.target.value);
          setNameNeeded(false);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          submitRef.current?.();
        }}
      />
    ),
    composer: (
      <HeroComposer
        onCreated={onCreated}
        givenName={name}
        submitRef={submitRef}
        onNameNeeded={() => {
          setNameNeeded(true);
          requestAnimationFrame(() => nameRef.current?.focus());
        }}
      />
    ),
  };
}

/** The "New app" composer, in a modal. Opened by the "+ New app" row above
 *  and by the collapsed rail's "+" (GlobalSidebar) — the rail swaps this
 *  section out, so the modal cannot live only here. */
export function NewAppModal({ onClose }: { onClose: () => void }) {
  // The SAME composer /apps and /home show (apps/builder/HomeHero.tsx):
  // it names, scaffolds and navigates into the new app's chat itself,
  // and that navigation remounts the sidebar (App.tsx), which is what
  // unmounts this modal. `onCreated` closes it for the case where the
  // composer stays put (no chat run started).
  //
  // The heading IS the optional name field: a muted "Untitled (optional)"
  // placeholder says it is an input, and whatever is typed there becomes the
  // folder name, verbatim — any name the server takes, spaces and capitals
  // included — with the AI naming step skipped. Left alone, the composer
  // names the app as it does everywhere else; when it cannot (haiku refused,
  // or the typed name is taken) it calls `onNameNeeded` and THIS field goes
  // red and takes focus — the composer's own ask row never unfolds here, so
  // the dialog has one name input, not two. Typing clears the red. The
  // dialog's accessible name stays "New app" (`ariaLabel`), since an input
  // cannot be the heading it is labelled by.
  const { nameInput, composer } = useNewAppCompose(onClose);
  return (
    <Modal
      title={nameInput}
      ariaLabel="New app"
      onClose={onClose}
      width={640}
      dialogClassName="current-apps-compose"
      // The composer arrives with its own skin (chips, pickers, the round
      // send button); the chassis' form vocabulary would re-style every
      // button in it. Owner: "we should not be redesigning anything".
      plainBody
    >
      {composer}
    </Modal>
  );
}

/** The same composer with no dialog around it: the sidebar's "+ New app"
 *  hover card (shell/left-rail LeftPeek; owner, 2026-11-27: "for + app only
 *  show the modal type UI"). */
export function NewAppInline({ onCreated }: { onCreated: () => void }) {
  const { nameInput, composer } = useNewAppCompose(onCreated);
  return (
    <div className="current-apps-compose current-apps-compose-inline">
      <div className="current-apps-compose-inline-name">{nameInput}</div>
      {composer}
    </div>
  );
}
