// Route dispatch (super-app step 2 — shell + three sub-apps):
//   "/"                      -> redirect (replaceState) to /explorer
//   "/apps"                  -> apps homepage (the app home)
//   "/explorer"              -> file-explorer homepage (FilesHome)
//   "/explorer/view/<path>"  -> stat it: directory -> listing, file -> preview
//   "/explorer/embed/<path>" -> chrome-free embed variant
//   "/claude-config"         -> Claude Code: plugins, MCP servers, memory
//   "/skills"                -> Skills: yours + skills.sh, Draft with Claude
//   "/claude-md"             -> legacy; same (platform/lib/router rewrites both)
//   "/ai-models/<tab>"       -> AI Models (playground/local/engines/usage);
//                             bare "/ai-models" redirects to the default tab
//   "/preferences|/templates" -> settings pages
//   "/monitor"               -> whole-machine process monitor (shell/monitor)
//   "/marketplace[/…]"       -> community app store (apps/marketplace)
// Legacy pre-rename urls (/view/..., /embed/..., /view/_prefs-family) are
// rewritten in place at boot by router.ts before any of this runs.
// The active view is keyed by the nav epoch: every navigation remounts it,
// which is the React equivalent of the vanilla shell rebuilding the view DOM
// on each route() call (fresh iframes, fresh fetches, dropped local state).
import { canonFsPath } from "@platform/lib/path-url";
import { tasksSeedOf } from "@shell/tasks-tab-lib";
import { lazy, Suspense, useEffect, useReducer, useRef, useState } from "react";
import { subscribeJobDismissed, type Job } from "@platform/lib/jobs";
import { useThemedIconSrc } from "@platform/lib/app-icon-src";
import {
  IS_EMBED,
  IS_NATIVE_WINDOW,
  IS_PREVIEW,
  IS_SNAPSHOT,
  NO_SHELL_CHROME,
  WS_ROLE,
  fsPathFromLocation,
  isPanelPath,
  navHintIsDir,
  navigateUrl,
} from "@platform/lib/router";
import { installVerdict, useStatIsDir } from "./install-view-lib";
// Eager, unlike the page it stands in for: it shows while that chunk downloads.
import PreferencesSkeleton from "@shell/settings/PreferencesSkeleton";
import { useRecentsTracking } from "@apps/explorer/lib/recents";
import { setSideTab } from "@apps/explorer/lib/side-tab-store";
// The route parser, not the barrel: api.ts is already in the main bundle (the
// sidebar's sign-in probe imports it); the barrel would pull the sub-app in.
import { ENV_NAMES, canvasNameFromPath } from "@apps/canvases/api";
import {
  appIconUrl,
  getAppIcon,
  botsAvailable,
  terminalAvailable,
  statPath,
  type Config,
  type HttpError,
  type StatResult,
} from "@platform/lib/api";
import { AccessDenied, isAccessDenied } from "@apps/explorer/AccessDenied";
import {
  useNavEpoch,
  useDocumentTitle,
  useFavicon,
  useRefreshOnReturn,
} from "@platform/lib/hooks";
import { useScheduleEvents } from "@platform/lib/scheduleEvents";
import { basename } from "@platform/lib/format";
import { autoStartTourFor, maybeAutoStartTour } from "@platform/lib/tours";
import { useThemePresetSync, useThemeSync } from "@platform/lib/theme";
import { installHints } from "@platform/lib/hints";
import GlobalSidebar from "@shell/GlobalSidebar";
import { appPathFromPath } from "@shell/current-apps-lib";
import NotificationHost from "@platform/ui/NotificationHost";
import RestartOverlay from "@platform/ui/RestartOverlay";
import UpdateNotifier from "@platform/ui/UpdateNotifier";
import { FavouritePeekSlots } from "@shell/claude-rail/FavouritePeek";
import { ListCardHost } from "@shell/claude-rail/ListCardHost";
import { TasksPeek } from "@shell/claude-rail/TasksPeek";
import { PlusCardHost } from "@shell/claude-rail/PlusCardHost";
import { BotsPeek } from "@shell/claude-rail/BotsPeek";
import { GitPeek } from "@shell/claude-rail/GitPeek";
import { ModePeek } from "@shell/claude-rail/ModePeek";
import { LeftPeek } from "@shell/left-rail/LeftPeek";
import { BotCardHostSlots } from "@shell/claude-rail/BotCardHost";
import { FallbackRail } from "@shell/claude-rail/FallbackRail";
import { ShareAppHost } from "@platform/ui/ShareAppModal";
import { UninstallAppHost } from "@platform/ui/UninstallAppModal";
import InstallLinkPage from "@shell/InstallLinkPage";
import { ShareFileHost } from "@platform/ui/ShareFileModal";
import { ShareBotHost } from "@shell/ShareBotHost";
import OnboardingWizard from "@shell/onboarding/OnboardingWizard";
import { ONBOARDING_PATH, shouldAutoShow } from "@shell/onboarding/state";
import { onboardingUrl } from "@shell/onboarding/progress";
import { STEP_PARAM as ONBOARDING_STEP_PARAM } from "@shell/onboarding/nav";
import StatusBar from "@platform/ui/StatusBar";
import ModelsDock from "@shell/ModelsDock";
import SystemDock from "@shell/SystemDock";
import UpdatesDock from "@shell/UpdatesDock";
import { useMonitorFeature } from "@platform/lib/monitor-flag";
import ActivityDock from "@shell/ActivityDock";
import BreakoutCards from "@shell/breakout/BreakoutCards";
import RepoUpdatesDock from "@shell/RepoUpdatesDock";
import NativeAppSyncNotices from "@shell/NativeAppSyncNotices";
import TerminalDock from "@shell/TerminalDock";
import TerminalDrawer from "@shell/TerminalDrawer";
import { pokeOnChatActivity, pokeTasks } from "@shell/tasksPulse";
import { PEEK_PARAM } from "@shell/task-peek-store";
import type { TasksScope } from "@shell/Scheduled";
import { useTaskPeekEnabled } from "@shell/task-peek-flag";
import { TASKS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { TaskStatusNotifier } from "@shell/useTaskStatusNotify";
import { TeardownNotifier } from "@shell/teardown-notice";
import { ModelConflictNotifier } from "@shell/useModelConflictNotify";
import ShortcutsOverlay, { SHORTCUTS_OPEN_EVENT } from "@platform/ui/ShortcutsOverlay";
import { chordMatches, followSearchHotkey, installSearchKey, searchHotkey } from "@platform/lib/search-key";
import InAppSearch from "@shell/search/InAppSearch";
import { closeSearch, isSearchOpen, openSearch } from "@shell/search/search-store";
import { handleSlashKey } from "@platform/lib/chat-focus";
import { reconcileOsClipboard } from "@apps/explorer/lib/os-clipboard";
import { BreadcrumbBar, StaticBreadcrumb } from "@apps/explorer/Breadcrumb";
import EmbedStrip from "@apps/explorer/EmbedStrip";
import Listing from "@apps/explorer/Listing";
import Preview from "@apps/explorer/Preview";
import { PreviewSideSlot } from "@apps/explorer/PreviewSidebar";
import { RemoteView } from "@apps/explorer/RemoteView";
import { isRemoteHome, isRemoteLocation } from "@platform/lib/remote";
import { S3Home } from "@shell/S3Home";
import Panel from "@apps/explorer/Panel";
import Tabs from "@apps/explorer/Tabs";
import FilesHome from "@apps/explorer/FilesHome";
import Home from "@shell/Home";
import WorkspaceHost from "@shell/workspace/WorkspaceHost";
import NewTab from "@shell/workspace/NewTab";
import { isWorkspaceHost, takeNewTabClick } from "@platform/lib/workspace-bridge";
import {
  AI_MODELS_PREFIX,
  DEFAULT_TAB,
  isAiModelsPath,
} from "@apps/ai_models/routes";
import { isBotsPath } from "@apps/bots/routes";
import { useExpertsFlagKnown } from "@platform/lib/experts-flag";

// The boot-time "send a fresh install to the wizard" decision is made once
// per page load (App's render below), not on every re-render — a user who
// left the wizard would otherwise be pushed back in on the next state change.
let autoShowDecided = false;

// Route-gated surfaces, lazy-loaded: none of these render on the front door
// (the explorer route above stays eager), only once a route nobody may ever
// visit this session is actually opened — the settings pages, the AI Models
// page, the app-builder hub, and the bookmark-open
// redirector. Splitting them out of the main chunk is what fixes vite's
// "chunks larger than 500 kB" build warning without just raising the limit.
const Preferences = lazy(() => import("@shell/Preferences"));
const Templates = lazy(() => import("@shell/templates/Templates"));
const AiModels = lazy(() =>
  import("@apps/ai_models").then((m) => ({ default: m.AiModels })),
);
const Scheduled = lazy(() => import("@shell/Scheduled"));
const ClaudeConfig = lazy(() => import("@shell/ClaudeConfig"));
const SkillsPage = lazy(() => import("@shell/Skills"));
const MonitorPage = lazy(() => import("@shell/monitor/MonitorPage"));
const BrowserPage = lazy(() => import("@shell/workspace/browser/BrowserPage"));
const MarketplacePage = lazy(() =>
  import("@apps/marketplace").then((m) => ({ default: m.MarketplacePage })),
);
// The `.fusedbot` install page (apps/bots/file): its own chunk, so a package
// opened from a listing does not pull the whole Bots page in.
const BotFilePage = lazy(() => import("@apps/bots/file/BotFilePage"));
// The `.fusedexpert` install page, its twin for an expert package.
const ExpertFilePage = lazy(() => import("@apps/bots/file/ExpertFilePage"));

/** Params that belong to a PAGE rather than to a route — see `useNavEpoch`.
 *  Module-level so the array identity is stable across renders. */
const PAGE_PARAMS: readonly string[] = [PEEK_PARAM];
/** …and the list when the side peek is off: EMPTY, so a traversal is judged on
 *  the whole URL exactly as it was before the feature existed. Nothing else
 *  pushes a same-path entry today, so the two lists behave identically in
 *  practice — but "in practice" is not the flag's contract. */
const NO_PAGE_PARAMS: readonly string[] = [];
/** On the setup wizard's route, its `?step=`: each step the wizard moves to
 *  is a pushed entry so browser Back walks the steps, and the wizard follows
 *  a Back/Forward between them itself (OnboardingWizard). Judged on the whole
 *  URL, such a Back remounted the wizard (and recorded a dismiss). */
const ONBOARDING_PAGE_PARAMS: readonly string[] = [ONBOARDING_STEP_PARAM];
/** `/tasks?project=<abs app dir>` — the framed Tasks view an app page builds
 *  (`/tasks?embed=1&project=…`) narrowed to that folder, exactly as AppPage's
 *  own Tasks tab scopes it. Read per render: every URL write on the page
 *  (`?view=`, `?peek=`, the one-shot strips) keeps `project` in place. Cached
 *  on the value so the scope's identity is stable across App re-renders (it
 *  feeds Scheduled's memos). `ownFrame`: this route has no host frame to
 *  portal the peek into, so Scheduled draws its own, as unscoped `/tasks` does. */
let urlScope: TasksScope | undefined;
function tasksScopeFromUrl(): TasksScope | undefined {
  const raw = new URLSearchParams(location.search).get("project");
  const project = raw ? canonFsPath(raw).replace(/(.)\/+$/, "$1") : "";
  if (!project) return undefined;
  if (urlScope?.project !== project) urlScope = { project, ownFrame: true };
  return urlScope;
}
/** `/tasks?seed=<folder>…` — the SEEDED page (a workspace rail's count item's
 *  card Open, SPEC §56 WS-27): the Project view filtered to those folders, for
 *  as long as the address names them, never saved (Scheduled `seed`). Its own
 *  param, so it is never read as the scope above. Cached on the folders so
 *  its identity is stable across App re-renders. */
let urlSeed: { projects: readonly string[] } | null = null;
function tasksSeedFromUrl(): { projects: readonly string[] } | null {
  const projects = tasksSeedOf(location.search);
  if (!projects.length) return null;
  if (urlSeed?.projects.join("\n") !== projects.join("\n")) urlSeed = { projects };
  return urlSeed;
}
const AppPage = lazy(() => import("@shell/AppPage"));
const Apps = lazy(() => import("@apps/builder/Apps"));
// Canvases (legacy-workbench local development): the listing and the
// per-canvas workspace with the embedded live workbench.
const Canvases = lazy(() =>
  import("@apps/canvases").then((m) => ({ default: m.Canvases })),
);
const CanvasWorkspace = lazy(() =>
  import("@apps/canvases").then((m) => ({ default: m.CanvasWorkspace })),
);
// Bots (ported from FusedBot): browser bots, each driving its own Chrome
// window. The page carries its own scoped stylesheet in the lazy chunk.
const Bots = lazy(() => import("@apps/bots").then((m) => ({ default: m.Bots })));

type StatState =
  | { status: "loading" }
  | { status: "ok"; stat: StatResult }
  // `httpStatus`: the response code, so StatErrorView can tell a refused
  // read (403 → the Full Disk Access card) from missing/broken.
  | { status: "error"; message: string; httpStatus?: number };

// `reloadKey` re-runs the stat without a navigation (Preview's onReload),
// where fsPath and epoch are both unchanged.
function useStat(
  fsPath: string | null,
  epoch: number,
  reloadKey: number,
): StatState {
  const [state, setState] = useState<StatState>({ status: "loading" });
  useEffect(() => {
    if (!fsPath) {
      setState({ status: "loading" });
      return;
    }
    let alive = true;
    setState({ status: "loading" });
    statPath(fsPath).then(
      (stat) => alive && setState({ status: "ok", stat }),
      (err: HttpError) =>
        alive &&
        setState({ status: "error", message: err.message, httpStatus: err.status }),
    );
    return () => {
      alive = false;
    };
  }, [fsPath, epoch, reloadKey]);
  return state;
}

function StatErrorView({
  fsPath,
  message,
  httpStatus,
}: {
  fsPath: string;
  message: string;
  httpStatus?: number;
}) {
  // A refused stat (403 — a file or folder macOS/TCC or mode bits won't let us
  // read) gets the access card with the Full Disk Access strip in place of
  // the raw errno plate (explorer/AccessDenied.tsx).
  if (isAccessDenied({ status: httpStatus, message })) {
    return (
      <div className="status-message">
        <AccessDenied path={fsPath} />
      </div>
    );
  }
  return (
    <div className="status-message error">
      Failed to stat {fsPath}: {message}
    </div>
  );
}

// First paint while `stat` is still in flight (~1.6s on a cold remote mount),
// so a navigation shows a populated scaffold instead of a blank screen. The
// breadcrumb is already rendered by StatView; here the preview header shows the
// folder/file name (from the URL) with a spinner where the template
// ModeSwitcher will land once stat resolves. When the nav hint says this is a
// directory, the real Listing mounts NOW — its /api/fs/list runs in parallel
// with stat rather than serialized behind it, and the same fetch is reused
// (api.prefetchListDir) when stat resolves and the preview remounts the
// listing. Without a directory hint we can't safely show a listing (a file's
// list would 404), so only the header + a neutral loading body paint.
function LoadingScaffold({
  fsPath,
  isDir,
  headerless,
}: {
  fsPath: string;
  isDir: boolean;
  headerless?: boolean;
}) {
  return (
    <>
      {/* Mirror the loaded Header exactly (Preview.tsx `Header`): the name in a
          `.preview-title` group, and a `.mode-switcher-placeholder` that reserves
          the mode switcher's button height in the actions slot. Without this the
          header grows (spinner → 28px buttons) when stat resolves, dropping the
          name and the whole body — a visible layout shift on every navigation.
          Skipped for the explorer (`headerless`): its actions live in the
          breadcrumb bar's slot, and there is no second header bar at all. */}
      {!headerless && (
        <div className="preview-header">
          <div className="preview-title">
            <h1 title={fsPath}>{basename(fsPath)}</h1>
          </div>
          <div className="preview-actions">
            <span className="mode-switcher-placeholder" aria-label="Loading">
              <span className="mode-icon-spinner" />
            </span>
          </div>
        </div>
      )}
      <div className="preview-body">
        {isDir ? (
          // provisional: the hint could be stale (file, not dir). Suppress
          // Listing's hard "Failed to list" error while stat resolves — a 404
          // here just means the hint was wrong; stat will paint the file view.
          // `barChrome` on the scaffold too (same condition as `headerless`):
          // whenever the nav hint already says "directory" this claims the
          // bar's layout zone from the first paint, so the splits don't flash
          // in and out across the scaffold→resolved swap. Only a hinted nav
          // gets that — open a folder URL directly (or reload) and there is no
          // `history.state` hint, so no Listing mounts here and the splits do
          // still show for the length of the stat.
          <Listing fsPath={fsPath} provisional barChrome={headerless} />
        ) : (
          <div className="preview-resolving">
            <span className="mode-icon-spinner" />
            Loading…
          </div>
        )}
      </div>
    </>
  );
}

// Suspense fallback for the lazy-loaded routes above. Brief on a local
// server — most resolve within a frame or two — so this deliberately carries
// no label of its own; each panel paints its own scaffolding once it mounts.
function RouteFallback() {
  return (
    <div className="preview-resolving">
      <span className="mode-icon-spinner" />
    </div>
  );
}

// Stat-backed views (listing/preview): breadcrumb + content under one hook
// component so useStat only runs when the pathname is a real fs path, not a
// sentinel.
//
// This carried a `variant` for the sub-app chrome, with two survivors by the
// end: "explorer" (breadcrumb, full preview header, file recents) and "learn"
// (none of them), for the /learn route that rendered the bundled learn content
// chrome-free. An earlier third, "app", served the /apps/<tag>/<name> route:
// no breadcrumb, the builder's sidebar, and the mode switcher pinned to an
// APP_MODES allowlist (`app`, `claude`, and a per-path timeline mode). Route
// and variant went together each time — an app folder is browsed on the
// explorer route now, where it gets the breadcrumb it always had a path for
// and the switcher's full list; the learn content moved out of the app to the
// community catalog. Every caller is the explorer, so the chrome is
// unconditional again.
function StatView({
  fsPath,
  epoch,
  home,
}: {
  fsPath: string;
  epoch: number;
  home: string;
}) {
  // Bumped by Preview's onReload to re-stat in place.
  const [reloadKey, setReloadKey] = useState(0);
  // Directory hint from the navigation that mounted this view (see router
  // navHintIsDir). Captured ONCE at mount — StatView is keyed by epoch+fsPath
  // so it remounts per navigation. In-place param syncs go through
  // router.replaceSearch, which preserves history.state, so the hint survives
  // for Back/Forward; capturing once here is belt-and-braces (and correct even
  // if some future caller forgets to preserve it).
  const [navIsDir] = useState<boolean | null>(() => navHintIsDir());
  const stat = useStat(fsPath, epoch, reloadKey);
  // null until the stat resolves — recents tracking opts out for anything that
  // is not a confirmed file, so a directory never gets recorded before its kind
  // is known.
  const isDir = stat.status === "ok" ? stat.stat.is_dir : null;
  // A "_render" preview (the file's own HTML, no template) reports its
  // authored <title> here (Preview -> TemplatePreview); everything else
  // (templates, listings, fallback cards) has no better name than the
  // file's own, so this stays null and the basename wins below. Local state
  // is safe to reset only on remount (StatView is keyed by fsPath in App),
  // not on a `_mode` switch within the same file — TemplatePreview owns that.
  const [renderedTitle, setRenderedTitle] = useState<string | null>(null);
  useDocumentTitle(fsPath === "/" ? null : renderedTitle || basename(fsPath));
  // Tab favicon: a path inside an app (the folder itself, or a page such as
  // its index.html) wears that app's optional icon.svg — `/api/apps/icon`
  // applies the server's ownership rule, so this agrees with the Projects row
  // and the app page. Null (the shell's own icon) everywhere else. Guarded so
  // a fast navigation cannot paint the previous path's answer.
  const [iconHref, setIconHref] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setIconHref(null);
    if (fsPath === "/") return;
    getAppIcon(fsPath)
      .then((r) => {
        if (live) setIconHref(r.icon ? appIconUrl(r.icon, r.mtime) : null);
      })
      .catch(() => live && setIconHref(null));
    return () => {
      live = false;
    };
  }, [fsPath]);
  // Theme-resolved: a picker-written icon.svg names its colour and the
  // favicon cannot read a token itself (app-icon-src.ts).
  useFavicon(useThemedIconSrc(iconHref));
  // Recents: the explorer's own store, gated on a confirmed FILE, so a
  // directory never lands there. The app
  // builder's parallel (tag, name) store went with its route — nothing displays
  // it now that the builder sidebar is gone.
  useRecentsTracking(fsPath, isDir, renderedTitle);
  let content = null;
  if (stat.status === "loading") {
    // Not a blank screen: paint the scaffold immediately (Fix #1). A directory
    // nav also starts its listing fetch now, parallel with stat (Fix #2).
    content = (
      <LoadingScaffold fsPath={fsPath} isDir={navIsDir === true} headerless />
    );
  } else if (stat.status === "error") {
    content = (
      <StatErrorView
        fsPath={fsPath}
        message={stat.message}
        httpStatus={stat.httpStatus}
      />
    );
  } else if (stat.status === "ok") {
    // Dispatch (ARCHITECTURE §6): a target with templates previews — even a
    // directory. Every directory resolves at least the universal `/` key's
    // `["_listing"]` (D81), so the built-in listing is now the `_listing`
    // sentinel mode and flows through Preview like any other mode (Preview
    // renders the shell Listing component for it). A directory resolves to an
    // empty list only when a `null` binding disables it; the shell still lists
    // it then — a folder must always render something.
    const s = stat.stat;
    if (s.is_dir && s.templates.length === 0) {
      content = <Listing fsPath={fsPath} barChrome />;
    } else {
      content = (
        <Preview
          fsPath={fsPath}
          stat={s}
          onRenderedTitle={setRenderedTitle}
          actionsInTopbar
          onReload={() => setReloadKey((k) => k + 1)}
        />
      );
    }
  }
  // The PAGE-LEVEL split: this view's own column on the left — its bar and its
  // content, one above the other — and, when a file preview opens one, the
  // sidebar's column on the right (Preview's `_side`, apps/explorer/
  // PreviewSidebar). The wrapper is unconditional so opening the sidebar cannot
  // restructure the tree above `#content` and remount the view.
  //
  // The bar is INSIDE the left column, which is the whole point: it ends at the
  // divider instead of spanning the window over both columns, so the sidebar's
  // own header row is the top of the window on its side rather than a bar-height
  // below the left one. Same shape as the listing and its preview pane over a
  // folder (.listing-split / .listing-main), for the same reason.
  //
  // The slot stands empty on every route that has no sidebar — every folder,
  // every embed pane — and `display: contents` on an empty
  // element costs the layout nothing (explorer.css).
  return (
    <div className="stat-split">
      <div className="stat-main">
        {/* BreadcrumbBar owns the `#breadcrumb` box itself: over a folder it
            portals the whole bar down into the listing's left column, so it
            can't be a wrapper rendered here (Breadcrumb.tsx). */}
        <BreadcrumbBar
          fsPath={fsPath}
          home={home}
          renderedTitle={renderedTitle}
        />
        {/* The top-level embed's one piece of chrome (IS_TOP_EMBED): a
            dismissable strip with the way back to the explorer and, for a
            .fused, Clone. Here and not in Preview: the preview header is
            CSS-hidden in embed, and the fusedapp template frames the entry
            page as a SECOND embed, so only this outer shell is top-level. */}
        <EmbedStrip fsPath={fsPath} isDir={isDir} />
        <div id="content">{content}</div>
      </div>
      <PreviewSideSlot />
    </div>
  );
}

