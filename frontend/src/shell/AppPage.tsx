// The app page — `/apps/<folder path>` (D488, widened 2026-08-26): one app
// folder — a workspace app under any shelf, or a linked app anywhere on disk —
// as a place rather than as a folder. Five tabs, named by the `_tab` query
// param (absent = overview; `?_tab=tasks`, `?_tab=files`, `?_tab=api`,
// `?_tab=doctor` — current-apps-lib):
//
//   Overview  the app itself, live in a frame — USE it here, the way the
//             explorer's file view runs an entry page (`/render?path=`, with no
//             `_preview` flag: this is a real open, and GET /render records it
//             as one, D301).
//   Tasks     the Tasks page (shell/Scheduled.tsx) scoped to this folder —
//             the same List / Board / Calendar, the same modal, a new task
//             prefilled with this app.
//   Files     the folder's files as a tree, each rendered in one of its own
//             templates (shell/AppFiles.tsx) — "what is in this app and what
//             does each piece look like", without leaving the page.
//   API       every .py in the folder as an endpoint, Swagger-style
//             (shell/AppApi.tsx): entrypoint, parameters as a form, Execute,
//             response — the api template's view, for the whole app at once.
//   App Doctor the share-readiness checklist (platform/ui/AppDoctorModal.tsx's
//             `AppDoctorPanel`) — used to be a header button opening a
//             dialog; it is a place on this page now, and the trigger carries
//             the header dot it used to.
//
// A VERSION PICKER (AppVersionPicker.tsx), not a sixth Git tab: this page used
// to frame the folder's `git` template as a Git tab, offered only inside a
// work tree. That is GONE (docs/app-page-version-dropdown-plan.html) — a
// dropdown beside the tab strip puts THREE tabs above (Overview/Files/API —
// Tasks is unaffected, it has no notion of a commit, and App Doctor always
// checks the live folder, see AppDoctorPanel) on a past commit of the app
// folder, via the same `_snapshot` shell URL param and extraction machinery
// (`fused_render/server/routers/git_snapshot.py`) the explorer's own snapshot
// preview already uses. `useAppPageSnapshot.ts` holds this page's own
// resolution of that param; every read below rewrites against it directly
// (`rewritePathAgainst`), never a shared singleton. This picker stays
// read-only and page-wide — it is not what the git column below is for.
//
// GIT lives in the right-hand pane, as the Claude pane's second tab (owner,
// 2026-11-25: one column with a Claude | Git strip, the explorer sidebar's
// own SideTabs — see useAppPagePaneTab.ts): the folder's `git` template, the
// WHOLE template with its ordinary write actions (stage, commit, branches,
// push/pull), beside the app rather than in place of it. It used to be a slim
// peek of its own (AppPageGitPeek.tsx) standing beside the Claude pane as a
// second column. This page is NOT read-only about git; it is read-only about
// the VERSION PICKER'S past commits, which is a different thing. There is
// still no Git tab in the PAGE'S strip above: that would take the app off the
// screen to reach the working tree.
//
// Opened from the sidebar's "Current apps" rows and NOWHERE ELSE (owner's
// brief): the hub's cards and the explorer keep opening the entry page as they
// always have. That is why this file adds no link to itself anywhere.
//
// Not the explorer. The explorer answers "what is in this folder"; this page
// answers "how is this app going" — the app, its work and its pieces side by
// side. The folder is one caption-click away for the operations (rename, move,
// new file) this page deliberately does not offer.
//
// Mounted per FOLDER, not per nav epoch (App.tsx): the Overview frame holds live
// app state, and a tab switch — a navigation, since the tab is in the path —
// must not reload it. The frame stays mounted behind the Tasks tab for the
// same reason (display:none, not unmount).
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  appIconUrl,
  getAppEntry,
  getAppIcon,
  statPath,
  type Config,
} from "@platform/lib/api";
import { useFavicon, useUrlVersion } from "@platform/lib/hooks";
import { isRasterIconUrl, useThemedIconSrc } from "@platform/lib/app-icon-src";
import { isOverlayOpen } from "@platform/lib/ui-overlay";
import { openInWorkspace, useWorkspacePlace } from "@platform/lib/workspace-bridge";
import { IS_WS_FRAME, WS_ROLE, confirmLeave, navigateUrl, replaceSearch, spaLinkProps, urlForFsPath, viewUrlForFsPath } from "@platform/lib/router";
import { snapshotFrameSrc } from "@platform/lib/snapshot-param";
import {
  AppWindow,
  Download,
  Files,
  FolderOpen,
  ListTodo,
  Loader2,
  Share2,
  Stethoscope,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";
import { exportAppFileOnly, openShareApp } from "@platform/lib/share-app";
import { useAppShareOffered } from "@platform/lib/share-app-flag";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { AppStar } from "@platform/ui/AppStar";
import IconPicker, { type IconPick } from "@platform/ui/IconPicker";
import { applyIconPick } from "@platform/lib/app-icon";
import { notify } from "@platform/lib/notifications";
import { CURRENT_APPS_CHANGED_EVENT } from "@platform/lib/tasksChanged";
import { AppDoctorPanel } from "@platform/ui/AppDoctorModal";
import { AppExpertsControl } from "./AppExpertsControl";
import { AppDoctorStatusDot } from "@platform/ui/AppDoctorStatusDot";
import { useAppDoctorChecks } from "@platform/ui/useAppDoctorChecks";
import { Button } from "@platform/shadcn/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@platform/shadcn/ui/tabs";
import { SkeletonLines } from "@platform/ui/Skeleton";
import { basename } from "@platform/lib/format";
import { opensElsewhere, tildePath } from "./tasks-lib";
import {
  APP_PAGE_TAB_PARAM,
  APP_PAGE_TABS,
  LEGACY_PROPOSALS_TAB,
  appPageTabFromSearch,
  appPageUrl,
  type AppPageTab,
} from "./current-apps-lib";
import Scheduled from "./Scheduled";
import AppFiles from "./AppFiles";
import AppApi from "./AppApi";
import AppVersionPicker from "./AppVersionPicker";
import { useAppVersionLabel } from "@platform/lib/appVersionLabel";
import SnapshotError from "./SnapshotError";
import { useAppPageSnapshot, type AppPageSnapshotState } from "./useAppPageSnapshot";
import { TaskPeekFrame } from "./TaskPeekFrame";
import { APP_PAGE_FIT_LABEL, useAppHeadFit, useAppTabbarFit } from "./app-page-fit";
import { useTaskPeekEnabled } from "./task-peek-flag";
import { CLAUDE_TAB, GIT_TAB, useAppPagePaneTab, type PaneTab } from "./useAppPagePaneTab";
import type { DirMode } from "@apps/explorer/lib/dir-mode";
import { SideCloseButton, SideTabs } from "@apps/explorer/SideChrome";
import { templateModeIcon } from "@apps/explorer/ModeSwitcher";
import { unavailableReason } from "@platform/lib/mode-visibility";
import { ClaudeMark } from "@platform/ui/ClaudeMark";
import { GIT_ICON } from "./nav-icons";
import { chatDoorOnApp, useAppPageClaudePane } from "./useAppPageClaudePane";
import { ClaudeRail, paneHomeHref } from "./claude-rail/ClaudeRail";
import { CHAT_PARAMS, placeRoot } from "./claude-rail/claude-rail-lib";
import { usePanePresence } from "@platform/lib/pane-presence";
import { ChatMount } from "@apps/claude";
import { peekSearch } from "./task-peek-store";
import {
  ownsApp,
  roleOf,
  useAppContrib,
  useLadder,
  type AppContribState,
  type CopyBlock,
  type LadderState,
} from "@platform/lib/contrib";
import type { HttpError } from "@platform/lib/api";
import { asksFirst, openRefusal, overviewGate } from "./contrib/open-gate";
import { SourceLine } from "./contrib/SourceLine";
import { SourcePanel } from "./contrib/SourcePanel";
import { BlockedNotice, BlockedStrip } from "./contrib/BlockedStrip";
import { CommunityLine, CommunityTab, communityBadge, communityLine } from "./contrib/CommunityTab";
import { authorOf } from "./contrib/words";
import { breakoutOpener } from "@platform/lib/breakouts";

// ---- the tabs, as ONE registry -----------------------------------------------
//
// Adding a tab: one string in APP_PAGE_TABS (current-apps-lib.ts, which is
// also the route) and one entry below. `Record<AppPageTab, …>` is what makes
// the second half compulsory. The strip and the panels are both mapped from
// this, so there is no JSX to touch.
//
// `keepMounted`: the panel stays in the tree behind the other tabs (hidden, not
// unmounted). The Overview needs it — the frame holds live app state and a tab
// switch must not reload it. Nothing else should want it: a hidden panel still
// polls and paints. `keepAfterVisit` is the narrower form — kept only once the
// user opened the tab — for the Community tab, whose actions watch a job.
type TabCtx = {
  slug: string;
  dir: string;
  entry: string | null;
  /** This page's OWN resolution of the URL's `_snapshot` sha, including the
   *  PENDING window a caller must refuse to render live content into (code
   *  review finding 4: the old shape returned null for "live" and "still
   *  resolving" alike, and a first paint of `/apps/<dir>?_snapshot=<sha>`
   *  read `null` as live and booted the live app before the resolve landed).
   *  Rewrite every read against `snapshot.snap`, never a shared singleton
   *  (code review finding 1, round 2: two apps in one repo share shas, and a
   *  singleton written by whichever view resolves last can hold another
   *  view's resolution by the time a caller reads it — there is no such
   *  singleton here at all, deliberately). */
  snapshot: AppPageSnapshotState;
  /** Opens the right-hand pane on its Git tab (useAppPagePaneTab.ts). Only
   *  the Doctor tab takes it, for its "Open in git" row. */
  openGit: () => void;
  /** The folder's GitHub contribution-loop state (platform/lib/contrib.ts
   *  `useAppContrib`) — read once by this page and handed to the Overview
   *  (its block strip and one-line pointer) and the Community tab. */
  contrib: AppContribState;
  /** The folder's ladder (§19.2 `useLadder`): whether the Community tab is
   *  offered for an own app, and its rungs. */
  ladder: LadderState;
  /** The folder is known to be a Marketplace copy (the ladder's `kind`, or
   *  the copy status): the frame waits for the copy's first status read. */
  marketplace: boolean;
  /** This tab is the one on screen (false for a kept, hidden panel). */
  active: boolean;
  /** The Community tab's address, and the click that goes there in place. */
  communityHref: string;
  openCommunity: (e: MouseEvent<HTMLAnchorElement>) => void;
};

type TabDef = {
  label: string;
  Icon: LucideIcon;
  keepMounted?: boolean;
  /** Mounted on the first visit, then kept (hidden) while the folder offers
   *  the tab — for a tab whose work outlives a tab switch. */
  keepAfterVisit?: boolean;
  render: (ctx: TabCtx) => ReactNode;
};

// The Overview's frame — the app itself, or the reason it cannot be shown.
// Out of TAB_DEFS so the Overview's render can stack the contribution card
// above it (see that entry's comment for the `snapshotFrameSrc` story).
function renderOverviewFrame({ slug, dir, entry, snapshot, active }: TabCtx): ReactNode {
  if (snapshot.pending) {
    // `error` (finding 1, second round): a transient resolve failure
    // stays `pending` forever — nothing re-runs the resolve on its own —
    // so this must not be an indefinite skeleton. `SnapshotError` gives
    // the user a real way out (retry, or back to Live) instead.
    if (snapshot.error) {
      return <SnapshotError onRetry={snapshot.retry} fix={snapshot.errorFix} />;
    }
    return <SkeletonLines rows={2} label="Loading app" />;
  }
  const entryPath = snapshot.snap ? snapshot.snap.entry ?? null : entry;
  // `snapshotFrameSrc` returns `null` exactly when `sha` is claimed but
  // `snap` is not yet resolved — a case the `snapshot.pending` return
  // above already rules out here. Checked explicitly rather than
  // asserted away with `as string` (code review finding 5, second
  // round): that cast was only ever correct BECAUSE of the early
  // `pending` return above it, and gave up the null contract
  // `snapshotFrameSrc` was extracted to enforce — a future edit that
  // moves or loosens that gate would silently produce `src="null"` on
  // the iframe instead of a type error surfacing the mistake.
  const frameSrc = entryPath
    ? snapshotFrameSrc({ snap: snapshot.snap, sha: snapshot.sha, path: entryPath })
    : null;
  return frameSrc ? (
    <div className="app-page-frame-wrap">
      <iframe
        // Keyed on the src: a snapshot -> Live switch mounts a NEW
        // element rather than navigating the old one in place.
        key={frameSrc}
        className="app-page-frame"
        src={frameSrc}
        title={`App: ${slug}`}
        // IN A WORKSPACE TAB the running app is what the window's panel chat
        // marks (SPEC §56 WS-55): the host reads this mark down through the
        // tab. Off a tab the page's own Claude pane finds this frame by its
        // class (`annotateTarget` below), so nothing changes there.
        // ONLY WHILE THE OVERVIEW IS THE SECTION SHOWN: the panel stays
        // mounted behind Tasks, Files and API (`keepMounted`), and a mark on
        // a hidden frame aimed the chat at pixels nobody could see (review,
        // PR #2616).
        data-fused-annotate-target={WS_ROLE === "tab" && active ? "" : undefined}
      />
    </div>
  ) : entryPath ? (
    // `entryPath` is set but `snapshotFrameSrc` still returned null — the
    // pending gate above should make this unreachable; fall back to the
    // loading state rather than an iframe with no src.
    <SkeletonLines rows={2} label="Loading app" />
  ) : (
    <p className="app-page-empty">
      This folder has no entry page yet.{" "}
      <a {...spaLinkProps(dir, { isDir: true })}>Open the folder</a> to see what is there.
    </p>
  );
}

/** The Overview's share of the loop (§19.4): the block strip, then the one
 *  line pointing at the Community tab. */
function OverviewContrib({ ctx }: { ctx: TabCtx }) {
  const c = ctx.contrib.data;
  const panel = c?.panel;
  const sentence = communityLine(ctx.contrib, ctx.ladder.data);
  const blocked = !!panel && (!!panel.block || !!panel.block_warn);
  if (!blocked && !sentence) return null;
  return (
    <div className="contrib-stack">
      {blocked && c && panel && (
        <BlockedStrip
          dir={ctx.dir}
          block={panel.block ?? null}
          warn={panel.block_warn ?? null}
          who={panel.who || authorOf(c.copy)}
          actions={c.actions ?? []}
          onChanged={() => void ctx.contrib.refresh()}
        />
      )}
      {sentence && <CommunityLine sentence={sentence} href={ctx.communityHref} onOpen={ctx.openCommunity} />}
    </div>
  );
}

const TAB_DEFS: Record<AppPageTab, TabDef> = {
  overview: {
    label: "Overview",
    Icon: AppWindow,
    keepMounted: true,
    // Routed through the shared `snapshotFrameSrc` (platform/lib/snapshot-param.ts,
    // the same helper Preview.tsx's own `_render` sentinel now uses) rather
    // than a hand-rolled src string — that hand-rolled version is what
    // findings 1 and 4 trace to: it rewrote `path` but never appended
    // `_snapshot`/`_snapshot_dir`/`_snapshot_app` (so the framed runtime had
    // no snapshot awareness of its own — `snapshotWritable()` saw
    // `snapshotSha === null` and left the write gate open for an absolute
    // live path), and it built a src unconditionally instead of refusing to
    // during the pending window (a bookmarked `?_snapshot=<sha>` booted the
    // LIVE app first, then swapped).
    //
    // `entryPath` is `snapshot.snap.entry` when resolved — the snapshot's OWN
    // entry page, already resolved by the server against the extracted tree
    // (finding 3) — not `entry` (the LIVE tree's) rewritten by directory
    // prefix alone, which gets the wrong FILENAME whenever the app's entry
    // was renamed since that commit.
    //
    // THE CONTRIBUTION LOOP lives in the Community tab (§19.4). The Overview
    // keeps two things of it above the frame, live only (a past version
    // picked in the version picker is not the copy those sentences are
    // about): the block strip — a copy whose release Fused soft-blocked does
    // not run here until the user says "Open anyway" in it (§18.7) — and one
    // line, "<sentence> · Community →", when there is something to say (a
    // needs-merge, waiting proposals, unpushed edits).
    //
    // The server's open gate (the entry probe's 423, see the page below) is
    // what keeps a soft-blocked release from running; this render adds the
    // hold for a known Marketplace copy (shell/contrib/open-gate.ts), so the
    // frame never mounts only to be torn down when the first status read
    // says the copy waits.
    render: (ctx) => {
      const gate = overviewGate(ctx.contrib, ctx.marketplace);
      return (
        <>
          {ctx.snapshot.sha === null && <OverviewContrib ctx={ctx} />}
          {gate === "ask" ? (
            <p className="app-page-empty">
              This app waits for your OK before it runs. Choose Open anyway above to use it.
            </p>
          ) : gate === "hold" ? (
            <SkeletonLines rows={2} label="Loading app" />
          ) : (
            renderOverviewFrame(ctx)
          )}
        </>
      );
    },
  },
  tasks: {
    label: "Tasks",
    Icon: ListTodo, // the sidebar's Tasks icon too (GlobalSidebar SCHEDULED_ICON)
    // `entry` is this page's ALREADY-RESOLVED entry page (the Overview frames
    // it), handed down so a new task opens on the app's page rather than the
    // folder — a prefill in a field the user can still edit, not a rewrite.
    // The filter stays on `dir`: the tab lists every task in the folder.
    render: ({ dir, entry }) => <Scheduled scope={{ project: dir, entry }} />,
  },
  files: {
    label: "Files",
    Icon: Files,
    // Not keepMounted: the selection is in the URL, so a return costs one walk
    // and one stat — cheaper than a hidden frame that keeps running.
    render: ({ dir, entry, snapshot }) => (
      <AppFiles dir={dir} entry={entry} snapshot={snapshot} />
    ),
  },
  api: {
    label: "API",
    Icon: Webhook,
    // Not keepMounted: the open row is in the URL (`?ep=`), and a return costs
    // one folder inspection — form values and responses are session scratch.
    render: ({ dir, snapshot }) => <AppApi dir={dir} snapshot={snapshot} />,
  },
  doctor: {
    label: "Doctor",
    Icon: Stethoscope,
    // Not keepMounted: the report is fetched fresh on every mount, so coming
    // back to the tab IS the re-run (the panel also offers one in place).
    // Ignores the version picker on purpose — see AppDoctorPanel.
    render: ({ dir, openGit }) => <AppDoctorPanel dir={dir} onOpenGit={openGit} />,
  },
  community: {
    label: "Community",
    Icon: Users,
    // The contribution loop (shell/contrib/CommunityTab.tsx, §19.4): the
    // ladder for an own app, the other side for a copy. Offered only for an
    // own app or a classified copy — see `offered` in the page below. Kept
    // mounted once visited: its actions (Publish, Accept, Propose…) watch a
    // server job from inside the tab, and an unmounted tab stops watching —
    // a switch away mid-action came back to no progress line and no outcome
    // sentence, so a failed Publish read as nothing happening. Never mounted
    // for a folder whose tab was not opened, so the page's reads stay as
    // they were for everyone who never looks at it.
    keepAfterVisit: true,
    render: ({ dir, slug, contrib, ladder, active }) => (
      <CommunityTab dir={dir} slug={slug} contrib={contrib} ladder={ladder} variant="page" hidden={!active} />
    ),
  },
};

// What the folder turned out to be. `undefined` = still asking.
type Resolved =
  | { kind: "missing" }
  | { kind: "error"; message: string }
  // Stage B (§18.5 open gate): the server answered the entry probe with 423
  // and the block's facts — a hard block stands, or (`level: "soft"`) a soft
  // block waits for the user's "Open anyway" before the app may run.
  | { kind: "blocked"; block: CopyBlock }
  | {
      kind: "app";
      entry: string | null;
    };

export default function AppPage({
  dir,
  config,
}: {
  /** The app folder, canonical forward-slash (current-apps-lib appPathFromPath). */
  dir: string;
  config: Config;
}) {
  const slug = useMemo(() => basename(dir) || dir, [dir]);
  const [resolved, setResolved] = useState<Resolved | undefined>(undefined);
  // Bumped after the user said "Open anyway" to a soft block: the entry probe
  // runs again, and this time the server lets the app through.
  const [resolveGen, setResolveGen] = useState(0);
  // The tab is the `_tab` query param, re-read on every URL event so
  // back/forward between the two tabs lands on the right one.
  const urlVersion = useUrlVersion();
  const urlTab = appPageTabFromSearch(location.search);

  // The GitHub contribution loop (platform/lib/contrib.ts): one read of this
  // folder's copy status, shared by the header's source line, the Overview's
  // block strip and line, and the Community tab. Nothing is fetched while
  // every contrib flag is off, so the page with the feature off is the page
  // it always was — except the ladder (§19.2), which answers whatever the
  // switches say: an app of the user's own always has its Community tab.
  const ladder = useLadder(dir);
  // A Marketplace copy (the ladder names its kind; the open gate's 423 says
  // so too) is read whatever the switches say: its block is enforced
  // whatever they say, and the page must know whether opening it asks first.
  const knownMarketplace = ladder.data?.kind === "marketplace" || resolved?.kind === "blocked";
  const contrib = useAppContrib(dir, { marketplace: knownMarketplace });
  const marketplace = knownMarketplace || contrib.data?.copy.kind === "marketplace";
  // The one conditional tab (§19.4): offered for an own app (the ladder says
  // `mine`) or a classified copy (`/api/contrib/app` answered). While either
  // first read is still out, a `?_tab=community` link keeps its tab (the
  // panel shows its own skeleton) rather than flashing the Overview; once
  // both answered, a folder with neither falls back to the default like any
  // unknown tab.
  const ladderAnswered = ladder.data !== null && ladder.data.reason !== "failed";
  // …or a role nobody knows yet with a reason to say (Sign in / Retry):
  // the tab carries that sentence and its door.
  const role = roleOf(ladder.data);
  const switchedOn = !!ladder.data?.flags && (ladder.data.flags.sources || ladder.data.flags.marketplace);
  const unknownSaid =
    switchedOn &&
    ((role.role === "unknown" && !!role.reason) ||
      (contrib.pendingRole?.role === "unknown" && !!contrib.pendingRole.reason));
  const communityOffered = (!!ladder.data?.ok && ownsApp(role.role)) || !!contrib.data || unknownSaid;
  const offered = (id: AppPageTab) =>
    id !== "community" ||
    communityOffered ||
    ((!contrib.settled || ladder.data === null) && urlTab === "community");
  const tab: AppPageTab = offered(urlTab) ? urlTab : APP_PAGE_TABS[0];
  // The tabs shown for this folder so far, for `keepAfterVisit`: written
  // during render (adding the tab on screen is idempotent), and started over
  // on a folder switch so app A's Community tab never stays behind app B.
  const visitedRef = useRef<{ dir: string; tabs: Set<AppPageTab> }>({ dir, tabs: new Set() });
  if (visitedRef.current.dir !== dir) visitedRef.current = { dir, tabs: new Set() };
  visitedRef.current.tabs.add(tab);
  const visited = visitedRef.current.tabs;
  const offeredRef = useRef(offered);
  offeredRef.current = offered;
  // The tab ACTUALLY shown (a `?_tab=community` this folder does not offer
  // shows the Overview) — what the arrow keys step from.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // Once answered, a `?_tab=community` this folder does not offer (a switch
  // from an app that had one, a stale link) is rewritten to the default
  // tab's address in place — so the URL, the strip and Back all agree on the
  // tab that is on screen.
  // REAL answers only (`answered`, a ladder read that reached the server): a
  // read that merely failed says nothing, and must not rewrite the address
  // the user typed.
  const dropCommunityTab = contrib.answered && ladderAnswered && urlTab === "community" && !communityOffered;
  useEffect(() => {
    if (!dropCommunityTab) return;
    replaceSearch(appPageUrl(dir, APP_PAGE_TABS[0], peekSearch(location.search, null)));
  }, [dropCommunityTab, dir]);
  // The old Proposals tab's address names the Community tab: rewritten in
  // place so the URL says what is on screen — unless this folder drops the
  // tab anyway (the rewrite above lands on the Overview instead).
  const legacyTab =
    !dropCommunityTab && new URLSearchParams(location.search).get(APP_PAGE_TAB_PARAM) === LEGACY_PROPOSALS_TAB;
  useEffect(() => {
    if (!legacyTab) return;
    replaceSearch(appPageUrl(dir, "community", location.search));
  }, [legacyTab, dir, urlVersion]);
  const badge = communityBadge(contrib, ladder.data);

  // This page's OWN resolution of the URL's `_snapshot` sha — extracted into
  // useAppPageSnapshot.ts, which has its own header comment for why this is
  // a hook and not a shared singleton. Passed straight through to every tab
  // (`snapshotFrameSrc`/`rewritePathAgainst` at each read site), including
  // the `pending` flag a tab must gate its own frame/fetch on rather than
  // treat as "live" (finding 4).
  const snapshot = useAppPageSnapshot(dir, urlVersion);

  // The app's optional icon.svg (`/api/apps/icon`; the same file the Projects
  // row draws) — the header's mark AND, through useFavicon, the tab icon while
  // this page is open. One state for both, and one refetch after a pick: the
  // POST answers `{path, replaced}` with no mtime, and the mtime is exactly
  // what busts the browser's image and (far more stubborn) favicon caches, so
  // an optimistic set would show the old glyph under a new URL-less src.
  const [iconHref, setIconHref] = useState<string | null>(null);
  // The generation token stands in for the effect's usual `live` flag: a pick
  // reloads outside any effect, and a bare boolean captured per-effect cannot
  // cancel THAT read when the folder changes under it. A stale response is one
  // whose token is no longer current, whoever asked for it — which is also
  // what keeps a fast switch between two apps from painting the first one's
  // icon over the second.
  const iconGenRef = useRef(0);
  const loadIcon = useCallback(() => {
    const gen = ++iconGenRef.current;
    getAppIcon(dir)
      .then((r) => {
        if (iconGenRef.current === gen) {
          setIconHref(r.icon ? appIconUrl(r.icon, r.mtime) : null);
        }
      })
      .catch(() => {
        if (iconGenRef.current === gen) setIconHref(null);
      });
  }, [dir]);
  useEffect(() => {
    setIconHref(null);
    loadIcon();
  }, [loadIcon]);
  // The icon can also be changed from the OTHER end of the same app — the
  // sidebar's Projects glyph, whose picker writes the same file while this
  // page is the one on screen. It pokes the desk on a successful write
  // (applyIconPick), so the poke is the signal to re-read: without this the
  // header's mark and the tab favicon both kept the old glyph until the next
  // navigation, and only a pick made HERE ever looked refreshed.
  useEffect(() => {
    window.addEventListener(CURRENT_APPS_CHANGED_EVENT, loadIcon);
    return () => window.removeEventListener(CURRENT_APPS_CHANGED_EVENT, loadIcon);
  }, [loadIcon]);
  // Both the header mark and the favicon draw the theme-resolved src: a
  // picker-written glyph names its colour, and neither an <img> nor a
  // <link rel="icon"> can read a token on its own (app-icon-src.ts).
  const iconSrc = useThemedIconSrc(iconHref);
  useFavicon(iconSrc);

  // ---- the header mark's icon picker -----------------------------------------
  // The same picker the sidebar's Projects row opens from its glyph (the emoji
  // + branded-lucide IconPicker), anchored to the mark that opened it, writing
  // the same `icon.svg` through the same shared rule (applyIconPick, which also
  // pokes the sidebar so that row's glyph changes with this one). Its own
  // toggle selector: both glyphs are on screen together, and a loose selector
  // means each leaves the other's picker open (IconPicker's own note).
  const [iconAnchor, setIconAnchor] = useState<{ top: number; left: number } | null>(
    null,
  );
  // The picker decides when it closes (a shuffle leaves it open), so this only
  // writes.
  const onPickIcon = async (pick: IconPick | null) => {
    try {
      await applyIconPick(dir, pick);
    } catch (e) {
      // Louder than the sidebar's silent swallow: this mark is a deliberate
      // click on a page-level action, and a header that simply doesn't change
      // reads as the page being broken rather than the write having failed.
      notify({
        title: "Could not change the icon: " + (e as Error).message,
        tone: "error",
        // Opt-in only (SPEC-quiet-notifications.md §2a) — this app's own
        // page already shows the icon that didn't change, so a suppression
        // check is meaningful here. A no-op today (this is always
        // tone:"error", which `isSuppressed` never suppresses), but it keeps
        // the two "raised on this app's own page" call sites the spec
        // named consistent with each other.
        source: dir,
      });
    }
    loadIcon();
  };

  useEffect(() => {
    let live = true;
    setResolved(undefined);
    (async () => {
      try {
        const st = await statPath(dir);
        if (!st.is_dir) {
          if (live) setResolved({ kind: "missing" });
          return;
        }
      } catch {
        // A stat that fails is a folder that is not there (404) or a server
        // that cannot say; either way there is no app to frame.
        if (live) setResolved({ kind: "missing" });
        return;
      }
      try {
        // The server's entry rule (D269/D301), asked at open time — the same
        // question every other surface asks, so this page can never disagree
        // with the card that pictures the app.
        const info = await getAppEntry(dir);
        if (live) setResolved({ kind: "app", entry: info.entry });
        // NOT a door for the desk (owner, 2026-10-21, #1830): opening an app
        // page does not put the app on the desk. An app the user took off
        // the sidebar (its cross) stays off when opened from a Recent, a
        // Bots link or a typed URL — the behaviour before the door-time
        // check existed. The task side peek is the one door (peek-preview.ts
        // `ensureAppFor`, archived tasks excluded); the explorer's "Open in
        // project" button stays the explicit way on.
      } catch (e) {
        if (!live) return;
        const blocked = openRefusal(e);
        if (blocked) setResolved({ kind: "blocked", block: blocked });
        else setResolved({ kind: "error", message: (e as HttpError).message });
      }
    })();
    return () => {
      live = false;
    };
  }, [dir, resolveGen]);

  // Left/Right step the tabs (owner, 2026-08-26), the sibling of the sidebar's
  // Up/Down over its rows (sidebarArrowNav.ts): together the two axes make the
  // app page steerable from the keyboard alone. Same ownership rule as there —
  // only when nothing in particular is focused (<body>) or focus is in the
  // sidebar, so a focused control, a text field, or the base-ui tab list's own
  // arrow handling keeps its keys. Ends stop, no wrap.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.isComposing || e.defaultPrevented) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (isOverlayOpen()) return;
      const el = document.activeElement as HTMLElement | null;
      // A text field keeps its caret keys — the sidebar holds one mid-rename
      // (BookmarksSection's RenameInput), so "in the sidebar" is not enough.
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.isContentEditable)
      )
        return;
      const onBody =
        !el || el === document.body || el === document.documentElement;
      const inSidebar = !!el && !!document.getElementById("sidebar")?.contains(el);
      if (!onBody && !inSidebar) return;
      // Every tab is always offered now (no more conditional Git tab to
      // skip), so this steps over the route's own static list directly.
      const cur = tabRef.current;
      const step = e.key === "ArrowRight" ? 1 : -1;
      let i = APP_PAGE_TABS.indexOf(cur) + step;
      // Skip a tab this folder does not offer (the Proposals tab, AppPage's
      // `offered`), so an arrow never lands on a tab that is not drawn.
      while (i >= 0 && i < APP_PAGE_TABS.length && !offeredRef.current(APP_PAGE_TABS[i])) i += step;
      e.preventDefault();
      if (i < 0 || i >= APP_PAGE_TABS.length) return;
      // The same address a click would take (`tabUrl`): `?peek=` stays behind
      // here too, or an arrow-key switch would carry a dead param to Overview
      // and re-open the panel on the way back (Bugbot, PR #1249).
      navigateUrl(appPageUrl(dir, APP_PAGE_TABS[i], peekSearch(location.search, null)));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [dir]);

  const pickTab = (e: MouseEvent<HTMLAnchorElement>, next: AppPageTab) => {
    if (opensElsewhere(e)) return;
    e.preventDefault();
    // The query rides along: it is the tab's own (`?view=` on Tasks), and a
    // switch away and back should find it as it was.
    if (next !== tab) navigateUrl(tabUrl(next));
  };
  // A tab's address. `?peek=` is the ONE param that does not ride along: it
  // names a panel only the Tasks tab can show, and a switch away is a close
  // (the tab unmounts its Scheduled, which is the peek's host). Carrying it to
  // Overview would only put a dead param on the URL and re-open the panel on
  // the way back — a Back that lands on Tasks with the peek up is the history
  // entry's job, not the link's.
  const tabUrl = (next: AppPageTab) => appPageUrl(dir, next, peekSearch(location.search, null));
  // THE SIDE PEEK, HOSTED BY THIS PAGE (2026-09-20 — the same panel `/tasks`
  // has, TaskPeekFrame.tsx): the frame is this WHOLE page, header and tab
  // strip included, so the panel runs the full height of the content area
  // exactly as it does there. Only the Tasks tab can open one, and only while
  // the feature is on; any other tab (and the flag's first null frames) leaves
  // the page bare.
  // THE HEADER AND THE TAB STRIP FOLD TO ICONS when the room runs out
  // (shell/app-page-fit.ts): measured, never a breakpoint. `data-fit` is how
  // many rungs have had to go; the stylesheet hides the words by it.
  const [headFit, headRef] = useAppHeadFit();
  const [tabbarFit, tabbarRef] = useAppTabbarFit();
  const peekOn = useTaskPeekEnabled();
  const peekable = peekOn === true && tab === "tasks";

  // ---- THE CLAUDE PANE AND ITS RAIL ------------------------------------------
  //
  // The canvas page's right pane, on this page (owner, 2026-11-01: "replicate
  // that same behaviour in explorer and app view — exact same behaviour"):
  // the chat on this app folder — the one the explorer's `_side=claude`
  // sidebar opens on the folder — beside the WHOLE page, header and tabs
  // included, so it stands whatever tab is up. Open by default; its Hide is
  // the pane header's close (SideChrome's SideCloseButton), its seam drags and
  // shuts past the floor, and while it is shut THE CLAUDE RAIL takes the edge
  // (shell/claude-rail): the way back in, a + that opens the New task card on
  // this app, and one ring per chat on this app in the List's order — the
  // same rail the canvas page and the explorer draw. Open/shut rides the URL
  // as `side=off`; the width is the explorer sidebar's shared one
  // (useAppPageClaudePane.ts has the argument for each).
  //
  // ONE COLUMN, TWO TABS (owner, 2026-11-25): the pane wears the explorer
  // sidebar's header — its close at the left, a Claude | Git strip at the
  // right (SideChrome's SideTabs) — and Git is the folder's `git` template in
  // the same column, not a second column beside it. useAppPagePaneTab.ts has
  // the tab state and the probe.
  const claudeSplitRef = useRef<HTMLDivElement | null>(null);
  const claude = useAppPageClaudePane(claudeSplitRef);
  // IN A WORKSPACE FRAME (D1514) the page draws no pane and no rail: Claude
  // lives in the window's right panel (specified by later clauses), and the
  // app takes the whole width. `claude.open` — the URL's `side` and the
  // shared flag — is left as the reader set it; only what is drawn reads
  // this. Stage 2's "open this chat on the right" hooks in here.
  const paneHere = !IS_WS_FRAME;
  // Held mounted through its exit so the pane slides like the left sidebar.
  const pane = usePanePresence(paneHere && claude.open);
  const paneTab = useAppPagePaneTab(dir, pane.mounted);
  // Leaving the Claude tab unmounts the chat, so words typed into it get the
  // composer's own leave guard first — the explorer's `setSide` asks the same.
  const switchTab = (next: PaneTab, go: () => void) => {
    if (!pane.mounted || paneTab.tab !== CLAUDE_TAB || next === CLAUDE_TAB) go();
    else void confirmLeave().then((ok) => ok && go());
  };
  // App Doctor's "Open in git" row and the rail's Git card: the pane, on Git.
  // IN A WORKSPACE TAB: this folder's Git view, a page mode on the left (the
  // host reads `_side=git` as `_mode=git`, §56 WS-25).
  const openGit = () =>
    IS_WS_FRAME
      ? void openInWorkspace(viewUrlForFsPath(dir, "?_side=git"))
      : switchTab(GIT_TAB, () => {
          paneTab.showTab(GIT_TAB);
          claude.show();
        });
  const gitShown = paneTab.tab === GIT_TAB;
  const gitAbsent =
    !paneTab.gitMode.pending && paneTab.gitMode.entry === null && !paneTab.gitMode.failed;
  // Each tab wears its template's own icon (the explorer strip's), and the
  // same mark drawn inline until the folder's stat has answered.
  const tabIcon = (m: DirMode, fallback: ReactNode): ReactNode => {
    const e = m.bound ?? m.entry;
    return e?.icon ? templateModeIcon(e) : fallback;
  };
  const paneTabs = [
    { mode: CLAUDE_TAB, icon: tabIcon(paneTab.claudeMode, <ClaudeMark />) },
    {
      mode: GIT_TAB,
      icon: tabIcon(paneTab.gitMode, GIT_ICON),
      pending: paneTab.gitMode.pending,
      ...(gitAbsent ? { disabledReason: unavailableReason(GIT_TAB) } : {}),
    },
  ];
  // A ring's door (ClaudeRail `onOpenChat`, the card's Open, the chat's own
  // Recent-list hops) is this app's explorer URL with the chat's session
  // (`taskHref`): ON THIS PAGE, that chat opens in THIS pane — the page is
  // the app, the pane is its Claude, and leaving for the explorer to see a
  // chat that belongs here would be the hop the canvas page's rail refuses
  // too. The session (and a queued entry's `queued`, a chosen backend) is
  // carried onto this page's URL — the chat reads its params there
  // (`paramsSource="url"`) — and the chat remounts on it (`claudeSeq`). A
  // door that is not a chat on this app (a draft's New task card, another
  // folder's chat) navigates as it says.
  const [claudeSeq, setClaudeSeq] = useState(0);
  // Answers whether the hop went (the leave guard may refuse): the favourite
  // card's Open closes its card only then (FavouritePeek, Bugbot on #2154).
  const openChatHere = (href: string): Promise<boolean> => {
    const door = chatDoorOnApp(href, dir);
    if (!door) return navigateUrl(href);
    return openChatDoor(door);
  };
  const openChatDoor = (door: { params: Record<string, string> }): Promise<boolean> => {
    // THE COMPOSER'S OWN LEAVE GUARD FIRST (platform/lib/router
    // `confirmLeave`, what `navigateUrl` asks): a remount is a leave for the
    // chat on screen, and words typed into it must not go without a word —
    // the explorer's ring press and the canvas page's both go through
    // `navigateUrl`, which asks.
    return confirmLeave().then((ok) => {
      if (!ok) return false;
      const next = new URL(location.href);
      // Every conversation param goes unless the door names it — `run`
      // included: the pane's home kept the streaming turn's `run` and booted
      // back into it (claude-rail-lib `CHAT_PARAMS`).
      for (const k of CHAT_PARAMS) {
        const v = door.params[k];
        if (v) next.searchParams.set(k, v);
        else next.searchParams.delete(k);
      }
      next.searchParams.delete("side");
      if (next.href !== location.href) replaceSearch(next.pathname + next.search + next.hash);
      setClaudeSeq((n) => n + 1);
      // A chat door shows the chat, whichever tab the pane was on.
      paneTab.showTab(CLAUDE_TAB);
      claude.show();
      return true;
    });
  };
  // THE RAIL'S + BESIDE THE OPEN PANE (ClaudeRail `onNewChat`): the pane's
  // home — the chat with no session, remounted behind the same leave guard;
  // already there, it stays as it is (the rail focuses its composer).
  const openPaneHome = () => {
    if (paneHomeHref(location.href) === null) {
      paneTab.showTab(CLAUDE_TAB);
      claude.show();
    } else openChatDoor({ params: {} });
  };
  // Where the rail stands (claude-rail-lib `RailPlace`): this app's folder.
  const railPlace = useMemo(() => ({ kind: "folder" as const, dir, word: "App" }), [dir]);
  // IN A WORKSPACE TAB the window's one rail stands instead (SPEC §56 WS-20):
  // this app says what its rail would show, as data.
  useWorkspacePlace(
    IS_WS_FRAME ? { place: railPlace, newTask: { target: dir, waiting: null, on: null }, fileModes: null } : null,
    // Over a folder listing its Files tab may mount: the app speaks.
    1,
  );

  // `home` is already forward-slash (getConfig folds it), matching `dir` and
  // the root, so the prefix test for "~/…" below compares like with like.
  const home = config.home;
  const entry = resolved?.kind === "app" ? resolved.entry : null;

  // App Doctor: the share-readiness checklist is the `doctor` tab. This copy
  // of the checks only colours the dot on that tab's trigger; the panel
  // fetches its own report when it mounts (platform/ui/AppDoctorModal). It
  // stands where the fused-API "Migrate" button stood, and subsumes it — a
  // stale `fused-api-version` tag is one row of the checklist now.
  // Fetched after first paint, never blocking it — see useAppDoctorChecks.
  const doctorChecks = useAppDoctorChecks(entry ? dir : null);

  // ---- share "at the selected version" --------------------------------------
  //
  // One Share button opens the unified sheet (ShareAppModal): the public link
  // and the `.fused` download as two cards. The picker only ever writes/reads
  // `_snapshot`; this is the one place that turns "which version is selected"
  // into "which folder the FILE card exports" — a resolved snapshot's OWN
  // extracted tree (`snap.dir`, never `snap.app_dir`: that is the LIVE folder
  // the sha resolved FROM, and exporting it would silently ship the live app
  // labelled as the picked commit) when one is picked, the live app folder
  // otherwise. The LINK card is live only — the shared canvas is named after
  // the app's id and always carries "the app", so publishing an old commit
  // under it would silently downgrade every link already sent — and the sheet
  // says so for a snapshot rather than hiding the route.
  //
  // Gated on `snapshot.pending`/`snapshot.error` (not just disabled — the
  // click handler also refuses) for the same reason every frame/fetch on this
  // page already gates on them (useAppPageSnapshot's own header comment): a
  // click that lands mid-resolve, before `snap.dir` exists, must not fall
  // through to exporting the LIVE folder while the picker still shows the
  // version being resolved — that is exactly the class of bug this branch
  // has already had several of.
  const versionLabel = useAppVersionLabel(dir, snapshot.sha);
  // BEHIND THE FLAG (share-app-flag.ts, default off): ON, the button is Share
  // and opens the sheet; OFF, it is the plain Export the header carried before
  // the sheet existed — the same `.fused` saved straight to Downloads, with a
  // toast saying where — and shows its own busy state, since there is no sheet
  // to narrate the save. Same version computation either way.
  const sharing = useAppShareOffered();
  const [exporting, setExporting] = useState(false);
  const shareDisabled = snapshot.pending || snapshot.error || exporting;
  const handleShare = async () => {
    if (shareDisabled) return;
    const isLive = snapshot.sha === null;
    const exportPath = snapshot.snap ? snapshot.snap.dir : dir;
    // The filename carries the version so an exported v7 sitting beside a
    // live export in Downloads is never ambiguous about which is which.
    const exportName = isLive ? slug : `${slug}-${versionLabel}`;
    const file = { path: exportPath, name: exportName };
    if (!sharing) {
      setExporting(true);
      try {
        await exportAppFileOnly(file);
      } finally {
        setExporting(false);
      }
      return;
    }
    openShareApp({ path: dir, name: slug }, {
      file,
      link: isLive,
      versionLabel,
    });
  };

  return (
    // The page-level split: the page (with the Tasks tab's own side peek
    // inside `.app-page-frame-slot`), then the right-hand pane or its rail.
    <div
      className={"app-page-split" + (claude.dragging ? " is-dragging" : "")}
      ref={claudeSplitRef}
    >
      <div
        // Everything but the right-hand pane.
        className="app-page-left"
      >
      <div className="app-page-frame-slot">
        <TaskPeekFrame peekable={peekable}>
          <div className="app-page">
          <header className="app-page-head" ref={headRef} data-fit={headFit}>
            <div className="app-page-title">
              {/* The app's mark, and the way to change it: a click opens the same
                  icon picker the sidebar's Projects row does (below). The app's
                  own icon.svg drawn as is — the author's colours, no tint — or
                  the generic star when it has none, which is also the affordance
                  for an app that has never had an icon. */}
              <button
                type="button"
                className="app-page-icon app-page-icon-toggle"
                title="Change icon"
                aria-label="Change icon"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setIconAnchor((cur) =>
                    cur ? null : { top: rect.top, left: rect.left },
                  );
                }}
              >
                {iconSrc ? (
                  // An icon.png is clipped to the button's own rounded square
                  // (`is-raster`, app-page.css); an svg keeps its own plate.
                  <img
                    className={isRasterIconUrl(iconHref) ? "is-raster" : undefined}
                    src={iconSrc}
                    alt=""
                    draggable={false}
                  />
                ) : (
                  <AppStar />
                )}
              </button>
              {/* The name and the folder keep their own baseline row: the mark is
                  a column beside the PAIR (it centers against both), and a
                  baseline-aligned box in the same row would drop the text off
                  center against it. */}
              <div className="app-page-name">
                <h1>{slug}</h1>
                {/* Reads as the folder and IS the folder: opens its listing in the
                    explorer. The app's entry page is the "Open in explorer"
                    button opposite. */}
                <div className="app-page-sub">
                  <a className="app-page-folder" title={dir} {...spaLinkProps(dir, { isDir: true })}>
                    {tildePath(dir, home)}
                  </a>
                  {/* Where this copy came from (shell/contrib/SourceLine.tsx):
                      "GitHub link · follows alice/x", "Your app", "Remix of
                      alice/x". Nothing while the contrib flags are off. */}
                  <SourceLine contrib={contrib.data} ladder={ladder.data} />
                </div>
              </div>
            </div>
            {entry && (
              <div className="app-page-actions">
                {/* The app's own expert(s): nothing while Experts is off. Adding one is the owner's alone. */}
                <AppExpertsControl key={dir} dir={dir} name={slug} owner={ownsApp(role.role)} />
                {/* ONE button: Share (the sheet behind it holds both the public
                    link and the .fused download) with the flag on, plain Export
                    with it off — see the `handleShare` comment above. Disabled
                    through the same pending/error window every other read on
                    this page already gates on, so a click mid-resolve can never
                    silently export the wrong era. */}
                <Button
                  size="sm"
                  variant="outline"
                  className="app-page-share"
                  disabled={shareDisabled}
                  title={
                    snapshot.pending
                      ? "Waiting for this version to finish loading"
                      : snapshot.error
                        ? "This version failed to load; retry it from the version picker"
                        : sharing
                          ? versionLabel === "Live"
                            ? "Share the app — public link or .fused file"
                            : `Share the app as of ${versionLabel} as a .fused file`
                          : versionLabel === "Live"
                            ? "Export the live app as a .fused file"
                            : `Export the app as of ${versionLabel} as a .fused file`
                  }
                  onClick={() => void handleShare()}
                >
                  {sharing ? (
                    <>
                      <span className={APP_PAGE_FIT_LABEL}>Share</span>
                      <Share2 data-icon="inline-end" />
                    </>
                  ) : (
                    <>
                      <span className={APP_PAGE_FIT_LABEL}>{exporting ? "Exporting…" : "Export"}</span>
                      {exporting ? (
                        <Loader2 data-icon="inline-end" className="animate-spin" />
                      ) : (
                        <Download data-icon="inline-end" />
                      )}
                    </>
                  )}
                </Button>
                {/* The app's entry page in the EXPLORER — sidebar, crumb, header
                    and all. This button used to open the chrome-free embed in a
                    new tab; the explorer's own header now carries a fullscreen
                    control that does that hop, so this page offers one route (the
                    explorer) and the explorer offers the next (the embed). The
                    folder link opposite is the same route one level up. A native
                    window lands there too; only the launcher and the menu-bar
                    Dock run an app in a window of its own. */}
                <Button
                  size="sm"
                  variant="default"
                  className="app-page-open"
                  title="Open the app in the Explorer"
                  onClick={() => navigateUrl(urlForFsPath(entry), { isDir: false })}
                >
                  <span className={APP_PAGE_FIT_LABEL}>Open</span>
                  <FolderOpen data-icon="inline-end" />
                </Button>
              </div>
            )}
          </header>
          {iconAnchor && (
            <IconPicker
              anchor={iconAnchor}
              toggleSelector=".app-page-icon-toggle"
              onPick={(pick) => onPickIcon(pick)}
              onRemove={() => onPickIcon(null)}
              onClose={() => setIconAnchor(null)}
            />
          )}
          <div className="app-page-body">
            {/* The tab strip and the version picker share one row: the picker is
                page-wide state (task 3 puts all three visible tabs on the
                selected commit), so it sits beside the strip rather than inside
                any one panel. */}
            <div className="app-page-tabbar flex-none" ref={tabbarRef} data-fit={tabbarFit}>
              {/* Controlled by the URL and ONLY the URL: no onValueChange, so a
                  ctrl/middle-click on a trigger opens the address elsewhere without
                  also switching this page. Real anchors under the triggers (base-ui's
                  `render`), same reason as before — a tab is an address (D420). */}
              <Tabs value={tab} className="app-page-tabs flex-none">
                <TabsList
                  variant="line"
                  aria-label="App page"
                  className="h-auto w-full justify-start rounded-none border-b-0 p-0 pb-1"
                >
                  {APP_PAGE_TABS.filter(offered).map((id) => {
                    const { label, Icon } = TAB_DEFS[id];
                    // The badge rides in the accessible name too: it is drawn
                    // on the icon, and the fold hides the word.
                    const name =
                      id !== "community" || badge === null
                        ? label
                        : badge === "dot"
                          ? `${label} (new)`
                          : `${label} (${badge})`;
                    return (
                      <TabsTrigger
                        key={id}
                        value={id}
                        className="flex-none px-4 py-2.5"
                        // Base UI assumes a native <button> unless told otherwise:
                        // without this the anchor gets type="button" and Space
                        // does not activate it (Bugbot on #851).
                        nativeButton={false}
                        render={
                          <a
                            href={tabUrl(id)}
                            // The word is what the fold hides; the tooltip and the
                            // accessible name keep saying it (app-page-fit.ts).
                            title={name}
                            aria-label={name}
                            onClick={(e) => pickTab(e, id)}
                          />
                        }
                      >
                        {id === "doctor" ? (
                          // The at-a-glance signal the old header button carried:
                          // worst failing severity, neutral while unknown. It sits
                          // as a badge on the icon's top-right corner (owner's
                          // brief), not after the label.
                          <span className="app-page-doctor-mark">
                            <Icon data-icon="inline-start" />
                            <AppDoctorStatusDot checks={doctorChecks} />
                          </span>
                        ) : id === "community" ? (
                          // Same corner-badge seat as the Doctor dot, so the
                          // badge survives the strip folding to icons: waiting
                          // proposals (own app), or a dot for a copy's unread
                          // event.
                          <span className="app-page-doctor-mark">
                            <Icon data-icon="inline-start" />
                            {typeof badge === "number" && (
                              <span className="contrib-tab-count" aria-hidden="true">
                                {badge > 99 ? "99+" : badge}
                              </span>
                            )}
                            {badge === "dot" && <span className="contrib-tab-dot" aria-hidden="true" />}
                          </span>
                        ) : (
                          <Icon data-icon="inline-start" />
                        )}
                        <span className={APP_PAGE_FIT_LABEL}>{label}</span>
                      </TabsTrigger>
                    );
                  })}
                </TabsList>
              </Tabs>
              <AppVersionPicker dir={dir} />
            </div>

            {resolved === undefined && (
              <SkeletonLines rows={2} label="Loading app" />
            )}
            {resolved?.kind === "missing" && (
              <ErrorBanner>
                No folder at <strong>{tildePath(dir, home)}</strong>.
              </ErrorBanner>
            )}
            {resolved?.kind === "error" && (
              <ErrorBanner>
                Could not open {slug}: {resolved.message}
              </ErrorBanner>
            )}
            {resolved?.kind === "blocked" && asksFirst(resolved.block) && (
              <section className="app-page-panel app-page-overview" role="tabpanel">
                {/* A soft block waits for a yes: the strip asks ("Open
                    anyway" posts `confirm-block`), then the entry probe runs
                    again and the app opens. Nothing of the app ran before. */}
                <div className="contrib-stack">
                  <BlockedStrip
                    dir={dir}
                    block={resolved.block}
                    warn={null}
                    who={contrib.data?.panel?.who || ""}
                    actions={contrib.data?.actions ?? []}
                    onChanged={() => {
                      void contrib.refresh();
                      setResolveGen((g) => g + 1);
                    }}
                  />
                </div>
                <p className="app-page-empty">
                  This app waits for your OK before it runs. Choose Open anyway above to use it.
                </p>
                <SourcePanel dir={dir} slug={slug} contrib={contrib} blockShown />
              </section>
            )}
            {resolved?.kind === "blocked" && !asksFirst(resolved.block) && (
              <section className="app-page-panel app-page-overview" role="tabpanel">
                <BlockedNotice dir={dir} block={resolved.block} />
                {/* The panel still offers its way out (Merge with Claude when
                    the roll-back met the user's changes, Check for a new
                    release); its own block strip would repeat the notice. */}
                <SourcePanel dir={dir} slug={slug} contrib={contrib} blockShown />
              </section>
            )}

            {resolved?.kind === "app" &&
              APP_PAGE_TABS.map((id) => {
                const def = TAB_DEFS[id];
                const active = tab === id;
                const kept = def.keepMounted || (def.keepAfterVisit && visited.has(id) && offered(id));
                if (!active && !kept) return null;
                return (
                  <section
                    key={id}
                    className={
                      "app-page-panel app-page-" + id + (active ? "" : " is-hidden")
                    }
                    role="tabpanel"
                    aria-hidden={!active}
                  >
                    {def.render({
                      slug,
                      dir,
                      entry,
                      snapshot,
                      openGit,
                      contrib,
                      ladder,
                      marketplace,
                      active,
                      communityHref: tabUrl("community"),
                      openCommunity: (e) => pickTab(e, "community"),
                    })}
                  </section>
                );
              })}
          </div>
        </div>
        </TaskPeekFrame>
      </div>
      </div>
      {pane.mounted && (
        <div
          className={"app-page-claude" + (pane.phase === "open" ? "" : " is-" + pane.phase)}
          style={{ width: claude.width, ["--pane-w" as string]: claude.width + "px" }}
          // Leaving: still mounted for the slide, but nothing in it may take
          // focus or input (a focused composer would still submit).
          {...(pane.phase === "leaving" ? { inert: true } : {})}
        >
          <div
            // The explorer's seam, reused as-is (preview.css): one hairline
            // that lights on hover and drag like every draggable seam here.
            className={"preview-side-divider" + (claude.dragging ? " dragging" : "")}
            role="separator"
            aria-orientation="vertical"
            aria-label="Drag to resize the Claude panel"
            title="Drag to resize"
            onPointerDown={claude.onSeamPointerDown}
          />
          <div className="app-page-claude-chat">
            {/* The explorer sidebar's header, as-is (preview.css
                `.preview-side-header`): the way out at the seam end, the
                Claude | Git strip at the far end. */}
            <div className="preview-side-header">
              <SideCloseButton what={gitShown ? "Git" : "Claude"} onClick={claude.hide} />
              <div className="side-header-tail">
                <SideTabs
                  tabs={paneTabs}
                  active={paneTab.tab}
                  onSelect={(m) => switchTab(m as PaneTab, () => paneTab.selectTab(m as PaneTab))}
                />
              </div>
            </div>
            {gitShown ? (
              paneTab.gitMode.pending || paneTab.gitSrc === null ? (
                <div className="preview-resolving">
                  {paneTab.gitMode.failed ? (
                    "Could not check this folder for git. Close this panel and open it again to retry."
                  ) : (
                    <>
                      <span className="mode-icon-spinner" />
                      Checking if this view applies…
                    </>
                  )}
                </div>
              ) : (
                <iframe
                  key={paneTab.gitSrc}
                  className="preview-side-frame"
                  src={paneTab.gitSrc}
                  title="Git"
                />
              )
            ) : (
            <ChatMount
              onBreakout={breakoutOpener()}
              // Remounted on a ring's door (`openChatHere`): the session is
              // read off the URL at boot.
              key={claudeSeq}
              file={dir}
              pageRoot={placeRoot({ kind: "folder", dir, word: "App" })}
              chatOnly
              paramsSource="url"
              prChip
              recap
              // The app in the Overview frame is what the chat reads app
              // state from and points its notes at (the explorer's sidebar
              // hands its content frame over the same way).
              annotateTarget={() => document.querySelector<HTMLIFrameElement>(".app-page-frame")}
              onNavigate={openChatHere}
            />
            )}
          </div>
        </div>
      )}
      {paneHere && (
        // Past the pane, at the window's right edge (`paneOpen`); the same
        // slot either way, so the pane opening does not remount the rail.
        <ClaudeRail
          paneOpen={claude.open}
          place={railPlace}
          // The + makes a task ON THE FOLDER — what the pane's own composer
          // (`ChatMount file={dir}`) makes one on, so the two doors agree
          // whatever the entry probe has answered yet; the Tasks door routes
          // by the row's own `entry` either way (tasks-lib `taskHref`).
          newTask={{ target: dir, waiting: null, on: null }}
          // The rail's Git section: this folder's repository; its door is
          // the page's own git peek (App Doctor's "Open in git" opens the
          // same one).
          git={{ path: dir, onOpenGit: openGit }}
          activeSessionId={new URLSearchParams(location.search).get("session_id")}
          onOpen={claude.show}
          onOpenChat={openChatHere}
          onNewChat={openPaneHome}
          onPullStart={claude.onRailPull}
        />
      )}
    </div>
  );
}