// A `.fused` app file opened anywhere — a click in a listing, the explorer
// view or embed URL a Finder double-click / deeplink / CLI / InstallLinkPage
// lands on: the React install page (apps/marketplace FusedFilePage) renders
// IN PLACE of the fusedapp template, at the same URL, whatever the
// Marketplace flag says — it is the one install page. One interception for every entry point, no redirect, so
// nothing flashes and the embed window stays an embed. NOT for a thumbnail
// (`_preview=1` — card peeks keep the template's small mark-and-name view) or
// a frozen snapshot, and not when the URL asks for another mode by name
// (`?_mode=claude`): the mode switcher's other views stay reachable.
// Never an app's own `.fused/` metadata FOLDER (app_fused_dir.py): a bare
// `.fused` basename has no stem, so it is not an app file. A directory named
// `x.fused` is not one either: a navigation that knows it is opening a
// directory (navHintIsDir) says so, and when that hint is absent App stats the
// path (useStatIsDir) — both fall through to StatView's listing.
function isFusedInstallView(fsPath: string): boolean {
  if (IS_PREVIEW || IS_SNAPSHOT || !/.\.fused$/i.test(basename(fsPath))) return false;
  if (navHintIsDir() === true) return false;
  const mode = new URLSearchParams(location.search).get("_mode");
  return !mode || mode === "fusedapp";
}

// The install page in place of StatView. Still a file open: it records the
// file in the explorer's recents like StatView would (a no-op in embed).
function FusedFileView({ fsPath }: { fsPath: string }) {
  useRecentsTracking(fsPath, false, null);
  return (
    <div id="content">
      <Suspense fallback={<RouteFallback />}>
        <MarketplacePage fusedFile={fsPath} />
      </Suspense>
    </div>
  );
}

// A `.fusedbot` bot package opened anywhere — the same interception as
// isFusedInstallView, for the Bots install page (apps/bots/file BotFilePage).
// Same exclusions: a thumbnail, a frozen snapshot, another named mode, a
// navigation known to be a directory.
function isBotFileInstallView(fsPath: string): boolean {
  if (IS_PREVIEW || IS_SNAPSHOT || !/.\.fusedbot$/i.test(basename(fsPath))) return false;
  if (navHintIsDir() === true) return false;
  const mode = new URLSearchParams(location.search).get("_mode");
  return !mode || mode === "fusedbot";
}

// A `.fusedexpert` expert package (docs/experts.md §17): the same interception,
// for the expert install page (apps/bots/file ExpertFilePage).
function isExpertFileInstallView(fsPath: string): boolean {
  if (IS_PREVIEW || IS_SNAPSHOT || !/.\.fusedexpert$/i.test(basename(fsPath))) return false;
  if (navHintIsDir() === true) return false;
  const mode = new URLSearchParams(location.search).get("_mode");
  return !mode || mode === "fusedexpert";
}

// The bot install page in place of StatView; records the file in recents like
// FusedFileView. Framed the way MarketplacePage frames FusedFilePage: the
// `.mp-page` scroller and the centred `.mp-inner` column (styles/marketplace.css)
// — always bare, since no store header ever sits above a bot package.
function BotFileView({ fsPath }: { fsPath: string }) {
  useRecentsTracking(fsPath, false, null);
  return (
    <div id="content">
      <div className="mp-page is-bare">
        <main className="mp-inner">
          <Suspense fallback={<RouteFallback />}>
            <BotFilePage path={fsPath} />
          </Suspense>
        </main>
      </div>
    </div>
  );
}

// The expert install page, framed like BotFileView.
function ExpertFileView({ fsPath }: { fsPath: string }) {
  useRecentsTracking(fsPath, false, null);
  return (
    <div id="content">
      <div className="mp-page is-bare">
        <main className="mp-inner">
          <Suspense fallback={<RouteFallback />}>
            <ExpertFilePage path={fsPath} />
          </Suspense>
        </main>
      </div>
    </div>
  );
}

function isTopWindow(): boolean {
  try {
    return window === window.top;
  } catch {
    return false;
  }
}

export default function App({ config }: { config: Config }) {
  // A WORKSPACE HOST (D1514, shell/workspace): the page column is a strip of
  // tab frames, not this route. Fixed for the document's life (main.tsx marks
  // it before the first render). The host's URL still MIRRORS the active tab,
  // which keeps the sidebar's highlight and the terminal's cwd right; what
  // below acts on "the route this document shows" is about a page that lives
  // in a frame, and is gated where it would misfire.
  const wsHost = isWorkspaceHost();
  // A hop INSIDE the shown tab moves the host's address by a replace, which
  // announces no navigation: this render is what re-reads the terminal's cwd.
  const [, hostPagePath] = useReducer((n: number) => n + 1, 0);
  // …and only while the feature is on (shell/task-peek-flag.ts): off, the epoch
  // is judged on the whole URL, which is what it did before any of this.
  const taskPeekOn = useTaskPeekEnabled();
  // THE TASK PEEK'S PARAM IS NOT A ROUTE (shell/task-peek-store.ts). Opening,
  // swapping and closing the peek each push an entry so Back can undo them —
  // and every one of those entries is the SAME page. Left in the epoch, a Back
  // out of an open peek remounted the whole Tasks page to close a panel, which
  // is how a reader lost their search text, their filters, their expanded rows
  // and their scroll position by pressing Back once.
  const onWizard = location.pathname === ONBOARDING_PATH;
  const epoch = useNavEpoch(onWizard ? ONBOARDING_PAGE_PARAMS : taskPeekOn ? PAGE_PARAMS : NO_PAGE_PARAMS);

  // TERMINAL JOBS, ON THEIR WAY FROM Activity TO Notifications (D586,
  // broadened by D662 to every terminal state — done/error/cancelled, not
  // only error). `ActivityDock` already receives `DownloadManager`'s full
  // jobs snapshot on every poll and forwards the terminal subset here;
  // `RepoUpdatesDock` draws them beside its repo rows. This lives in `App`
  // because it is the only place both sections are in scope — `StatusBar`
  // deliberately takes them as opaque `ReactNode`s and must not learn what
  // its children are. `ActivityDock` only calls up when the terminal-id SET
  // changes, so this does not re-render the shell on every poll.
  const [terminalJobs, setTerminalJobs] = useState<Job[]>([]);

  // A real, server-side dismissal `platform/ui/JobPopupCard.tsx` cannot patch
  // `terminalJobs` for itself (it is several components below here, with no
  // other reach into this state) reports through `jobs.ts`'s
  // `noteJobDismissed` instead — this is its one subscriber, dropping the id
  // the moment the popup card's own row click really deletes it, rather than
  // leaving the panel showing a row until the next Activity poll notices it
  // gone.
  useEffect(
    () =>
      subscribeJobDismissed((id) => {
        setTerminalJobs((jobs) => jobs.filter((j) => j.id !== id));
      }),
    [],
  );

  // THE FLOATING JOB POP-UP (SPEC actionable-notifications) — the one
  // currently-shown card, or `null`. `ActivityDock`'s own `popupTick` already
  // enforces "latest wins", so a fresh call here always REPLACES rather than
  // queues; `NotificationHost` clears it back to `null` once the card's own
  // countdown (or an early open/dismiss) finishes. Lives beside `terminalJobs`
  // for the identical reason: `ActivityDock` is the one place with the full
  // poll snapshot, and `NotificationHost` is the one column that draws it.
  const [popupJob, setPopupJob] = useState<Job | null>(null);

  // The same shape, for scheduled messages: nobody is looking at /tasks when
  // one fires, so "it ran" / "it failed" / "it was missed" has to arrive on its
  // own rather than wait to be discovered. pokeTasks rides along: a done/failed
  // event means a task's row just changed, so the shared tasks store (and the
  // open Tasks page, through its feeder) re-reads now instead of on its next
  // tick — handed in from here because that store is shell's and platform may
  // not import up.
  useScheduleEvents(pokeTasks);

  // §5's OTHER half: interactive turns and needs-input, diffed off the same
  // task-status poll rather than a second server channel (SPEC-quiet-
  // notifications.md §5's "Sources" — /api/tasks already computes
  // needs_attention/in_progress/blocked/done, this only watches the poll for
  // the transitions between them). Narrator-gated internally, same as
  // useScheduleEvents above. A LEAF, NOT A HOOK HERE (2026-10-09): the hook
  // subscribes to every row of the listing, and a subscription at the app
  // root re-rendered the whole tree — sidebar, docks, the Tasks page with
  // its old rows — on every publish, before the page's own transition
  // rendered it again with the new ones. `<TaskStatusNotifier />` below
  // holds the subscription and renders nothing.

  // The INTERACTIVE half of the same promise. A follow-up typed into a chat
  // creates no sys:schedule job and no schedule event, so neither wiring above
  // fires — the Tasks page and the sidebar sat on stale unread until their next
  // slow poll (Akshil, 2026-08-19). The chat stamps CHAT_ACTIVITY_KEY in
  // localStorage when a turn starts or ends (apps/claude ClaudeChat
  // `stampChatActivity`); every OTHER window of this app receives the
  // `storage` event and pokes the shared store here (which forwards to the
  // mounted Tasks page's own reload). The writing window hears the turn through
  // the chat controller's own `announceTasksChanged` instead — `storage` never
  // fires in the writer.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => pokeOnChatActivity(e.key);
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // The third producer: an APP that just created a task (the Home hero's
  // new-app composer). It sits below shell and cannot reach pokeTasks, so it
  // announces on the window (platform/lib/tasksChanged.ts) and this is where
  // the announcement becomes the poke.
  useEffect(() => {
    window.addEventListener(TASKS_CHANGED_EVENT, pokeTasks);
    return () => window.removeEventListener(TASKS_CHANGED_EVENT, pokeTasks);
  }, []);

  // THE OTHER DIRECTION — a row that LEFT, and the composer still holding its
  // words — IS NO LONGER WIRED HERE (design "one record", §3).
  //
  // This used to hear `onGone`, re-read the whole drafts store to find out which
  // of those keys had really lost a record, and mark each one spent so every
  // composer mounted on it emptied itself. Three things were wrong with it and
  // all three are gone with the mechanism: `gone` says "this key is not a row",
  // not "this draft was deleted", so it needed a verifying GET; that GET was one
  // per announcement, which a server re-announcing one key turned into hundreds
  // of `/api/drafts` a second on a real machine; and "spent" was a client-side
  // belief that a second tab could not see.
  //
  // The server now pushes `drafts: {changed: [{key, version}], gone: [key]}` on
  // the same change answer (contract §3), and the two editors that can be open
  // on a draft — the chat composer and the New task card — subscribe for their
  // OWN key (`tasksPulse.onDraftChange`). Nothing has to be looked up, nothing
  // has to be coalesced, and the other window hears it too.

  // Keep <html data-theme> in step with the appearance preference for the
  // page's lifetime (SPEC §30): another window's override, and — while the
  // setting is System — the OS flipping mid-session, including macOS's
  // automatic sunset switch. Mounted in embed too: every pane's embed shell is
  // its own document and has to repaint with the rest. The FIRST application
  // already happened in index.html's pre-paint bootstrap, so this can never
  // cause a flash, and it only ever writes an attribute — no re-render reaches
  // a live iframe.
  useThemeSync();
  useThemePresetSync();

  // The app's ONE instant tooltip (platform/lib/hints.ts). Installed here
  // because it is a document-level listener set rather than anything React
  // renders: every `data-hint` on the page is served by the same panel, and the
  // installer is idempotent so a re-render or a second caller cannot double it.
  useEffect(() => {
    installHints();
  }, []);

  // Adopt files copied in the native file manager (SPEC §3). Returning to the
  // app is the only moment the system clipboard can have changed from the
  // user's point of view, and useRefreshOnReturn already coalesces the doubled
  // focus/visibilitychange pair. It deliberately skips mount, so the app's
  // first read is the effect below — otherwise a copy made in Finder *before*
  // the window opened would never be seen.
  useRefreshOnReturn(() => {
    if (!IS_PREVIEW) void reconcileOsClipboard();
  });
  useEffect(() => {
    if (!IS_PREVIEW) void reconcileOsClipboard();
  }, []);

  // The keyboard cheat sheet. Owned by App, not Listing: it documents the whole
  // shell (breadcrumb, history, view chords), so it has to open from any route.
  // It has no key of its own any more — ⌘K is the in-app search's (SPEC §57;
  // owner, 2026-12-02: "shortcut cheatsheet will lose its cmd + k and will be
  // mentioned in settings preferences"): the Settings menu's Help › Keyboard
  // shortcuts opens it (`openShortcutsSheet`), in this document.
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useEffect(() => {
    const onOpen = () => setShortcutsOpen(true);
    window.addEventListener(SHORTCUTS_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(SHORTCUTS_OPEN_EVENT, onOpen);
  }, []);

  // THE IN-APP SEARCH IN A PLAIN WINDOW (SPEC §57): the top shell document of a
  // window that is no workspace host (a host draws its own, WorkspaceHost, and
  // its frames hand the key to it) — not an embed or a pane inside a page,
  // which could only cover itself. The stored shortcut (⌘K) toggles it; it
  // does not open over a modal or an overlay.
  const searchHere = !wsHost && !NO_SHELL_CHROME && isTopWindow();
  useEffect(() => {
    if (!searchHere) return;
    followSearchHotkey();
    return installSearchKey((chord, blocked, from) => {
      // The setup wizard owns the window (its tree draws no search): the key is not ours, nor consumed.
      if (location.pathname === ONBOARDING_PATH) return false;
      if (!chordMatches(chord, searchHotkey())) return false;
      if (isSearchOpen()) {
        closeSearch();
        return true;
      }
      if (blocked) return false;
      openSearch(from);
      return true;
    });
  }, [searchHere]);

  // Bare "/" focuses the Claude chat — the one on screen, or the side pane a
  // file/folder view opens for it (lib/chat-focus). Any route.
  // CAPTURE phase: the explorer's type-to-search listens on the same document
  // and registers first (child effects run first), so it must see this one's
  // `preventDefault` to know the slash was taken (useListingSelection).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => void handleSlashKey(e);
    document.addEventListener("keydown", onKey, { capture: true });
    return () => document.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  // The FRONT DOOR — "/" lands on Home. Render-time write is safe — it changes pathname, so the
  // re-render (via fused:urlchange) derives the real route. (Legacy
  // /view/_home, /view/_account, and the whole /view//embed namespaces are
  // rewritten at boot by router.ts.)
  if (location.pathname === "/") {
    // A host keeps its query and entry state: `_tabs`, `_right` and the tab
    // ids Back matches on ride on this URL.
    if (wsHost) history.replaceState(history.state, "", "/home" + location.search);
    else history.replaceState(null, "", "/home");
  }
  // A NEW TAB'S PAGE is only ever a workspace tab's (SPEC §56 WS-44): anywhere
  // else — a copied address, the flag switched off — it is Home. A host may
  // sit on it (it mirrors its active tab) and keeps its query and state.
  if (location.pathname === "/new-tab" && !wsHost && WS_ROLE !== "tab") {
    history.replaceState(null, "", "/home");
  }
  // The server runs no bots on Windows, but the Bots page still opens there for
  // the experts (task sessions, not bots: docs/experts.md; the page
  // leaves its `/api/bots*` parts out, apps/bots `useBotsMissing`). So a
  // bookmarked /bots URL goes Home only once the experts flag is KNOWN off
  // — not on the first render, before the prefs read has answered.
  const botsOn = botsAvailable(config);
  const expertsKnown = useExpertsFlagKnown();
  const botsPageOn = botsOn || expertsKnown !== false;
  const terminalOn = terminalAvailable(config);
  // Not in a host: the frame showing the page rewrites itself, and the mirror
  // follows (a rewrite here would drop `_tabs`). Nor in a workspace TAB (SPEC
  // §56 WS-50): the host puts a tab that lands on a page another tab shows
  // back where it stood (WS-46) — Home is always one — so the rewrite would
  // run again on every return, for ever. The tab keeps its `/bots` address
  // and says it is unrecognized here; the reader closes it.
  if (!wsHost && WS_ROLE !== "tab" && !botsPageOn && isBotsPath(location.pathname)) {
    history.replaceState(null, "", "/home");
  }
  // A fresh install's first load lands on the setup wizard instead (its own
  // route, shell/onboarding). Once per page load and only from the front
  // door: a deep link (a bookmark, an app URL from the CLI) is honoured, and
  // leaving the wizard must not bounce back in. Same render-time rewrite as
  // "/" above; the flag the rule reads is the server's, so a completed or
  // dismissed wizard stays gone across ports and browsers. The URL names the
  // first step still to do (progress.ts onboardingUrl).
  if (
    !NO_SHELL_CHROME &&
    !autoShowDecided &&
    location.pathname === "/home" &&
    shouldAutoShow(config)
  ) {
    history.replaceState(null, "", onboardingUrl(config.onboarding));
  }
  autoShowDecided = true;
  // The AI Models page names each of its five tabs in the path now, and the
  // default is a name like the rest rather than the absence of one — so the
  // bare prefix redirects to it (same render-time rewrite as "/" above). The
  // QUERY is carried: `/ai-models?model=…` is how a link selects a model, and
  // dropping it here would land the playground on its fallback pick.
  if (!wsHost && location.pathname === AI_MODELS_PREFIX) {
    history.replaceState(
      null,
      "",
      AI_MODELS_PREFIX + "/" + DEFAULT_TAB + location.search,
    );
  }
  // (The app page's tab is a query param, `?_tab=` — current-apps-lib — and
  // the default is its absence, so that page needs no rewrite here.)

  const pathname = location.pathname;
  // The wizard taking the window closes a search left up, so it never surfaces unasked when the wizard ends.
  useEffect(() => {
    if (pathname === ONBOARDING_PATH) closeSearch();
  }, [pathname]);
  // Via the router's predicate, not a second copy of the two spellings: a pane's
  // Listing asks the SAME question of its host document (IS_PANEL_PANE), and one
  // route must not be spelled in two places.
  const isPanel = isPanelPath(pathname);
  const isTabs =
    pathname === "/explorer/view/_tab" || pathname === "/explorer/embed/_tab";
  const isPrefs = pathname === "/preferences";
  const isTemplates = pathname === "/templates";
  // Where a `fused-render://open?url=` / `open?git=` deep link lands
  // (shell/InstallLinkPage.tsx): the download is the whole window, then the
  // page hard-loads the saved file's install page. Chrome-free settings
  // pattern; the link's payload is a query param of its own.
  const isInstallLink = pathname === "/install";
  // Scheduled Claude messages (shell/Scheduled.tsx) — chrome-free settings
  // pattern.
  const isTasks = pathname === "/tasks";
  // Claude Code's own configuration (shell/ClaudeConfig.tsx) — chrome-free
  // settings pattern; the tab is a query param of its own.
  const isClaudeConfig = pathname === "/claude-config";
  // Skills (shell/Skills.tsx) — what the coding CLIs read; same chrome-free
  // settings pattern. `?skill=` / `?new=1` are the page's own params.
  const isSkills = pathname === "/skills";
  // Every process on the machine, live (shell/monitor/MonitorPage.tsx) —
  // the System chip's "Open Monitor". BEHIND THE FLAG (monitor-flag.ts,
  // `monitor_enabled`, default off): off, the chip is not rendered and the
  // route shows a one-line notice pointing at Preferences instead of the page.
  // The route stays a sentinel either way — the flag is read async (`null`
  // until the one prefs read lands), and a path that flipped from "file view"
  // to "monitor" when the pref landed would flash a stat of ~/monitor first.
  const monitorOn = useMonitorFeature();
  const isMonitor = pathname === "/monitor";
  // The Community (apps/marketplace) — a PREFIX: Discover at the bare path,
  // `/installed` and `/app/<slug>` beneath it. Always on (it was behind the
  // `marketplace_enabled` switch until 2026-10-29). The bare path is spelled
  // as its own equality literal: tests/test_shell_routes.py scrapes those
  // literals from this file and GETs each from the server.
  const isMarketplace = pathname === "/marketplace" || pathname.startsWith("/marketplace/");
  // The AI Models page (apps/ai_models/) — a PREFIX, not one path: its five
  // tabs are sub-paths beneath it (`/ai-models/local`, …), and the bare prefix
  // has already been rewritten to the default tab above. Asked through the
  // app's own predicate so the route is not spelled twice — the same reason
  // `isPanelPath` lives in the platform router.
  const isAiModels = isAiModelsPath(pathname);
  // Apps hub = the app home: all detected apps with search + tag filters.
  const isApps = pathname === "/apps";
  // File-explorer homepage: the recents/sessions/repos launcher.
  const isExplorerHome = pathname === "/explorer";
  // A workspace tab's new-tab page (shell/workspace/NewTab, WS-44).
  const isNewTab = pathname === "/new-tab";
  // A browser tab's page (shell/workspace/browser, SPEC §58): a web page in a
  // native view over its slot; outside a window that has them, a notice.
  const isBrowser = pathname === "/browser";
  // The app's front door: search hero + the three recency strips.
  const isHome = pathname === "/home";
  // A fresh page from either home starts on the default companion: drop the
  // remembered sidebar tab (lib/side-tab-store). Open/closed and width are global.
  // Not in a host: the Home that should clear it is the one in its frame.
  useEffect(() => {
    if (wsHost) return;
    if (isHome || isExplorerHome) setSideTab(null);
  }, [wsHost, isHome, isExplorerHome]);
  // Canvases: the listing plus the parameterized workspace route. The name is
  // constrained to the CLI's own canvas-name alphabet, so the match below is
  // also the validation.
  const isCanvases = pathname === "/canvases";
  // Bots: a PREFIX like AI Models — the selected bot and the Tasks / Apps /
  // Preferences pages are sub-paths (apps/bots/routes.ts), asked through the
  // app's own predicate so the route is spelled once. test_shell_routes.py
  // derives this page's paths from that module, as it does for AI Models.
  const isBots = isBotsPath(pathname) && botsPageOn;
  // `/canvases/<env>/<name>` (see canvasNameFromPath): the old one-segment
  // `/canvases/<name>` matches nothing and falls to the "Unrecognized URL"
  // branch below, deliberately unredirected.
  const canvasWorkspace = canvasNameFromPath(pathname);
  // `/apps/<tag>/<name>` used to resolve HERE, to the app folder under the
  // workspace (a pure fused_dir codec) or — for the virtual "linked" tag, whose
  // folders live anywhere on disk — through GET /api/apps/linked-path, one async
  // hop the route had to hold a blank frame for. Both are gone with the route:
  // an app folder is an ordinary fs path, which /explorer/view/<path> already
  // carries with no lookup at all. That two-level shape still falls through to
  // the "Unrecognized URL" branch below, deliberately unredirected.
  //
  // Everything under the hub is the app PAGE (D488, shell/AppPage.tsx):
  // `/apps/<folder path>?_tab=<tab>` is one app folder — anywhere on disk the
  // Current apps desk can name — as a place: the app running in an Overview
  // tab, its tasks in a Tasks tab, its files in a Files tab.
  // Asked through the lib's own codec, which is also the validation (no `.`
  // or `..` segment, a rooted folder). A stale `/apps/<tag>/<name>` builder
  // link decodes as a folder that is not there and lands on the page's
  // "missing" banner.
  const appPagePath = appPathFromPath(pathname);
  const isSentinel =
    isPanel ||
    isTabs ||
    isPrefs ||
    isTemplates ||
    isInstallLink ||
    isTasks ||
    isClaudeConfig ||
    isSkills ||
    isMonitor ||
    isMarketplace ||
    isAiModels ||
    isApps ||
    appPagePath !== null ||
    isExplorerHome ||
    isNewTab ||
    isBrowser ||
    isHome ||
    isCanvases ||
    isBots ||
    canvasWorkspace !== null;
  const fsPath = isSentinel ? null : fsPathFromLocation();
  // An `s3://bucket/key` LOCATION (platform/lib/remote.ts) decodes through
  // the same codec but is no filesystem path: it mounts RemoteView, never
  // StatView or the install pages below (a key ending `.fused` is an S3
  // object, not an app file to install), and nothing local gets it as a cwd.
  const remoteLocation = fsPath && isRemoteLocation(fsPath) ? fsPath : null;
  const localFsPath = remoteLocation ? null : fsPath;
  // Not behind the Marketplace flag: the install page is the one `.fused`
  // view there is (see isFusedInstallView); the flag gates the store's entry
  // points only.
  const fusedNamed = localFsPath && isFusedInstallView(localFsPath) ? localFsPath : null;
  const botNamed = localFsPath && isBotFileInstallView(localFsPath) ? localFsPath : null;
  const expertNamed = localFsPath && isExpertFileInstallView(localFsPath) ? localFsPath : null;
  const installNamed = !!(fusedNamed || botNamed || expertNamed);
  const installVerdictNow = installVerdict(navHintIsDir(), useStatIsDir(localFsPath, installNamed));
  const installPending = installNamed && installVerdictNow === "pending";
  const fusedFile = installVerdictNow === "install" ? fusedNamed : null;
  const botFile = installVerdictNow === "install" ? botNamed : null;
  const expertFile = installVerdictNow === "install" ? expertNamed : null;
  // A resolved fsPath mounts StatView below, which owns the title itself.
  // A host's title is the active tab's (WorkspaceHost), so App's is
  // `undefined` — "not mine to set" — or the two would trade it every render.
  useDocumentTitle(
    wsHost
      ? undefined
      : isPanel
      ? "Panel"
      : isTabs
        ? "Tabs"
        : isPrefs
          ? "Preferences"
          : isTemplates
            ? "Templates"
            : isInstallLink
              ? // The page names itself after the link once it has read it.
                undefined
            : isTasks
                ? "Tasks"
                : isClaudeConfig
                ? "Claude Code"
                : isSkills
                ? "Skills"
                : isMonitor
                ? "Monitor"
                : isMarketplace
                ? // The file page names itself (FusedFilePage) after its app.
                  pathname === "/marketplace/file"
                  ? undefined
                  : "Community"
                : isAiModels
                  ? "AI Models"
                  : isApps
                    ? "Apps"
                    : appPagePath
                      ? basename(appPagePath)
                      : isHome
                        ? "Home"
                        : isExplorerHome
                          ? "File Explorer"
                          : isNewTab
                          ? "New tab"
                          : isBrowser
                          ? // The page names itself after the web page (else
                            // its site, else "Browser"): it follows the view.
                            undefined
                          : isCanvases
                              ? "Workbench Canvases"
                              : isBots
                                ? "Bots"
                              : canvasWorkspace
                                ? `Canvas: ${canvasWorkspace.name} · ${ENV_NAMES[canvasWorkspace.env].label}`
                                : fsPath
                                  ? undefined
                                  : null,
  );

  // First-run onboarding tours: the registry picks the tour this route is
  // about, and it fires after paint so the route's own chrome is mounted
  // (maybeAutoStartTour no-ops in embed / if already seen). Keyed on
  // `pathname`, not mount-once: App never remounts, and every route change is
  // both a new tour to consider and a retry for one whose chrome wasn't up yet
  // (a first visit can land on the chrome-free "/"). The ref is the per-tour
  // version of the old single `tourPending` — it stops the retries for a tour
  // that has run, so a browser refusing the "seen" write can't restart it on
  // every navigation, while leaving the other tours still armed.
  //
  // Not on the setup wizard's route (shell/onboarding): two first-run moments
  // must not fire on top of each other. Keyed on pathname already, so the
  // tour for wherever the wizard lets go fires on that navigation.
  const firedTours = useRef<Set<string>>(new Set());
  useEffect(() => {
    // Not in a host either: the page a tour is about is in a frame, so the
    // sidebar-only steps would run and the whole tour be marked seen.
    if (NO_SHELL_CHROME || wsHost || pathname === ONBOARDING_PATH) return;
    const tour = autoStartTourFor(pathname);
    if (!tour || firedTours.current.has(tour.id)) return;
    // Retries IN PLACE, not only on the next route change: a tour can be held
    // back by content still loading (maybeAutoStartTour returns false while
    // home's apps strip is skeletons), and the user may just sit on the page.
    // Bounded so a browser refusing the "seen" write, or a page whose content
    // never settles, doesn't poll forever.
    let tries = 10;
    let id: ReturnType<typeof setTimeout>;
    const attempt = () => {
      if (maybeAutoStartTour(tour)) firedTours.current.add(tour.id);
      else if (--tries > 0) id = setTimeout(attempt, 600);
    };
    id = setTimeout(attempt, 600);
    return () => clearTimeout(id);
  }, [pathname, wsHost]);

  // Route fade (A5). Every route hard-remounts on the nav epoch, so a cross-fade
  // between old and new content is impossible — instead #content plays a short
  // fade-in (shell.css) so a navigation cut reads as intentional rather than as
  // a flicker. A CSS animation only replays on a NEWLY CREATED element, and the
  // `<div id="content">` wrappers below outlive an epoch change (only their
  // keyed child remounts), hence `key={epoch}` on each of them. StatView's own
  // #content needs no key: StatView is already keyed on epoch+fsPath.
  //
  // Deliberately keyed on the nav epoch and nothing else: an iframe writing view
  // params bumps useUrlVersion, which re-renders chrome without remounting, so
  // param changes never re-trigger the fade.
  let main;
  if (isPanel) {
    // No title row: a whole 48px bar that said only "Panel" (plus a ★) is
    // 48px of the grid the panes actually need. The ★ moved into each pane
    // bar's left edge (Panel.tsx) — it bookmarks the same `_layout` URL it
    // always did. Nothing portals into #topbar-mode-slot on this route: the
    // panes are /embed iframes, and an embed hides its own breadcrumb.
    main = (
      <div id="content" key={epoch}>
        <Panel key={epoch} config={config} />
      </div>
    );
  } else if (isTabs) {
    main = (
      <>
        <div id="breadcrumb">
          <StaticBreadcrumb label="Tabs" />
        </div>
        <div id="content" key={epoch}>
          <Tabs key={epoch} config={config} />
        </div>
      </>
    );
  } else if (isPrefs) {
    // Preferences (SPEC §20): a shell settings page — no topbar. Bookmark and
    // split actions are explorer concepts and never render outside it.
    main = (
      <div id="content" key={epoch}>
        <Suspense fallback={<PreferencesSkeleton />}>
          <Preferences key={epoch} />
        </Suspense>
      </div>
    );
  } else if (isTemplates) {
    // Templates management (TEMPLATE_MGMT_SPEC §3): shell settings page, no
    // topbar.
    main = (
      <div id="content" key={epoch}>
        <Suspense fallback={<RouteFallback />}>
          <Templates key={epoch} />
        </Suspense>
      </div>
    );
  } else if (isTasks) {
    // Scheduled Claude messages — the durable list plus the form that adds to
    // it. Keyed on `epoch` like its neighbours: the page has no URL-held view
    // state of its own, so a remount per navigation is just a fresh read.
    main = (
      <div id="content" key={epoch}>
        <Suspense fallback={<RouteFallback />}>
          <Scheduled key={epoch} scope={tasksScopeFromUrl()} seed={tasksSeedFromUrl()} />
        </Suspense>
      </div>
    );
  } else if (isClaudeConfig) {
    // Claude Config: config tabs, no topbar. The tab lives in the page's own
    // query param and is written with replaceState, so only a navigation to
    // /claude-config remounts it.
    main = (
      <div id="content" key={epoch}>
        <Suspense fallback={<RouteFallback />}>
          <ClaudeConfig key={epoch} />
        </Suspense>
      </div>
    );
  } else if (isSkills) {
    // Skills: list, skills.sh search, the editor and the Draft-with-Claude
    // flow, no topbar. All state lives in the page's own query params
    // (written with replaceState), so only a navigation remounts it.
    main = (
      <div id="content" key={epoch}>
        <Suspense fallback={<RouteFallback />}>
          <SkillsPage key={epoch} />
        </Suspense>
      </div>
    );
  } else if (isMonitor) {
    // Whole-machine process monitor — chrome-free like Mounts; keyed on epoch
    // so a re-navigation is a fresh read (its poll stops on unmount). Off
    // (monitor-flag.ts), nothing polls: the notice is the whole page.
    main = (
      <div id="content" key={epoch}>
        {monitorOn === null ? (
          <RouteFallback />
        ) : monitorOn ? (
          <Suspense fallback={<RouteFallback />}>
            <MonitorPage key={epoch} />
          </Suspense>
        ) : (
          <div className="monitor-off deploy-muted">
            The Monitor is off. Turn it on under{" "}
            <a
              href="/preferences?s=monitor"
              onClick={(e) => {
                if (takeNewTabClick(e, "/preferences?s=monitor")) return;
                e.preventDefault();
                navigateUrl("/preferences?s=monitor");
              }}
            >
              Preferences › Experimental flags
            </a>
            .
          </div>
        )}
      </div>
    );
  } else if (isMarketplace) {
    // The Community — chrome-free, the page owns its sticky header and
    // scroll. Not keyed on `epoch`, like AI Models: Discover, Installed and an
    // app's page are paths, and a hop between them must keep the header and
    // scroll container mounted. The page reads the path itself (including
    // `/marketplace/file`, a `.fused`'s install page by path, and an app's
    // page reached from a listing link, `?via=link`).
    main = (
      <div id="content">
        <Suspense fallback={<RouteFallback />}>
          <MarketplacePage />
        </Suspense>
      </div>
    );
  } else if (isCanvases) {
    // Canvases listing — same chrome-free settings pattern as Scheduled.
    main = (
      <div id="content" key={epoch}>
        <Suspense fallback={<RouteFallback />}>
          <Canvases key={epoch} />
        </Suspense>
      </div>
    );
  } else if (isBots) {
    // Bots — chrome-free like Canvases; the page owns its three columns.
    //
    // **Not keyed on `epoch`, like AI Models above and for the same reason.**
    // The selected bot and the page inside (Tasks, Apps, Preferences) are
    // PATHS (apps/bots/routes.ts), and a hop between two of them must not
    // remount: the page holds the status poll loop, the live-view socket and
    // Stage, framed apps and typed composer text. One branch, one mount, the
    // page reading the path itself (useBotsRoute). Arriving from any other
    // route still mounts it fresh. (The epoch key is also what used to hand
    // the Tasks page a new, empty iframe on every navigation — builds.ts.)
    main = (
      <div id="content">
        <Suspense fallback={<RouteFallback />}>
          <Bots />
        </Suspense>
      </div>
    );
  } else if (canvasWorkspace !== null) {
    // Canvas editor: the embedded workbench beside the Claude chat, under the
    // sync strip. Keyed on the canvas's identity, (env, name) (not epoch): the
    // page holds a live iframe and a token handshake, and its only same-route
    // churn is its own sync poll.
    main = (
      <div id="content">
        <Suspense fallback={<RouteFallback />}>
          <CanvasWorkspace
            key={`${canvasWorkspace.env}/${canvasWorkspace.name}`}
            env={canvasWorkspace.env}
            name={canvasWorkspace.name}
          />
        </Suspense>
      </div>
    );
  } else if (isAiModels) {
    // AI Models (apps/ai_models/) — five tabs in the cc-* page chrome, one
    // sub-path each. Reachable by URL even where the sidebar hides its entry
    // (no cache dir yet); the page states that case itself.
    //
    // **Not keyed on `epoch`, unlike every branch around it — and the tab being
    // a PATH now is exactly why that has to be said out loud.** Every other
    // path change in this dispatcher remounts; a hop between two of this page's
    // tabs must not. The walk they share is a filesystem crawl over every blob
    // in the Hugging Face cache (lib/useCacheScan.ts), and a remount would
    // re-run it and throw away whatever was typed into the Local tab's Hub
    // search (D426). One
    // branch, one mount, the page reading the path itself. Arriving from any
    // OTHER route still mounts it fresh: the branches differ in their children,
    // so React replaces the subtree regardless.
    main = (
      <div id="content">
        <div className="cc-page">
          <Suspense fallback={<RouteFallback />}>
            <AiModels />
          </Suspense>
        </div>
      </div>
    );
  } else if (isApps) {
    // Apps hub — the app home. No breadcrumb bar; the page owns its own
    // header. The shell sidebar renders beside it.
    //
    // Not keyed on `epoch` (same exception as AiModels above): the page's only
    // same-route navigation is its tag filter, which lives in the URL
    // (`?tag=`) so back/forward can undo it — and remounting would reload
    // every app-preview iframe just to switch a chip. The page subscribes to
    // the URL itself. Arriving from any other route still mounts it fresh.
    main = (
      <div id="content">
        <Suspense fallback={<RouteFallback />}>
          <Apps config={config} />
        </Suspense>
      </div>
    );
  } else if (appPagePath !== null) {
    // The app page (D488): the app live in an Overview frame, its tasks in a
    // Tasks tab. Keyed on the SLUG, not the epoch (the CanvasWorkspace
    // exception): the tab is a path segment, so switching it is a navigation,
    // and a remount would reload the running app to change tabs. A different slug
    // still mounts fresh.
    main = (
      <div id="content">
        <Suspense fallback={<RouteFallback />}>
          <AppPage key={appPagePath} dir={appPagePath} config={config} />
        </Suspense>
      </div>
    );
  } else if (isHome) {
    // The front door: search hero + Fused Apps / Claude Sessions / Recent
    // files strips (shell/Home.tsx).
    main = (
      <div id="content" key={epoch}>
        <Home key={epoch} config={config} />
      </div>
    );
  } else if (isExplorerHome) {
    // File-explorer homepage: the recents/sessions/repos launcher (FilesHome).
    main = (
      <div id="content" key={epoch}>
        <FilesHome key={epoch} config={config} />
      </div>
    );
  } else if (isNewTab) {
    // A workspace tab's new-tab page: its search, recents and open tabs.
    main = (
      <div id="content" key={epoch}>
        <NewTab key={epoch} config={config} />
      </div>
    );
  } else if (isBrowser) {
    // A browser tab's page: its own bar and the slot a web view covers. Not
    // keyed on `epoch`: its address follows the view (a replace per page),
    // and a Back over it moves the view, never remounts it (the view would
    // reload).
    main = (
      <Suspense fallback={<RouteFallback />}>
        <BrowserPage />
      </Suspense>
    );
  } else if (isInstallLink) {
    // A deep link's download page — keyed on epoch so a re-navigation with
    // another link is a fresh page (the link is read once on mount). Before
    // the `!fsPath` branch: `/install` is a sentinel, so its fsPath is null.
    main = <InstallLinkPage key={epoch} />;
  } else if (!fsPath) {
    main = (
      <>
        <div id="breadcrumb" />
        <div id="content" key={epoch}>
          <div className="status-message error">
            Unrecognized URL: {pathname}
          </div>
        </div>
      </>
    );
  } else if (remoteLocation && isRemoteHome(remoteLocation)) {
    // The bare `s3://`: no bucket to stat, the S3 home (every index the
    // account has) in its place.
    main = <S3Home key={epoch} home={config.home} />;
  } else if (remoteLocation) {
    main = (
      <RemoteView
        key={epoch + ":" + remoteLocation}
        location={remoteLocation}
        home={config.home}
      />
    );
  } else if (installPending) {
    main = <RouteFallback />;
  } else if (fusedFile) {
    main = <FusedFileView key={epoch + ":" + fusedFile} fsPath={fusedFile} />;
  } else if (botFile) {
    main = <BotFileView key={epoch + ":" + botFile} fsPath={botFile} />;
  } else if (expertFile) {
    main = <ExpertFileView key={epoch + ":" + expertFile} fsPath={expertFile} />;
  } else {
    main = (
      <StatView
        key={epoch + ":" + fsPath}
        fsPath={fsPath}
        epoch={epoch}
        home={config.home}
      />
    );
  }

  // ONE sidebar for every route (it replaced the per-context pair: the
  // explorer's on fs routes, the shell app-switcher elsewhere). The shell no
  // longer picks — GlobalSidebar carries nav, recents, bookmarks and the
  // bottom Preferences menu itself.
  const sidebar = <GlobalSidebar config={config} />;

  // The setup wizard (shell/onboarding) is the whole window: no sidebar, no
  // status bar, no docks — a pre-app surface, which is why it is not one more
  // `main` branch above. Keyed on the epoch like every route, so every
  // reopen mounts it fresh and works out its step again (nav.ts openingStep).
  if (pathname === ONBOARDING_PATH && !IS_EMBED) {
    return (
      <div id="app">
        <OnboardingWizard key={epoch} config={config} />
        <NotificationHost />
        {/* This whole branch already requires `!IS_EMBED` (the `if` above),
            so this is never reachable under IS_EMBED today — but the guard
            is spelled out explicitly anyway (finding #1, code review):
            `UpdateNotifier`'s own header comment claims it runs "behind the
            same !IS_EMBED guard as its siblings" everywhere it is mounted,
            and leaving this instance implicit made that claim false at the
            OTHER mount site below, which had no guard at all. Both sites now
            say it the same way so the comment stays true regardless of how
            this branch's own condition might change later. */}
        {!NO_SHELL_CHROME && <UpdateNotifier />}
        {!NO_SHELL_CHROME && <RestartOverlay />}
        {/* The sheet's event is App-wide (the listener above runs here too),
            so the sheet must be renderable here — or the flag flips with
            nothing shown and the sheet pops open on whatever page the wizard
            lets go to. */}
        {shortcutsOpen && (
          <ShortcutsOverlay onClose={() => setShortcutsOpen(false)} />
        )}
      </div>
    );
  }

  return (
    <div id="app">
      <TaskStatusNotifier />
      <TeardownNotifier />
      <ModelConflictNotifier />
      {!NO_SHELL_CHROME && sidebar}
      <div id="main">
        {/* THE SHELL'S FALLBACK RAIL (shell/claude-rail FallbackRail): the
            favourites' rail on a page that draws no Claude rail of its own.
            The two wrappers are `display: contents` — the page laid out as
            ever — until it stands, when they become the page's column and
            the rail beside it (claude-rail.css). Always in the tree, so the
            rail coming and going never remounts the page. */}
        {wsHost ? (
          // UNKEYED: a Back across the host's own tab entries bumps the epoch,
          // and a remount here would reload every tab. It reconciles in place.
          <WorkspaceHost config={config} onPagePath={hostPagePath} />
        ) : (
          <div className="shell-main-row">
            <div className="shell-main-col">{main}</div>
            {!NO_SHELL_CHROME && <FallbackRail />}
          </div>
        )}
        {/* Three sections, not three surfaces: ModelsDock is the shell's
            wrapper around Models' own chip (it speaks apps/ai_models/lib's
            shared runtime poll, which platform may not import). ActivityDock
            is the shell's wrapper around the platform activity card (it
            fills that card's queue/engines slots), handed in from here
            rather than imported there because it speaks explorerUrl
            (shell/schedule-lib) and platform/lib/api's engine poll — the
            latter platform already owns, but it is grouped with the queue
            poll in one shell composer rather than split across a shell file
            and a platform file for one poll (`shell/ActivityDock.tsx`'s own
            header has the fuller argument). RepoUpdatesDock is its own
            sibling section (SPEC §36), handed in the same way and for the
            same reason: it speaks explorer/lib's staged-Claude-ask store.
            Inside `#main` (D563, not NotificationHost's fixed column) and
            behind the same `!IS_EMBED` guard as the sidebar, so a pane in
            panel/tab mode does not grow its own bar. */}
        {/* TerminalDrawer stays outside `!IS_EMBED` guardless of the chip
            below it for one reason only — it is the sibling of `.status-bar`
            (not `.dl-panel`) that reserves height above it, so it has to sit
            here, before the bar, whenever the bar itself is present; the
            `!IS_EMBED` check the bar sits behind already keeps the whole
            group out of an embedded pane. `fsPath` (already computed above,
            `fsPathFromLocation()`) is the terminal's cwd — the folder
            currently shown in the explorer, per PLAN's "How we'll know it
            works". */}
        {/* Not mounted where the server cannot run a terminal (Windows without
            pywinpty): `canRunInTerminal()` and `window._fusedOpenTerminal`
            both ride this mount, so every Run affordance and
            `fused.terminal.open/run` go away with it instead of failing. */}
        {!NO_SHELL_CHROME && terminalOn && <TerminalDrawer cwd={localFsPath} />}
        {/* Breakout cards: research-only side chats, shell-level so they
            outlive the page they were opened from. */}
        {!NO_SHELL_CHROME && <BreakoutCards />}
        {!NO_SHELL_CHROME && (
          <StatusBar
            terminalDock={terminalOn && <TerminalDock />}
            updates={<UpdatesDock version={config.version} hasUpdater={config.update != null} />}
            system={monitorOn === true && <SystemDock />}
            models={<ModelsDock />}
            /* D586/D662: every terminal job is re-routed from Activity to
               Notifications, and this is the one place both sections are in
               scope. Plain prop wiring on purpose — the alternative was a
               shared store, which would be a new subsystem for a list that
               one section already polls and the other only reads. */
            activity={
              <ActivityDock
                onTerminalJobs={setTerminalJobs}
                onJobPopup={setPopupJob}
              />
            }
            repoUpdates={
              <RepoUpdatesDock
                terminal={terminalJobs}
                onTerminalPatch={setTerminalJobs}
              />
            }
          />
        )}
      </div>
      <NotificationHost jobPopup={popupJob} onJobPopupGone={() => setPopupJob(null)} />
      {/* No status bar in an app's native window, so no RepoUpdatesDock: its
          repo's auto-sync failures (and pull popup) are drawn here instead. */}
      {IS_EMBED && IS_NATIVE_WINDOW && <NativeAppSyncNotices />}
      {/* The two self-update notifications (Download available / Restart
          ready), plus in-flight restart narration re-notifying the same card
          — SPEC-update-notifications.md's consolidation of what used to be 5
          separate surfaces (UpdateBadge, UpdateProgressCard, the restart
          dialog, ActivityDock's update row, RepoUpdatesDock) into "Activity =
          progress, Notifications = decisions". Headless — mounted beside
          `NotificationHost` (both draw through the same notify() store)
          rather than inside it, so `NotificationHost` stays a pure renderer
          of whatever's in the store. Behind `!IS_EMBED`, same as the sidebar
          and `StatusBar` above (finding #1, code review): this mount had NO
          guard at all before, so an app opened in an embedded pane raised
          its OWN copy of both decision notifications AND (via `notify()`'s
          pane->shell forwarding, `platform/lib/notifications.ts`) pushed a
          SECOND copy into the top shell's own panel — the exact double-popup
          this file's other `!IS_EMBED`-gated mounts already exist to avoid.
          `UpdateNotifier` only needs to run once, in the top document; the
          decision it raises already reaches every pane through the ordinary
          notify() store, so a pane mounting its own instance can only
          duplicate work, never add coverage. */}
      {!NO_SHELL_CHROME && <UpdateNotifier />}
      {!NO_SHELL_CHROME && <RestartOverlay />}
      {/* The open favourite's chat card, beside whichever page's Claude rail
          is up (shell/claude-rail FavouritePeek): mounted once here so a hop
          between pages never remounts it. */}
      {/* …one card per slot, with free pins on (owner, 2026-11-18; many pins
          2026-11-24): the favourite's window is its non-pin and one card per
          pin, and a pin's press hands the non-pin's card the pin — so pinning
          never remounts the chat the reader pinned. */}
      {!NO_SHELL_CHROME && <FavouritePeekSlots />}
      {/* The list's chat card, with free pins on (shell/claude-rail
          ListCardHost): the rail builds it, the shell draws it, so a pinned
          list task is never remounted by a page hop. */}
      {!NO_SHELL_CHROME && <ListCardHost />}
      {/* The Tasks card off the rail's Tasks door (shell/claude-rail
          TasksPeek): mounted once here for the same reason — its view,
          filters and scroll survive a hop (owner, 2026-11-07). */}
      {!NO_SHELL_CHROME && <TasksPeek />}
      {/* The +'s New task card (shell/claude-rail PlusCardHost): window A's
          too, drawn here so a hop keeps it — words, open chat and all
          (owner, 2026-11-09). */}
      {!NO_SHELL_CHROME && <PlusCardHost />}
      {/* The Bots card off the rail's Bots door (shell/claude-rail BotsPeek):
          window A's too, mounted once here for the same reason — its list's
          search and scroll survive a hop (owner, 2026-11-09). Not in a
          workspace host: its rail has no Bots door, and the card goes with
          the door (SPEC §56 WS-50). */}
      {!NO_SHELL_CHROME && !wsHost && <BotsPeek />}
      {/* The Git card off the rail's Git door (shell/claude-rail GitPeek):
          window A's too, mounted once here for the same reason (owner,
          2026-11-10: Git moved off the status bar onto the rail). */}
      {!NO_SHELL_CHROME && <GitPeek />}
      {/* The mode card off the rail's mode doors (shell/claude-rail ModePeek):
          window A's too, mounted once here for the same reason (owner,
          2026-11-20: a file's other modes as doors above Git). */}
      {!NO_SHELL_CHROME && <ModePeek />}
      {/* The collapsed left sidebar's hover cards (shell/left-rail LeftPeek;
          "Left sidebar preview", `left_rail_peek_enabled`, default off): mounted
          once here so a held card survives a hop, like the cards above. */}
      {!NO_SHELL_CHROME && <LeftPeek />}
      {/* The pinned bot's card (shell/claude-rail BotCardHost): window B's
          other card, mounted once here for the favourite's reason — a page's
          view switch remounts its rail, and a card that lived there
          flickered out and back (owner, 2026-11-08). */}
      {/* In an embed too: its rail draws pinned bots, whose rings would pin a
          card nothing drew (CodeRabbit on #2201). */}
      {/* NOT in a workspace frame (tabs): it has no rail — the host's is the
          one rail — yet it shares the window's pin marks (sessionStorage), so
          a bot pinned on the host's rail stood twice, once per document
          (owner, 2026-11-30: "pin bots in bottom give two window"). */}
      {WS_ROLE === null && <BotCardHostSlots />}
      {/* One dialog for every "Share" entry (card chip, card menu, app page,
          explorer kebab): the menu entries cannot own a dialog, so they post
          a request to platform/lib/share-app and this host renders it. */}
      <ShareAppHost />
      {/* Same shape for "Uninstall…" (card menu, Projects menu, bots menu):
          platform/lib/uninstall-app's store, one dialog here. */}
      <UninstallAppHost />
      {/* Same shape, for any file the Fused catalog can render rather than
          just a .fused app — platform/lib/share-file's openShareFile store. */}
      <ShareFileHost />
      {/* And for "Share with bot…" (the explorer's file menus):
          platform/lib/share-bot's openShareBot store. */}
      <ShareBotHost />
      {searchHere && (
        // A pick is this window's navigation: Home the front door, Bots and a
        // bot their pages (`row.url`).
        <InAppSearch home={config.home} onPick={(row) => void navigateUrl(row.url || "/")} />
      )}
      {shortcutsOpen && (
        <ShortcutsOverlay onClose={() => setShortcutsOpen(false)} />
      )}
    </div>
  );
}
