// Directory listing view with sortable columns and an in-folder search.
// Sort state lives in the URL (?sort=name|size|mtime&order=asc|desc) so a
// sorted listing is refresh-proof and bookmarkable like any other view state;
// the search query rides the URL the same way (?q=…). A non-empty query swaps
// the listing for flat, rank-ordered results served by the file index — see
// listing/useListingSearch for the fetch/memo/scan-on-demand pipeline.
//
// This file is the orchestrator: it wires the hooks together and renders the
// table. The pieces live in listing/:
//   types.ts               shared types + tuning constants
//   sorting.ts             sort resolution + entry sorting
//   search.ts              fuzzy scoring / ranking (pure)
//   selection.ts           selection model + cross-remount stash (pure)
//   row-utils.ts           RowCtx batch helpers
//   bits.tsx               skeleton rows, ClipMark, GitMark, highlight, anchor
//   useDirListing.ts       /api/fs/list fetch, Load more, dir watch, new-row cue
//   useListingSearch.ts    index-backed search: fetch, memo, on-demand scan
//   useListingSelection.ts selection state + keyboard nav + reconcile
//   useFileOps.ts          file operations + context menus + dialogs
//   drag-drop.ts           what a drag carries + which drops are legal (pure)
//   marquee.ts             sweep-to-select geometry: region, hits, auto-scroll (pure)
//   useMarquee.ts          the press ARBITER (sweep vs move) + the sweep itself
//   row-drag.ts            the move-drag: pointer tracking, targets, the ghost
//   useRowDrag.ts          what a press picks up + who performs the drop
//   shortcut-chord.ts       which chord means which action (pure)
//   useListingShortcuts.ts file-op keyboard chords
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useWorkspacePlace } from "@platform/lib/workspace-bridge";
import {
  IS_WS_FRAME,
  IS_SNAPSHOT,
  embedUrlForFsPath,
  navigate,
  navigateUrl,
  replaceSearch,
  urlForFsPath,
} from "@platform/lib/router";
import { dirname, join, normDir } from "@apps/explorer/lib/fs-actions";
import { useUrlVersion } from "@platform/lib/hooks";
import { getAppEntry } from "@platform/lib/api";
import { shortSha, snapshotListing } from "@platform/lib/snapshot-param";
import { useSnapshotForFolder } from "@apps/explorer/listing/useSnapshotForFolder";
import { acquireOverlay, releaseOverlay } from "@platform/lib/ui-overlay";
import { isMac, isMod } from "@platform/lib/platform";
import { allS3Hop, folderScopeLabel, globalScopeLabel, scopeSwitchOffered } from "@apps/explorer/listing/search-scope";
import { formatSize, formatMtime, formatMtimeFull } from "@platform/lib/format";
import { iconForEntry } from "@platform/ui/FileIcons";
import { getViewState, setViewState } from "@platform/lib/viewstate";
import { useFlip, FLIP_KEY_ATTR } from "@platform/lib/flip";
import { useClipboard } from "@apps/explorer/lib/fs-clipboard";
import ContextMenu from "@platform/ui/ContextMenu";
import { OverflowMenu } from "@apps/explorer/BarMenu";
import { canvasCloneOf, entryMenu } from "@apps/explorer/lib/bar-menus";
import type { MenuEntry } from "@platform/ui/ContextMenu";
import { PromptDialog, ConfirmDialog } from "@apps/explorer/FsDialogs";
import { AccessDenied, isAccessDenied } from "@apps/explorer/AccessDenied";
import { resultCountLabel } from "@apps/explorer/listing/result-cap";
import { claimFolderChrome } from "@apps/explorer/listing/folder-chrome";
import { useTypedPathAddress } from "@apps/explorer/listing/useTypedPathAddress";
import { useCompletion } from "@apps/explorer/listing/useCompletion";
import { showingSearchHits } from "@apps/explorer/listing/search-body-mode";
import { contractHome, useHome } from "@apps/explorer/listing/home-path";
import { formatElapsed } from "@apps/explorer/lib/home-search";
import { SearchField } from "@apps/explorer/SearchField";
import { searchSlot, subscribeSearchSlot, inSearchSlot } from "@apps/explorer/search-slot";
import { subscribeTopbarSlot, topbarSlot } from "@apps/explorer/topbar-slot";
import {
  FLIP_MAX_ROWS,
  SORT_KEYS,
  columnCount,
  type RowCtx,
  type SortKey,
  type SortOrder,
} from "@apps/explorer/listing/types";
import { resolveSort, sortEntries } from "@apps/explorer/listing/sorting";
import {
  skeletonRows,
  ClipMark,
  GitMark,
  GitAheadMark,
  renderHighlightPath,
  measureScrollAnchor,
  ScopeSwitch,
} from "@apps/explorer/listing/bits";
import { gitRowClass } from "@apps/explorer/listing/git-mark";
import { appMenuRows, useAppActionRows } from "@apps/explorer/EntryActionsMenu";
import { useAppShareOffered } from "@platform/lib/share-app-flag";
import { MenuIcons } from "@platform/ui/MenuIcons";
import { CANVAS_ENTRY, canvasMenuRows, useFusedDir } from "@apps/explorer/lib/canvas-rows";
import { ProfileAvatar } from "@platform/ui/ProfileAvatar";
import { SiteTile } from "@platform/ui/SiteTile";
import { SiteCard, useSiteFile } from "@apps/explorer/SiteCard";
import { refreshProfiles } from "@platform/lib/browser-profiles";
import { inProfileFolder, isBrowserDir, isSiteName, isUnderBrowserDir, profileOfFolder, siteLabel } from "@apps/explorer/lib/browser-entries";
import { addProfileInstead, openSiteInTab, profileMenuRows, siteFolderRows, siteMenuRows } from "@apps/explorer/lib/browser-rows";
import { useProfilesHere } from "@apps/explorer/lib/use-profiles-here";
import { canonFsPath, isRemoteLocation } from "@platform/lib/path-url";
import { passedDragSlop } from "@apps/explorer/listing/marquee";
import {
  INITIAL_SEARCH_SELECT,
  nextSearchSelection,
  rowPressAction,
  type RowPressAction,
} from "@apps/explorer/listing/selection";
import { useRowDrag } from "@apps/explorer/listing/useRowDrag";
import { useMarquee } from "@apps/explorer/listing/useMarquee";
import { statusLine } from "@apps/explorer/listing/status-line";
import { useDirListing } from "@apps/explorer/listing/useDirListing";
import { awaitRowEntry, makeEntryCache } from "@apps/explorer/listing/row-kind-wait";
import { useListingSearch } from "@apps/explorer/listing/useListingSearch";
import { useIndexStatus } from "@platform/lib/index-status";
import { searchCaveat } from "@apps/explorer/listing/index-caveat";
import { useListingSelection } from "@apps/explorer/listing/useListingSelection";
import { useFileOps, type RowKind } from "@apps/explorer/listing/useFileOps";
import { useListingShortcuts } from "@apps/explorer/listing/useListingShortcuts";
import { EmptyResultMessage } from "@apps/explorer/listing/empty-result";
import {
  ZERO_MATCH_OFFER_PATH,
  isZeroMatchOfferPath,
  settledZeroMatchOffer,
} from "@apps/explorer/listing/zero-match-offer";

// (The folder-entry rule is the SERVER's — `app_listing.app_entry`, D301: the
// first top-level page carrying `<meta name="fused-app">`. A filename tells
// the client nothing under the marker rule, so the folder menu asks GET
// /api/apps/entry instead of re-deriving anything from row names.)

// How long a folder ROW's right-click waits on "is it an app?" before its
// menu opens as a plain folder's (row-kind-wait.ts: a later answer still
// upgrades it in place). A local listdir + marker read answers in a few ms;
// this only bounds a wedged mount.
const ROW_KIND_WAIT_MS = 300;

export default function Listing({
  fsPath,
  provisional = false,
  barChrome = false,
  localQuery,
  canvasModes = false,
}: {
  fsPath: string;
  // `provisional`: this Listing is rendering inside the pre-stat loading
  // scaffold (App LoadingScaffold), mounted off a directory NAV HINT rather
  // than a confirmed stat. The hint is authoritative in practice but can be
  // stale — if the path is actually a file, /api/fs/list 404s. In that
  // provisional phase a failed listing must NOT paint the hard "Failed to
  // list" error: stat is still resolving and will drive the correct final view
  // (a file <Preview>) a beat later, so we show the neutral loading body and
  // let stat commit the real view. Absent/false (the committed post-stat
  // render), errors show normally.
  provisional?: boolean;
  // `barChrome`: this Listing IS the explorer's folder view — the one under
  // the crumb bar, whose layout zone it therefore claims (see
  // listing/folder-chrome.ts). The path `···` renders in this listing's search
  // row instead of at the far end of the bar. False for every other host: the
  // learn variant has no crumb bar to claim.
  barChrome?: boolean;
  /** The host owns the URL. Seed its committed search and keep listing state local. */
  localQuery?: string;
  /** The bar shows this canvas folder's Canvas | Listing switch: the
   *  folder's own menus leave out "Open as Canvas" (the switch is it). */
  canvasModes?: boolean;
}) {
  // --- browsing this folder under a git snapshot (`_snapshot`) --------------
  // The resolution itself lives in useSnapshotForFolder (listing/), extracted
  // there so it can be driven through the listing's own hook harness rather
  // than only through this 2100-line component. `useUrlVersion()` is passed
  // in as a caller-supplied number, not read by the hook itself — see that
  // hook's own comment for why (code review finding B5: a commit selection
  // is a `replaceSearch`, which does not dispatch `fused:navigate`, only
  // `fused:urlchange`; keyed on `[fsPath]` alone, the resolution never
  // re-ran for a selection made while `fsPath` itself stayed put). This
  // closes the gap in both directions: Preview.tsx's own `backToLive`/
  // selection writes reach a mounted Listing even though neither writer is
  // Listing's own state, and Listing's own `backToLive` reaches a mounted
  // Preview the same way.
  // An `s3://` folder (RemoteView.tsx mounts this same view for a bucket
  // prefix): the rows, the search, the completion and the typed-address check
  // come from the bucket index (listing/source.ts), so everything about
  // browsing it is this component unchanged. What it gives up is what a
  // read-only bucket with nothing on this disk cannot have — every write
  // (useFileOps `readOnly`, no move-drag), the app rows (MCP among them) and
  // the index-scan caveat, each gated on this below.
  const syncUrl = localQuery === undefined;
  const remote = isRemoteLocation(fsPath);
  const urlVersion = useUrlVersion();
  const { resolvedSnapshot, backToLive } = useSnapshotForFolder(fsPath, urlVersion);
  // Under an active snapshot whose app folder actually ENCLOSES this folder,
  // list the extracted tree instead of the live one — the same rewrite rule
  // static/runtime.js applies to every template read, so the two cannot
  // disagree about what a snapshotted read means. Elsewhere (this folder is
  // outside the app, or nothing has resolved) `listPath` is just `fsPath`.
  // The decision itself is `snapshotListing`, a pure function tested directly
  // (Listing.test.tsx) rather than only through this component.
  const { inSnapshot, listPath } = snapshotListing(fsPath);

  const { state, refresh, refetch, loadMore, loadingMore, newNames } =
    useDirListing(fsPath, listPath);

  // Sort lives in the URL; mirror it in state so clicks re-render without a
  // navigation (vanilla re-ran renderListing after its replaceState).
  const [{ sort, order }, setSortState] = useState<{
    sort: SortKey;
    order: SortOrder;
  }>(() => resolveSort(fsPath, syncUrl));
  // When the sort was restored from saved state (URL carried none), reflect it
  // in the URL so the address bar, bookmarks, and Back-button history match
  // what's shown — as if the column had been clicked. Only syncs a genuinely
  // saved order; an unsorted folder keeps its clean, param-free URL. replaceState
  // (not navigate) so the view doesn't remount.
  useEffect(() => {
    if (!syncUrl || new URLSearchParams(location.search).get("sort")) return; // URL is authoritative
    const s = new URLSearchParams(getViewState(fsPath));
    // No stored SORT → leave default sort + clean URL.
    if (!s.get("sort")) return;
    const params = new URLSearchParams(location.search);
    params.set("sort", s.get("sort") || "name");
    params.set("order", s.get("order") === "desc" ? "desc" : "asc");
    replaceSearch(location.pathname + "?" + params.toString());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fsPath]);
  const setSort = (key: SortKey) => {
    const next: { sort: SortKey; order: SortOrder } = {
      sort: key,
      order: key === sort && order === "asc" ? "desc" : "asc",
    };
    if (syncUrl) {
      const params = new URLSearchParams(location.search);
      params.set("sort", next.sort);
      params.set("order", next.order);
      replaceSearch(location.pathname + "?" + params.toString());
    }
    setSortState(next);
    // Remember this folder's choice so returning to it later restores this sort.
    // Only sort/order are persisted — the in-folder search `q` stays transient.
    const saved = new URLSearchParams(getViewState(fsPath));
    saved.set("sort", next.sort);
    saved.set("order", next.order);
    setViewState(fsPath, "?" + saved.toString());
  };

  // Decision 1: the crumbs shown inside the merged search field while it is
  // empty need home, the same way Breadcrumb.tsx's own strip does, to
  // contract a path under it to "~". Decision 5's typed-address resolution
  // (below) also resolves a leading "~" against it. `useHome` (home-path.ts)
  // is the one `/api/config` lookup shared with FileSearchField.tsx's own
  // box; unresolved (undefined) just means every crumb shows the full path
  // until it lands, and a "~"-led query is never treated as an address
  // until it does.
  const home = useHome();

  // Bumped once the covered-but-empty scan trigger (useListingSearch)
  // actually asks for a scan — restarts useIndexStatus's poll below so it
  // looks immediately rather than waiting out its idle beat, the same
  // `indexNonce`/`onScanRequested` pairing FilesHome.tsx's own search box
  // already uses (FilesHome.tsx:1455,:1544).
  const [indexNonce, setIndexNonce] = useState(0);

  const {
    query,
    q,
    setQuery,
    searching,
    isPathQuery,
    isStale,
    behind,
    requestFailed,
    awaitingCommit,
    scanPending,
    requestComing,
    spinner,
    rescanPending,
    searchState,
    prefetchIndex,
    hits,
    searchBase,
    displayHits,
    visibleHits,
    rowsAnswerQuery,
    cappedAway,
    reason,
    ourScanRunning,
    mode,
    gateOpen,
    commitSearch,
    rerunQuery,
    scopeGlobal,
    setScopeGlobal,
  } = useListingSearch(fsPath, home, refresh, syncUrl, () => setIndexNonce((n) => n + 1));

  // Decision 5: is the typed query itself a filesystem address? Resolved
  // independently of the ranked search above — Enter checks this first.
  const typedAddress = useTypedPathAddress(query, fsPath, home);

  // Decision 2: the completion dropdown. `completion.target` is null for a
  // query that isn't path-shaped at all (a plain filter word, a glob) —
  // that's when there is no dropdown, not merely an empty one. The dropdown
  // ITSELF — the highlight, the dropdown-open predicate, accepting a row —
  // is SearchField's own local UI state (a chip of interaction chrome, not
  // search-result state); this call stays here, alongside the other search
  // hooks, and its result is simply handed down as a prop.
  const completion = useCompletion(query, fsPath, home);

  // Scan state for the search box's "indexing…" caveat. Gated on `searching`
  // so an idle listing never polls.
  // Never for an S3 folder: the local index's scans say nothing about it.
  const indexScan = useIndexStatus(searching && !remote, indexNonce);

  // Search hits vs. the folder's own rows (listing/search-body-mode) — the
  // one place this choice is made, computed once here (not re-derived per
  // use) and read by the column count, the <thead>, the body branch and the
  // match-count chip further down, AND by `navRows`/`rowCtxByPath`/
  // `listingLoaded`/the auto-select effect below: a path-shaped query
  // (`isPathQuery`, above) is `searching` but never gets an answer
  // (useListingSearch.ts never asks), so every one of those has to agree it
  // is not showing hits either, or arrow-key nav would walk an empty list
  // over a folder plainly still on screen.
  const showsSearchHits = showingSearchHits(searchState, awaitingCommit);

  // A committed PATTERN (glob) search that has settled on genuinely zero
  // hits (`reason === ""` — anything else is an index-gap message,
  // EmptyResultMessage's own job, and broadening the pattern wouldn't fix an
  // uncovered folder) offers to rerun itself with the first rung of
  // glob-broaden.ts's ladder that actually widens the query. `null` here
  // means either there is nothing settled-and-empty to offer for, or
  // `broadenGlobOffer` walked every rung and found nothing left to widen —
  // both read identically to callers below: no offer.
  //
  // `settledZeroMatchOffer` (zero-match-offer.ts) owns the derivation
  // itself, not this call site: `mode`, `reason` and `displayHits` are read
  // off the search's own `answer`, which only changes when a new answer
  // lands, but the box can move the query past that answer well before a
  // request for the new text has even gone out (the fetch effect's own
  // trailing debounce) — a window where `scanPending` stays false and
  // `searchState` still reads "ok" for the PREVIOUS query. Passing
  // `rowsAnswerQuery` in is what closes that gap: it is the one flag that
  // already compares the rows on screen against `q` directly, so this
  // offer cannot be computed against a query nothing has checked yet.
  const broadenOffer = settledZeroMatchOffer({
    showsSearchHits,
    rowsAnswerQuery,
    searchState,
    scanPending,
    displayHitsLength: displayHits.length,
    mode,
    reason,
    q,
  });
  const rerunBroadenedSearch = () => {
    if (broadenOffer !== null) rerunQuery(broadenOffer.pattern);
  };

  // The folder's APP ROWS (Share, Open as project, App Doctor, MCP): the
  // folder's own page has them. Off on a FROZEN-TREE listing (the browsable
  // snapshot, a whole shell at `/explorer/embed/<tree>?snapshot=1` framed in
  // another view's column) and on an S3 folder (`remote`, above), neither of
  // which is the folder's own addressable page on this disk.
  const appRowsEnabled = !IS_SNAPSHOT && !remote;
  // Where the search row's `⋮` stands when this listing does not own the bar:
  // the same surfaces, less a workspace tab (whose `⋮` rides the bar).
  const kebabHere = barChrome || (appRowsEnabled && !IS_WS_FRAME);
  const clipboard = useClipboard();

  // Search input, so a keystroke anywhere in the listing can focus it — and
  // so useListingSelection/useListingShortcuts below can focus it directly
  // for type-to-search and their own shortcuts. Owned here rather than
  // inside SearchField (which the box's own JSX now lives in) because those
  // two hooks need the same node SearchField's own subscribeSearchFocusRequest
  // effect focuses — one ref, so every path to "the search input" agrees on
  // which element that is.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pendingSearch = useRef(localQuery);
  // Continue typing in the listing after the host hands off a search.
  useLayoutEffect(() => {
    const seed = pendingSearch.current;
    if (!seed) return;
    if (query !== seed) {
      rerunQuery(seed);
      return;
    }
    pendingSearch.current = undefined;
    searchInputRef.current?.focus();
  }, [query, rerunQuery]);

  // Path -> RowCtx for the rendered rows, read by the once-registered keydown
  // handler so Enter can pass the row's is_dir as a nav hint (assigned each
  // render from the rowCtxByPath memo below).
  const rowCtxByPathRef = useRef<Map<string, RowCtx>>(new Map());
  // True while a context menu or a modal dialog is open. The document-level nav
  // and shortcut handlers (registered once, reading refs) hard-guard on this so
  // an open overlay owns the keyboard — a stray Enter can't navigate a row and
  // Cmd+Backspace can't trash one behind the dialog, regardless of where focus
  // sits (the dialog's own containment covers focus; this covers the rest).
  const overlayOpenRef = useRef(false);

  // Same idea for the plain (non-search) listing as visibleHits' memo:
  // re-sorting on every render (e.g. a keystroke that flips `searching` before
  // this branch even displays) was pure waste when `state`/sort/order hadn't
  // changed.
  const sortedEntries = useMemo(
    () =>
      state.status === "ok" ? sortEntries(state.entries, sort, order) : [],
    [state, sort, order],
  );

  const base = fsPath.replace(/\/$/, "");

  // Claim the crumb bar for as long as this folder view is mounted: the path
  // `···` renders in the search row below (see
  // listing/folder-chrome.ts). The bar itself stays where a file's stays — at
  // the top of the page, never moved. That is what lets the folder's Git view
  // (Preview.tsx, `folderViewWearsBox`) take over the same bar node with no
  // rebuild: Listing ↔ Git swaps the box's contents and nothing else, so
  // neither the box nor the mode control nor the `⋮` moves.
  //
  // A layout effect: the claim changes the bar, and a passive effect would
  // paint one frame of the unclaimed bar.
  const ownsBarChrome = barChrome;
  useLayoutEffect(() => {
    if (!ownsBarChrome) return;
    return claimFolderChrome();
  }, [ownsBarChrome]);

  // …and the search row goes UP into that same bar, into the middle column
  // the path bar holds — one header strip (search-slot.ts). Non-null only once the
  // bar has rendered its target, which is only ever over a folder that
  // claimed the chrome; a host with no crumb bar (the app builder) keeps the
  // row in place as its own first strip.
  const barSearchSlot = useSyncExternalStore(subscribeSearchSlot, searchSlot, () => null);

  // No "Up" BUTTON beside the search box any more: the crumb strip above is
  // the same hop with a target the user can name, and the keyboard keeps its
  // own (Mod+Up / bare Backspace — see listing/useListingShortcuts).

  // Flat, ordered list of the paths the arrow keys step through: the rendered
  // search hits while `showsSearchHits`, otherwise the sorted listing. Keyed
  // off the same memoized arrays the table renders, so selection never drifts
  // from view.
  //
  // `showsSearchHits`, not raw `searching`: a path-shaped query is
  // `searching` but never gets an answer (useListingSearch.ts), so keying
  // this on `searching` alone would walk an empty `visibleHits` forever
  // instead of the folder rows actually on screen.
  const navRows = useMemo(
    () =>
      showsSearchHits
        ? visibleHits.map(({ entry }) => searchBase + "/" + entry.rel)
        : sortedEntries.map((entry) => base + "/" + entry.name),
    [showsSearchHits, visibleHits, sortedEntries, base, searchBase],
  );

  // Whether navRows reflects a LOADED listing (not a transient empty while the
  // fetch is in flight). Only the non-search listing can be mid-load with rows
  // still empty AND a selection already set — that's the folder-open case: the
  // resolved Listing mounts with a selection restored from the pre-stat
  // provisional one, but its own /api/fs/list is briefly loading. Search keeps
  // its prior behavior (results stream in). Used by the reconcile effect so a
  // real, still-valid selection is never cleared as "vanished" during a reload.
  // "Settled" = not mid-fetch: an ok listing OR a terminal error (rows are
  // then genuinely empty, so the reconcile should clear/reclamp a stale
  // selection). Only the transient `loading` status suppresses reconcile.
  // Keyed on `showsSearchHits` for the same reason `navRows` is above: a
  // path-shaped query is folder rows on screen, not a search mid-load.
  const listingLoaded = showsSearchHits ? true : state.status !== "loading";

  const {
    sel,
    selectedPath,
    selectedSet,
    selectOnly,
    clearSelection,
    selectPaths,
    toggleSelected,
    extendTo,
    pendingSelectRef,
  } = useListingSelection({
    fsPath,
    navRows,
    listingLoaded,
    rowsAnswerQuery,
    searchInputRef,
    rowCtxByPathRef,
    overlayOpenRef,
    // `globalKeys` defaults to true (useListingSelection.ts): there is no
    // caller left that ever passed false — the one that used to (`embedded`,
    // the preview pane's own nested `_listing` mode) is gone with D460.
    zeroMatchOffer:
      broadenOffer !== null
        ? { path: ZERO_MATCH_OFFER_PATH, onActivate: rerunBroadenedSearch }
        : null,
  });

  // THE FOLDER MENU, published to useFileOps for the crumb bar's right-click
  // (its `folderMenuRef` option) and built below once the pieces exist. A ref
  // because the composer reads useFileOps' own groups, which this call returns.
  const folderMenuRef = useRef<(() => MenuEntry[]) | null>(null);

  // BROWSER PROFILES AND THEIR SITES (D1742, D1816, SPEC BT-16; lib/browser-entries).
  // The profiles are read only at or under `<fused_dir>/browser/`. Where they
  // are live (the server has them on and this window has browser tabs), a
  // profile's folder is a "profile" entry with its own menu and New Folder in
  // the browser folder adds a profile; elsewhere a profile's folder is a
  // plain folder that still wears its avatar. A site's folder is a
  // folder (the listing marks it: its menu opens the site too); an old site
  // file is a "site" entry wherever it sits.
  const browserFusedDir = useFusedDir();
  const browserHere = !remote && isUnderBrowserDir(base, browserFusedDir);
  const profilesHere = useProfilesHere(browserHere);
  const inBrowserDir = browserHere && isBrowserDir(base, browserFusedDir);
  const profileAt = (path: string) => (browserHere ? profileOfFolder(path, browserFusedDir, profilesHere.known) : null);
  const liveProfileAt = (path: string) => (profilesHere.live ? profileAt(path) : null);
  const siteDirs = useMemo(
    () => new Set(state.status === "ok" ? state.entries.filter((e) => e.site).map((e) => join(normDir(base), e.name)) : []),
    [state, base],
  );
  // …and is THIS folder one? The server's word: directly in a profile's folder
  // the person can have folders of their own.
  const maybeSiteHere = browserHere && inProfileFolder(base, browserFusedDir, profilesHere.known);
  const siteHere = useSiteFile(maybeSiteHere ? normDir(base) : null).status === "ok";
  // A profile's folder wears its avatar (live or not); an old site file its
  // letter tile; anything else its file-type glyph.
  const entryIcon = (name: string, isDir: boolean, path: string) => {
    const p = isDir ? profileAt(path) : null;
    if (p) return <ProfileAvatar name={p.name} colour={p.colour} size={16} />;
    if (!isDir && isSiteName(name)) return <SiteTile site={siteLabel(name)} />;
    return iconForEntry(name, isDir);
  };
  // A profile's folder renamed, moved or deleted here or in Finder: the
  // browser folder's listing changed, so the profiles are read again.
  useEffect(() => {
    if (inBrowserDir && state.status === "ok") void refreshProfiles();
  }, [inBrowserDir, state]);
  // After Edit profile renamed the folder this view stands in, or Delete
  // profile took it: follow it, or step out to the browser folder.
  const profileRowOpts = (path: string) => ({
    onSaved: (p: { path: string }) => {
      if (normDir(path) === normDir(base) && p.path && normDir(p.path) !== normDir(path)) void navigateUrl(urlForFsPath(p.path), { isDir: true });
    },
    onDeleted: () => {
      if (normDir(path) === normDir(base)) void navigateUrl(urlForFsPath(dirname(normDir(path))), { isDir: true });
    },
  });
  // A profile's folder never goes to the Trash as a plain delete: a lone one
  // opens Delete profile…; in a batch it is left out.
  const trashFilter = (rows: RowCtx[]): RowCtx[] => {
    const kept = rows.filter((r) => !(r.isDir && liveProfileAt(r.path)));
    if (kept.length === 0 && rows.length === 1) {
      const p = liveProfileAt(rows[0].path);
      const del = p ? profileMenuRows(p, profileRowOpts(rows[0].path)).remove[0] : null;
      if (del && del !== "separator") del.onClick?.();
    }
    return kept;
  };
  const {
    menu,
    setMenu,
    dialog,
    setDialog,
    doPaste,
    doMove,
    doUndo,
    doRedo,
    doDuplicate,
    doTrash,
    startRename,
    startNewFolder,
    rowMenu,
    folderGroups,
    fusedDir,
  } = useFileOps({
    base,
    clipboard,
    refetch,
    pendingSelectRef,
    ownsBar: ownsBarChrome,
    folderMenuRef,
    readOnly: remote,
    trashFilter,
  });
  // New Folder in the browser folder, where profiles are live: Add profile.
  const newFolderHere = (dir: string) => {
    if (!(isBrowserDir(dir, browserFusedDir) && profilesHere.live && addProfileInstead())) startNewFolder(dir);
  };

  overlayOpenRef.current = menu !== null || dialog !== null;
  // Also publish this view's overlay state to the shared registry (lib/
  // ui-overlay) so OTHER views back off. When a directory is opened in Preview,
  // that Preview's header menu/dialogs live in separate state; this embedded
  // Listing's document-level handlers must not fire behind them (and vice
  // versa). acquire on open, release on close — and on unmount, so a nav-away
  // while the menu is open can't leak a held count.
  // Layout effect so the hold registers before paint — no one-frame window
  // where another view's handlers still see isOverlayOpen() === false.
  useLayoutEffect(() => {
    if (!overlayOpenRef.current) return;
    acquireOverlay();
    return () => releaseOverlay();
  }, [menu, dialog]);

  // `selectstart`, cancelled for the whole scroller. This is the half of the
  // text-selection suppression that used to be preventDefault-on-mousedown (see
  // onRowPointerDown): it says "no selection begins or extends in here" without
  // cancelling a mousedown default that a draggable row needs. Registered
  // natively because React has no synthetic onSelectStart. Nothing inside the
  // scroller is meant to be selectable — the rows already carry
  // `user-select: none` — so there is nothing to lose by refusing all of them.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onSelectStart = (e: Event) => e.preventDefault();
    el.addEventListener("selectstart", onSelectStart);
    return () => el.removeEventListener("selectstart", onSelectStart);
  }, []);

  // FLIP the rows to their new slots whenever the rendered set changes: a column
  // sort, a dir-watch refresh of the plain listing, or a streaming search
  // re-rank (which B4 throttles, so the glide has time to read). navRows is the
  // rendered order itself, so one signal covers all three; growing it by a page
  // moves nothing already on screen, so paging animates nothing.
  const scrollRef = useRef<HTMLDivElement>(null);
  useFlip(scrollRef, navRows, navRows.length <= FLIP_MAX_ROWS);

  // Scroll anchoring (B5). A dir-watch refresh that inserts or removes rows
  // ABOVE the viewport shifts everything below it, so the rows the user was
  // reading slid out from under them. Re-apply the scroll offset the anchor row
  // had. The anchor is re-measured on EVERY commit (it has to be current), but
  // the correction is applied only when the refresh generation changed: a sort
  // or a page reveal is the user's own gesture and must not be undone.
  const anchorRef = useRef<{
    key: string;
    top: number;
    scrollTop: number;
  } | null>(null);
  const anchorGenRef = useRef(refresh);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const prev = anchorRef.current;
    if (prev && refresh !== anchorGenRef.current) {
      const el = scroller.querySelector<HTMLElement>(
        `[${FLIP_KEY_ATTR}="${CSS.escape(prev.key)}"]`,
      );
      if (el) {
        const shift = el.offsetTop - prev.top;
        if (shift !== 0) scroller.scrollTop = prev.scrollTop + shift;
      }
    }
    anchorGenRef.current = refresh;
    anchorRef.current = measureScrollAnchor(scroller);
  }, [navRows, refresh]);

  // Which visible entries are cut sources — dimmed in the table. A cut can hold
  // several paths, so this is a set rather than one path.
  const cutSet = useMemo(
    () => new Set(clipboard?.op === "cut" ? clipboard.paths : []),
    [clipboard],
  );

  // The copy counterpart: marked with an accent edge + wash rather than dimmed
  // (a copy doesn't remove anything, so fading the source would lie). Exactly
  // one of cutSet/copiedSet is ever non-empty — the clipboard holds one op.
  const copiedSet = useMemo(
    () => new Set(clipboard?.op === "copy" ? clipboard.paths : []),
    [clipboard],
  );

  // Map every rendered row's path to its RowCtx, so a keyboard shortcut can
  // resolve the selected path back to a full row (is_dir etc.) the same way a
  // right-click does. Keyed off the arrays the table renders — `showsSearchHits`,
  // the same predicate `navRows` above branches on, and for the same reason.
  const rowCtxByPath = useMemo(() => {
    const m = new Map<string, RowCtx>();
    if (showsSearchHits) {
      for (const { entry } of visibleHits) {
        const path = searchBase + "/" + entry.rel;
        m.set(path, {
          path,
          name: entry.rel.split("/").pop() ?? entry.rel,
          isDir: entry.is_dir,
          parentDir: dirname(path),
        });
      }
    } else {
      for (const entry of sortedEntries) {
        m.set(base + "/" + entry.name, {
          path: base + "/" + entry.name,
          name: entry.name,
          isDir: entry.is_dir,
          parentDir: base,
        });
      }
    }
    return m;
  }, [showsSearchHits, visibleHits, sortedEntries, base, searchBase]);

  // IN A WORKSPACE TAB the window's one rail shows this folder's chats (SPEC
  // §56 WS-20): this folder says what that rail should show, as data.
  // …AND THE ONE FILE SELECTED IN IT (D1682; Akshil, 2026-12-14: "it should
  // happen in file selection in listing as well"): the right panel's home
  // lists that file's chats first, then the folder's others. A folder row,
  // several rows or none: the folder alone. The new chat stays the folder's.
  const selFile = selectedSet.size <= 1 && selectedPath && rowCtxByPath.get(selectedPath)?.isDir === false ? selectedPath : null;
  const railPlace = useMemo(
    () => ({ kind: "folder" as const, dir: fsPath, ...(selFile ? { file: selFile } : {}) }),
    [fsPath, selFile],
  );
  useWorkspacePlace(
    IS_WS_FRAME && !remote
      ? { place: railPlace, newTask: { target: fsPath, waiting: null, on: null }, fileModes: null }
      : null,
  );
  rowCtxByPathRef.current = rowCtxByPath;

  // OPENING A FOLDER SELECTS NOTHING (FS-16, D278). There is no folder
  // auto-select here and there is deliberately no code for one: a freshly opened
  // folder has an empty selection.
  //
  // What used to be here was a one-shot effect that walked the settled rows for
  // the first page, else the first row, and selected it. It went because the guess is a real action taken on the
  // user's behalf: it highlights a row they did not choose, mounts a /render
  // iframe (and a template's Python) for a file they may never look at, and
  // makes the keyboard's target and every row-scoped action — delete, rename —
  // point at whatever the sort put first. A wrong selection has to be noticed
  // and undone.
  //
  // Nothing else about the selection changed. A `?sel=` on the URL is still
  // seeded at mount and a click in the pre-stat provisional scaffold still
  // carries across the swap (both in useListingSelection: pathFromSelParam and
  // recallSelection), because those are the user's own claims rather than the
  // app's guess. And SEARCH still lands on its top hit, right below — a query is
  // itself a request to look at something, which is exactly what opening a
  // folder is not.

  // Search results land on their TOP HIT, so Enter acts on the
  // best match without the user having to reach for it first.
  //
  // This is the LAST auto-selection in the listing (the folder one is gone,
  // above) and it is a repeated one, not a shot: results re-rank on every
  // keystroke, every stream flush and every slice the scan publishes. The
  // decision (searchAutoSelectPath) owns what to select; this owns only two
  // things.
  //
  // WHEN to ask. Not provisional — a scaffold's selection would be torn down
  // and re-made by the swap to the resolved listing a beat later.
  //
  // Whose selection it is — and in particular that a user's choice OUTLIVES a
  // query change — is `nextSearchSelection`'s to track, not this effect's. It
  // lived here as a ref that got cleared per query, which quietly threw the
  // user's selection away on the next keystroke; it is state with rules, so it
  // belongs somewhere it can be tested.
  const searchSelectRef = useRef(INITIAL_SEARCH_SELECT);
  useEffect(() => {
    // `showsSearchHits`, not raw `searching`: a path-shaped query never gets
    // a ranked answer, so there is nothing here for auto-select to rank —
    // `navRows` is the folder's own rows in that state (see its own comment).
    if (provisional || !showsSearchHits) return;
    const { state, select, clear } = nextSearchSelection(
      searchSelectRef.current,
      navRows,
      rowCtxByPath,
      sel,
      rowsAnswerQuery,
    );
    searchSelectRef.current = state;
    if (select !== null) selectOnly(select);
    // Withdrawing a selection this effect placed, because the rows it sits on
    // have stopped answering the query in the box (listing/selection). Left
    // standing it arms Enter and Cmd+Backspace on a file nobody is looking for.
    else if (clear) clearSelection();
  }, [provisional, showsSearchHits, navRows, rowCtxByPath, sel, selectOnly,
      clearSelection, rowsAnswerQuery]);

  // The selection as full rows, in rendered order (so a batch op processes rows
  // top-to-bottom regardless of the order they were clicked). Paths without a
  // rendered row — a search page not yet revealed, a row removed by a refetch
  // before the reconcile effect ran — are dropped: an op can only act on what
  // the user can actually see selected.
  const selectedRows = useMemo(() => {
    const chosen = new Set(sel.paths);
    return navRows
      .filter((p) => chosen.has(p))
      .map((p) => rowCtxByPath.get(p)!)
      .filter(Boolean);
  }, [sel.paths, navRows, rowCtxByPath]);
  // The lead row, for the single-entry operations (Rename, paste target).
  const leadRow = sel.lead ? rowCtxByPath.get(sel.lead) : undefined;

  // THE FOLDER MENU'S SUBJECT IS THE OPEN FOLDER (`base`), never a selected row
  // (D460).

  // The subject's entry page comes from the server (GET /api/apps/entry — the
  // one copy of the rule, `app_listing.app_entry`, D301), one request per
  // FOLDER OPEN — `base` only changes on a navigation, so this effect fires
  // once per folder rather than once per selection change the way it used to.
  //
  // Cleared to null before every fetch: the button must never point at the
  // previous folder's entry while the new one resolves.
  // Hidden-then-shown is the acceptable shape of that; pointing at the wrong
  // folder is not.
  const [appEntryPath, setAppEntryPath] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setAppEntryPath(null);
    // A bucket prefix is never an app folder on this machine.
    if (remote) return;
    // `opened`: a folder visit is an app open for git auto-sync (the listing
    // never renders the entry page, so /render's trigger cannot fire).
    getAppEntry(base, { opened: true }).then(
      (res) => alive && setAppEntryPath(res.entry),
      // An unreadable folder is "no entry page", never an error of its own: the
      // button simply does not appear.
      () => alive && setAppEntryPath(null),
    );
    return () => {
      alive = false;
    };
  }, [base, remote]);

  // THE APP ROWS (EntryActionsMenu's hook): Open as App, Share… / Download
  // app and App settings — gated on the folder having an entry page
  // (`appEntryPath`: it IS an app); a plain folder gets none of them. The
  // entry page is what the rows act on (export's
  // `entry_html`), with `<folder>/index.html` as a stand-in when there is none
  // so the folder is still what the rows resolve. The server's answer is
  // os.path.abspath — backslashes on Windows — and the hook derives the
  // folder with a "/" split, so it goes through the same drive-letter-only
  // normalisation the file surface applies before comparing.
  //
  // Not on a snapshot (`appRowsEnabled`): `isEntry` is
  // answered false up front, so the hook contributes no app rows there.
  const entryFsPath = appEntryPath ? canonFsPath(appEntryPath) : null;
  const appRows = useAppActionRows({
    fsPath: entryFsPath ?? fsPath + "/index.html",
    isEntry: appRowsEnabled && entryFsPath !== null,
    // Open as App — the entry page under the chrome-free embed prefix, in a
    // new tab (the hook offers it only on an app). Only where this listing
    // owns the bar: a snapshot is not a page of its own to open.
    onOpenEmbed:
      ownsBarChrome && !remote && entryFsPath
        ? () => void window.open(embedUrlForFsPath(entryFsPath), "_blank", "noopener")
        : undefined,
  });
  // Share… / Download app on a listing ROW that is an app folder (not the
  // folder on screen, whose rows are the hook's). Flag read at render, used at
  // click.
  const appSharing = useAppShareOffered();

  // A canvas clone's own rows (lib/canvas-rows, shared with its canvas.toml).
  const canvasRows = (dir: string): Pick<RowKind, "open" | "share"> => canvasMenuRows(dir, home);
  // A canvas folder, by its shape.
  const folderCanvas = !remote && appRowsEnabled && !!canvasCloneOf(fsPath, fusedDir);

  // THE FOLDER MENU — one list, three surfaces (the kebab, the background
  // right-click, the crumb bar's right-click through `folderMenuRef`), and the
  // same list this folder's ROW shows in its parent (useFileOps.rowMenu).
  // Built per open, never memoised: Paste's enabled state tracks the clipboard
  // and the app rows track their probes. The arrangement is bar-menus'
  // entryMenu for the folder's kind; this only fills the rows.
  const buildFolderMenu = (surface: "bar" | "background" = "bar"): MenuEntry[] => {
    const own = folderGroups({ app: appRows.isEntry && !folderCanvas });
    // An S3 folder: the read-only rows alone — nothing local applies.
    if (remote) return entryMenu("plain", own);
    // A profile's folder: the profile's menu, as its row shows (D1742).
    const folderProfile = liveProfileAt(base);
    if (folderProfile) return entryMenu("profile", { ...profileMenuRows(folderProfile, profileRowOpts(base)), reveal: own.reveal });
    // A site's folder: a folder's menu, the site first, as its row shows.
    if (siteHere) return entryMenu("plain", { ...own, open: siteFolderRows(normDir(base)), rename: [], duplicate: [] });
    // The browser folder: New Folder… adds a profile (the Add profile dialog).
    if (inBrowserDir && profilesHere.live) {
      const create = own.create?.map((r) =>
        r !== "separator" && r.label === "New Folder…" ? { ...r, onClick: () => newFolderHere(base) } : r,
      );
      return entryMenu("plain", { ...own, create });
    }
    if (!folderCanvas && !appRows.isEntry) return entryMenu("plain", own);
    // An app or canvas: the kebab, the crumb bar and the background are one
    // list (owner, 2026-12-09), New Folder… · New File… · Paste included.
    const rows = {
      duplicate: own.duplicate,
      rename: own.rename,
      reveal: own.reveal,
      bot: own.bot,
      create: own.create,
      clipboard: own.clipboard,
    };
    if (folderCanvas) {
      // The full canvas list, its open rows included: the mode switch's
      // Canvas mode is a view of this folder, not these rows (owner,
      // 2026-12-14 — one canvas list on every surface).
      // Where the bar shows the Canvas | Listing switch, the switch is "Open
      // as Canvas" (owner, 2026-12-14).
      const { open, share } = canvasMenuRows(normDir(fsPath), home, { here: canvasModes });
      return entryMenu("canvas", { ...rows, open, share });
    }
    return entryMenu("app", { ...rows, open: appRows.openAs, share: appRows.share, settings: appRows.settings });
  };
  folderMenuRef.current = () => buildFolderMenu();

  // WHAT A RIGHT-CLICKED ROW IS, for its menu (useFileOps.rowMenu's RowKind):
  // the same kinds as the folder menu, so a folder's row and that folder's own
  // kebab agree. A canvas clone is known from its path; an app folder only
  // from the server (GET /api/apps/entry — the one entry rule), asked on the
  // right-click (row-kind-wait.ts: cached per path, asked from the press, a
  // late answer upgrading the open menu); the entry page of THIS folder is
  // known already (`appEntryPath`) and gets the folder's own app rows.
  // `needsEntry`: the rows whose kind waits on that answer.
  const entryCacheRef = useRef(makeEntryCache((path) => getAppEntry(path).then((r) => r.entry)));
  // A folder's app-ness is only as fresh as the listing that shows it: a new
  // listing (navigation, refresh, a dir-watch update) asks again.
  // An answer asked of an OLD listing (`listingGen` moved since the press)
  // is not trusted: the menu opens as a plain folder's, and a late upgrade is
  // dropped — the folder may have changed since. The menu itself still opens.
  const listingGen = useRef(0);
  useEffect(() => {
    entryCacheRef.current.clear();
    listingGen.current++;
  }, [fsPath, state, fusedDir]);
  const needsEntry = (row: { path: string; isDir: boolean }) =>
    !remote && appRowsEnabled && row.isDir && !canvasCloneOf(row.path, fusedDir) && !liveProfileAt(row.path) && !siteDirs.has(row.path);
  const rowKindFor = (row: RowCtx, entry: string | null): RowKind | undefined => {
    if (remote || !appRowsEnabled) return undefined;
    // An old site file; a site's folder, which the app names (no Rename, no
    // Duplicate: its chats and record are filed by it); a profile's folder
    // where profiles are live (D1742, D1816, lib/browser-rows).
    if (!row.isDir && isSiteName(row.name)) return { kind: "site", ...siteMenuRows(row.path) };
    if (row.isDir && siteDirs.has(row.path)) return { kind: "plain", open: siteFolderRows(row.path), app: { rename: [], duplicate: [] } };
    const rowProfile = row.isDir ? liveProfileAt(row.path) : null;
    if (rowProfile) return { kind: "profile", ...profileMenuRows(rowProfile, profileRowOpts(row.path)) };
    if (!row.isDir) {
      // A canvas clone's canvas.toml: the canvas's menu, acting on the folder
      // (as an app's index.html wears the app's).
      if (folderCanvas && row.path === join(normDir(fsPath), CANVAS_ENTRY)) {
        const own = folderGroups();
        return { kind: "canvasFile", ...canvasRows(normDir(fsPath)), app: { reveal: own.reveal, bot: own.bot } };
      }
      if (!appRows.isEntry || row.path !== entryFsPath) return undefined;
      const own = folderGroups({ app: true });
      return {
        kind: "appFile",
        open: [
          {
            label: "Open as App",
            icon: MenuIcons.open,
            onClick: () => void window.open(embedUrlForFsPath(row.path), "_blank", "noopener"),
          },
        ],
        share: appRows.share,
        settings: appRows.settings,
        // The app is this folder: its rename / duplicate / reveal / bot.
        app: { rename: own.rename, duplicate: own.duplicate, reveal: own.reveal, bot: own.bot },
      };
    }
    if (canvasCloneOf(row.path, fusedDir)) return { kind: "canvas", ...canvasRows(row.path) };
    if (!entry) return undefined;
    return { kind: "app", ...appMenuRows({ dir: row.path, name: row.name, entry, sharing: appSharing }) };
  };

  // A HABITUAL DOUBLE-CLICK NOW DOUBLE-OPENS, and this is the guard against it.
  // Single-click-open (D460) means the first press of what a lifetime of
  // double-clicking trained someone to do already navigates on its release —
  // and when that navigation is INTO A FOLDER, this same `Listing` instance
  // re-renders with the new `fsPath` rather than unmounting (shell/App.tsx
  // renders it unkeyed), so the second press of the habitual pair lands on
  // whatever row the NEW folder painted under a cursor that has not moved —
  // and opens THAT, which nobody asked for and nothing about it looks like a
  // mistake to whoever it happens to.
  //
  // Set only from the RELEASE that actually opened something (onRowPointerUp
  // below), and checked at the top of both press paths — this component's own
  // onRowPointerDown, and useMarquee's capture-phase arbiter, which runs
  // BEFORE it and has to honour the same window itself (drag-drop's
  // `pressIsSuppressed`) or a press this ref is about to make inert still
  // reaches it and starts a real move-drag. Neither reads select, toggle, or
  // extend for it, because the whole point is that this press should not be
  // read as an action on this (freshly rendered, unrelated) row at all. A
  // plain timestamp compared against `Date.now()` rather than a timer:
  // nothing has to be scheduled or cleared, and a press that never comes
  // finds the ref simply stale.
  //
  // The window is the same rough length a native double-click's is — long
  // enough to catch the habitual second click, short enough that a genuinely
  // deliberate fast click a folder-hop later is the rare cost, not the norm.
  //
  // THIS IS NOT A DOUBLE-CLICK TIMER RESTORED FOR ITS OWN SAKE — there is
  // still no delay before a plain press's own release opens IT (D460's whole
  // point stands: nothing here waits to see if a second click arrives before
  // acting on the first). It exists purely to absorb the SECOND press of a
  // pair that a habit built for the old model still sends, aimed at a row
  // that just changed out from under it.
  const OPEN_SUPPRESS_MS = 400;
  const suppressPressUntilRef = useRef(0);

  // Drag-to-move. The selection is passed in RENDERED order (selectedRows), so
  // dragging a row that is part of it carries the whole thing top-to-bottom.
  // Rows carry no drag handlers: they declare what they ACCEPT with the
  // data-fs-drop-* attributes below, and the gesture itself is pointer-driven
  // (listing/row-drag.ts).
  const { startMoveDrag } = useRowDrag({
    selectedPaths: useMemo(() => selectedRows.map((r) => r.path), [selectedRows]),
    rowCtxByPath,
    scrollRef,
    onMove: doMove,
  });

  // The listing's ONE press arbiter, in the capture phase (see the wiring on the
  // scroller below). It decides sweep-versus-move from a snapshot of the
  // selection taken before the press can change it, then either sweeps here or
  // hands the move-drag over.
  //
  // The sweep writes through the ONE selection model that clicks and the
  // keyboard use (selectPaths above) — no parallel store, no second `?sel=`
  // writer — and it draws nothing: the rows lighting up as the pointer crosses
  // them is the feedback, which is precisely what made the old rubber band
  // redundant.
  const { onPointerDownCapture: onListingPointerDownCapture } = useMarquee({
    scrollRef,
    navRows,
    selectedPaths: sel.paths,
    selectPaths,
    // Nothing in a bucket can be moved: a press that would drag sweeps nothing
    // and moves nothing (the click, the selection and the sweep are unchanged).
    startMoveDrag: remote ? () => {} : startMoveDrag,
    suppressPressUntilRef,
  });

  useListingShortcuts({
    base,
    clipboard,
    selectedRows,
    leadRow,
    searchInputRef,
    overlayOpenRef,
    doPaste,
    doUndo,
    doRedo,
    // A site file is not renamed or duplicated in the app (D1742 default D9).
    doDuplicate: (rows: RowCtx[]) => doDuplicate(rows.filter((r) => r.isDir || !isSiteName(r.name))),
    doTrash,
    startRename: (row: RowCtx) => {
      if (!row.isDir && isSiteName(row.name)) return;
      startRename(row);
    },
    startNewFolder: newFolderHere,
    // `globalKeys` defaults to true (useListingShortcuts.ts) for the same
    // reason as the selection hook's call above.
  });

  // Mouse selection on a row — SELECTION ONLY, never navigation, and decided
  // on the PRESS:
  //   • Shift+press  — select the contiguous range anchor..row (rendered order);
  //   • Mod+press    — toggle this row in/out and re-anchor on it;
  //   • plain press  — select this row alone;
  //   • plain press already inside a MULTI-selection — nothing yet; see
  //     onRowPointerUp.
  // Which of the four a gesture means is listing/selection's rowPressAction,
  // where the model and the reason it hangs off pointerdown are written down
  // and tested. In short: rows are drag sources, a draggable element does not
  // reliably deliver the `click` after the press, and every selection path in
  // this listing used to hang off exactly that click.
  //
  // Left button only. The right button belongs to the context menu, which does
  // its own selection handling (openRowMenu below), and the middle button is
  // the browser's.
  const pressRef = useRef<{
    path: string;
    x: number;
    y: number;
    action: RowPressAction;
  } | null>(null);

  const onRowPointerDown = (e: React.PointerEvent, path: string, isDir: boolean) => {
    // A right-click's press: start asking whether the folder is an app now, so
    // the answer is usually in before its contextmenu event asks for it.
    if ((e.button === 2 || (e.button === 0 && e.ctrlKey)) && needsEntry({ path, isDir })) {
      void entryCacheRef.current.get(path);
    }
    if (e.button !== 0) return;
    if (Date.now() < suppressPressUntilRef.current) return;
    const action = rowPressAction({
      mod: isMod(e),
      shift: e.shiftKey,
      inMultiSelection: selectedSet.has(path) && sel.paths.length > 1,
    });
    // Recorded for EVERY press, not only the deferred one: the release measures
    // how far the pointer travelled, and in an EMBEDDED listing it also OPENS —
    // which it may do only for a press this handler read as plain. The decided
    // action rides along rather than the raw modifiers, so the release can never
    // disagree with the press about which of the four gestures this was.
    pressRef.current = { path, x: e.clientX, y: e.clientY, action };
    if (action === "defer") return;
    if (action === "select") {
      selectOnly(path);
      return;
    }
    collapseNativeSelection();
    if (action === "extend") extendTo(path);
    else toggleSelected(path);
  };

  // SINGLE CLICK OPENS — in every listing, at every window width (D460). A
  // plain press SELECTS (onRowPointerDown above); the matching RELEASE OPENS,
  // provided the press never left the row (no drag, no sweep). Only a PLAIN
  // press opens: Shift and Mod still mean range and toggle, never navigation,
  // so a modified click keeps building a selection instead of taking the user
  // somewhere.
  //
  // This used to be gated to an EMBEDDED listing only (the preview pane's own
  // `_listing` mode) while every other listing waited for a double-click. The
  // gate existed because a plain click had a second job to protect: the pane
  // used to follow the SELECTION, so a click that navigated away would have
  // made a row's own preview unreachable, and a folder was worst hit of all
  // (FS-11's old text). D460 removed that coupling — the pane now shows the
  // open folder's own companions and never the selection — so there is nothing
  // left to protect, and the single-click model that already worked in the
  // pane extends to every listing.
  const openOnRelease = (action: RowPressAction) =>
    action === "select" || action === "defer";

  // The deferred half: a plain press inside a multi-selection collapses onto
  // the pressed row when the button comes up, and ONLY if the press stayed
  // still. If it travelled, it was a drag of the whole selection (or a sweep)
  // and the selection is not ours to change.
  //
  // The distance test reuses the sweep's own slop rather than introducing a
  // second threshold — one number decides press-versus-gesture everywhere. A
  // press that became a native drag usually never delivers a pointerup at all,
  // so this mostly does not run in that case; the slop covers the rest,
  // including a drag the user cancelled.
  //
  // The release is also where every listing OPENS on a single click
  // (openOnRelease above). Both halves want the same two facts — same row, press
  // stayed still — so they share the one handler and the one slop test.
  const onRowPointerUp = (e: React.PointerEvent, path: string) => {
    // The zero-match glob-broadening offer row (Listing.tsx's settled-empty
    // body branch below) is not a real row: it has no `pressRef`/press-slop
    // tracking, no `rowCtxByPath` entry, and must never call `selectOnly`
    // (there is nothing to select — see useListingSelection.ts's own
    // `zeroMatchOffer` prop for the Enter half of this same branch). It only
    // wires `onPointerUp`, so this check has to come before the `pressRef`
    // read below, which the offer row never populated in the first place.
    if (isZeroMatchOfferPath(path)) {
      // Same guard every real row's press already gets (onRowPointerDown,
      // above): a right-click or middle-click landing on this row must not
      // rerun the broadened search, and a right-click also has its own job
      // — opening the background context menu — that this would otherwise
      // step on.
      if (e.button !== 0) return;
      rerunBroadenedSearch();
      return;
    }
    const press = pressRef.current;
    pressRef.current = null;
    if (!press || press.path !== path) return;
    if (passedDragSlop({ x: press.x, y: press.y }, { x: e.clientX, y: e.clientY })) return;
    if (press.action === "defer") selectOnly(path);
    if (openOnRelease(press.action)) {
      const row = rowCtxByPath.get(path);
      if (row) {
        // Arm the double-click guard above BEFORE navigating: the point is to
        // catch the habitual second press, which can arrive before this
        // function returns on a fast enough click.
        suppressPressUntilRef.current = Date.now() + OPEN_SUPPRESS_MS;
        navigate(row.path, { isDir: row.isDir });
      }
    }
  };

  // Kill the browser's own text selection for a Shift/Mod press.
  //
  // `user-select: none` on tr.row (shell.css) is necessary but NOT sufficient:
  // it makes the row's own text unselectable, yet a Shift+click still sets a
  // selection ENDPOINT, so the browser happily paints a range anchored at
  // whatever selectable text was last clicked (a crumb, the search box,
  // anything outside the table) straight across the listing.
  //
  // This used to be `preventDefault()` on the MOUSEDOWN, which is the earliest
  // moment and stops a range being started or extended at all. It stopped being
  // safe when rows became DRAG SOURCES. Cancelling a mousedown's default on a
  // draggable element is how a drag is cancelled, and on WebKit the `click`
  // that would have followed does not arrive either — so Shift/Mod+click ran
  // this handler and then nothing else, no range was extended, no row toggled,
  // and multi-select was silently dead. A plain click never took this branch,
  // which is exactly the shape the bug was reported in ("multi folder selection
  // using mouse doesn't work anymore").
  //
  // The click-suppression half of that is reported behaviour, not something
  // this codebase can demonstrate: synthesising a modified NATIVE click is
  // outside what the available tooling can do. Which is the other reason the
  // fix is shaped this way — it does not depend on the mechanism being what we
  // think it is. Nothing here cancels a mousedown default any more, so whatever
  // that default does to the click is no longer our business.
  //
  // So the suppression moved off the mousedown default and onto the two places
  // that do not fight the drag:
  //   • `selectstart` on the scroller (registered natively below — React has no
  //     synthetic event for it), which is the browser's own "a selection is
  //     about to begin/extend here" hook and cancels it without touching the
  //     mousedown;
  //   • collapsing any existing range when a modified press lands
  //     (onRowPointerDown), so a range anchored OUTSIDE the listing has nothing
  //     to paint from.
  const collapseNativeSelection = () => {
    const winSel = window.getSelection();
    if (winSel && !winSel.isCollapsed) winSel.removeAllRanges();
  };

  // A press on the empty background (not a row) clears the selection. This is
  // a POINTERDOWN, not a click, and that is load-bearing: the marquee captures
  // the pointer on row presses, and capture retargets the pointerup — so the
  // browser computes the follow-up click's target as the SCROLLER for a press
  // that plainly landed on a row. A click handler here read those as
  // background clicks and un-selected every row the moment it was selected
  // (and ate double-click-to-open with it). The pointerdown still carries the
  // press's true target. Modified presses pass through untouched: a
  // Shift/Cmd sweep from the background unions with the selection it started
  // over (useMarquee snapshots `base` in the capture phase, before this runs —
  // and a bare sweep replaces the selection anyway, so clearing first changes
  // nothing for it).
  const onBackgroundPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (e.shiftKey || e.metaKey || e.ctrlKey) return;
    const target = e.target as HTMLElement;
    if (
      target !== scrollRef.current &&
      target.tagName !== "TBODY" &&
      target.tagName !== "TABLE"
    ) {
      return;
    }
    // A scrollbar press also targets the scroller; scrolling a long listing
    // must not throw the selection away. The gutters live between the client
    // box and the border box, so a press past clientWidth/clientHeight is on
    // a scrollbar, not the background.
    if (target === scrollRef.current) {
      const { offsetX, offsetY } = e.nativeEvent;
      if (offsetX >= target.clientWidth || offsetY >= target.clientHeight) return;
    }
    selectPaths([]);
  };

  // Right-clicking INSIDE an existing multi-row selection keeps it and acts on
  // the whole thing (Finder/Explorer behaviour); right-clicking anywhere else
  // collapses the selection onto that row first.
  // The row's kind may take a server answer (rowKindFor); a newer right-click
  // (or the background's) supersedes one still waiting for it.
  // Anything a native menu would close on also cancels one still waiting —
  // Escape, a press or scroll outside an open menu, the window losing focus,
  // a navigation — or it would pop up after the reader had moved on.
  const rowMenuSeq = useRef(0);
  useEffect(() => {
    rowMenuSeq.current++;
  }, [fsPath]);
  // The menu on screen right now, for a late upgrade's "is mine still up?".
  const menuNowRef = useRef(menu);
  menuNowRef.current = menu;
  // ContextMenu's key: bumped by a late upgrade (below).
  const [menuGen, setMenuGen] = useState(0);
  useEffect(() => {
    const cancel = () => rowMenuSeq.current++;
    // The open menu's own rows (ContextMenu, portaled) are not "elsewhere":
    // scrolling its submenu or pressing one of its rows must not cancel the
    // late upgrade of the menu being used.
    const outside = (e: Event) => !(e.target instanceof Element && e.target.closest(".context-menu"));
    // Escape, or a shortcut (a modified key) pressed outside the menu — one
    // that opens a dialog (New Folder…) would otherwise get the late menu
    // mounted over it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
      else if (
        (e.metaKey || e.ctrlKey || e.altKey) &&
        !["Meta", "Control", "Alt", "Shift"].includes(e.key) &&
        outside(e)
      )
        cancel();
    };
    // A right-click anywhere (the crumb bar's, the background's, another
    // row's) is a newer menu: captured, so it lands before openRowMenu's own
    // bump. A press is a left one (a secondary press is that right-click's).
    const onDown = (e: PointerEvent) => {
      if (e.button === 0 && !e.ctrlKey && outside(e)) cancel();
    };
    const onScroll = (e: Event) => {
      if (outside(e)) cancel();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("contextmenu", cancel, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("contextmenu", cancel, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", cancel);
      window.removeEventListener("blur", cancel);
      rowMenuSeq.current++;
    };
  }, []);
  const openRowMenu = (e: React.MouseEvent, row: RowCtx) => {
    e.preventDefault();
    e.stopPropagation(); // don't also open the background menu
    const inSelection = sel.paths.includes(row.path);
    const rows = inSelection && selectedRows.length > 1 ? selectedRows : [row];
    if (!inSelection) selectOnly(row.path);
    const { clientX: x, clientY: y } = e;
    const seq = ++rowMenuSeq.current;
    if (rows.length > 1) {
      setMenu({ x, y, items: rowMenu(row, rows) });
      return;
    }
    if (!needsEntry(row)) {
      setMenu({ x, y, items: rowMenu(row, rows, rowKindFor(row, null)) });
      return;
    }
    let shown: { x: number; y: number; items: MenuEntry[] } | null = null;
    const gen = listingGen.current;
    awaitRowEntry(
      entryCacheRef.current.get(row.path),
      ROW_KIND_WAIT_MS,
      () => seq === rowMenuSeq.current,
      (entry, late) => {
        const stale = gen !== listingGen.current;
        if (late && stale) return;
        const items = rowMenu(row, rows, rowKindFor(row, stale ? null : entry));
        // Late: upgrade THIS menu while it is up — never reopen a closed one
        // or rewrite another surface's.
        if (late && (shown === null || menuNowRef.current !== shown)) return;
        shown = { x, y, items };
        setMenu(shown);
        // The upgrade inserts rows, so a flyout the fallback had open would
        // now sit against another row's index: the menu mounts afresh.
        if (late) setMenuGen((g) => g + 1);
      },
    );
  };

  // Fires only for the listing background (rows stopPropagation above). Opens
  // THE folder menu — the same list the kebab and the crumb bar open.
  const openBackgroundMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    rowMenuSeq.current++;
    setMenu({ x: e.clientX, y: e.clientY, items: buildFolderMenu("background") });
  };

  // --- table body -----------------------------------------------------------

  let body: React.ReactNode;
  // Column headers describe columns of data; over an empty folder they label
  // nothing and just push the "Empty directory" message down (most visible in
  // the preview pane, where NAME/SIZE/MODIFIED sat above one line of text).
  // Set by the empty branch below, read by the <thead> render.
  let emptyDir = false;
  // `showsSearchHits` (computed above, alongside the search hooks) is read
  // here by the column count, the <thead>, the body branch, and the
  // match-count chip together so the four can never disagree.
  // Every row that spans the table, in the mode it is being rendered for
  // (listing/types columnCount): three columns normally, one while showing
  // search hits.
  const cols = columnCount(showsSearchHits);
  if (showsSearchHits) {
    if (searchState.status === "error") {
      body = (
        <tr>
          <td colSpan={cols} className="status-message error">
            Search failed: {searchState.message}
          </td>
        </tr>
      );
    } else if (displayHits.length) {
      // Rows exist: the settled ranking for this query, or (never-blank) the
      // previous query's rows standing in while the next answer is in flight.
      body = (
        <>
          {visibleHits.map(({ entry, positions }) => {
            const childPath = searchBase + "/" + entry.rel;
            return (
              <tr
                key={entry.rel}
                data-flip-key={childPath}
                /* What this row ACCEPTS, for the pointer drag's hit test
                   (listing/row-drag.ts). Not a drag SOURCE: where a drag may
                   start is decided once, at pointerdown, by the arbiter. */
                data-fs-drop-path={childPath}
                data-fs-drop-dir={entry.is_dir ? "1" : "0"}
                className={
                  "row" +
                  (selectedSet.has(childPath) ? " selected" : "") +
                  // Marker only (no styling of its own): the lead row is what
                  // the scroll-into-view effect tracks.
                  (childPath === selectedPath ? " lead" : "") +
                  (cutSet.has(childPath) ? " cut" : "") +
                  (copiedSet.has(childPath) ? " copied" : "")
                }
                onPointerDown={(e) => onRowPointerDown(e, childPath, entry.is_dir)}
                onPointerUp={(e) => onRowPointerUp(e, childPath)}
                onContextMenu={(e) =>
                  openRowMenu(e, {
                    path: childPath,
                    name: entry.rel.split("/").pop() ?? entry.rel,
                    isDir: entry.is_dir,
                    parentDir: dirname(childPath),
                  })
                }
              >
                <td className="name">
                  {/* The span hugs the icon+name so a long name ellipsizes
                      inside it, AND it is the row's drag SOURCE: the item is
                      its own name cell, so a press here starts a move-drag
                      whether or not the row was already selected, and a press
                      anywhere else in the row is marquee ground instead
                      (useMarquee's pressedRow, drag-drop's pressStartsDrag). */}
                  <span className="row-handle" data-fs-drag-handle="1">
                    <span className="icon">
                      {entryIcon(
                        entry.rel.split("/").pop() ?? entry.rel,
                        entry.is_dir,
                        childPath,
                      )}
                    </span>
                    <span className="search-path">
                      {renderHighlightPath(entry.is_dir ? entry.rel : siteLabel(entry.rel), positions)}
                    </span>
                  </span>
                  {/* Guaranteed sweep-start strip — see explorer.css's
                      .sweep-anchor comment. Before ClipMark in the DOM so a
                      cut/copied badge, when present, still wins the overlap
                      at the very right edge. */}
                  <span className="sweep-anchor" aria-hidden="true" />
                  <ClipMark
                    cut={cutSet.has(childPath)}
                    copied={copiedSet.has(childPath)}
                  />
                </td>
                {/* No size/modified cells: a hit's cell holds a whole rel
                    path, and the two fixed-width columns were spending a
                    third of the table on values nobody searches by. */}
              </tr>
            );
          })}
          {cappedAway > 0 && (
            /* No sentinel and no "load more": past the top hundred a fuzzy
               rank stops being useful, so the answer is a better query. The
               count in the search chip carries the real total. */
            <tr>
              <td colSpan={cols} className="status-message">
                {cappedAway.toLocaleString()} more match
                {cappedAway === 1 ? "" : "es"} not shown
              </td>
            </tr>
          )}
        </>
      );
    } else if (scanPending || searchState.status === "pending") {
      // Nothing to show yet: either the folder is being scanned on demand
      // (listing/index-source) or the request is simply in flight. Without
      // this, an empty answer would render as a confident "No matches" for a
      // moment on every keystroke.
      body = (
        <tr>
          <td colSpan={cols} className="status-message">
            Searching…
          </td>
        </tr>
      );
    } else {
      // A settled, empty answer. `reason` is only ever non-"" when the index
      // could not cover this folder at all (mount / package / ignored /
      // disabled / no Full Disk Access / still building / gave up waiting) —
      // "No matches" on its own would blame the user's files for the app's
      // state in every one of those cases. `EmptyResultMessage` (below) is
      // the render for each of those, sharing `indexGap`'s classification and
      // copy with the home page's own search box rather than inventing new
      // wording for the same states.
      body =
        broadenOffer !== null ? (
          // The glob-broadening offer: reads as an offer, not a matched
          // file, by reusing this same `status-message` row shape (already
          // the treatment for every OTHER non-file row above — "Searching…",
          // the capped-away count) rather than a `fh-row`. Deliberately
          // brief: it does not echo the original query back (that's what
          // "given search term" stands in for) and does not name which
          // dimension the offered pattern relaxes — both would make this
          // row long enough to be the very thing finding 5's wrap fix has
          // to catch at a narrow pane. glob-broaden.ts's rung label still
          // exists and is still ordered and named there — it just isn't
          // rendered here. Wired through `onRowPointerUp` (the same call
          // site every real row activates from) with the reserved sentinel
          // path rather than a parallel click handler — see
          // zero-match-offer.ts.
          <tr className="zero-match-offer-row">
            <td colSpan={cols} className="status-message">
              <span className="zero-match-offer">
                <span className="zero-match-offer-text">
                  No matches for given search term. Widen instead to:{" "}
              <button
                type="button"
                className="fh-link-button"
                onPointerUp={(e) => onRowPointerUp(e, ZERO_MATCH_OFFER_PATH)}
                onPointerDown={(e) => {
                  // Only `onPointerUp` is wired (see onRowPointerUp's own
                  // sentinel branch, above) — but a bare click still fires
                  // pointerdown first, and leaving it unhandled would let
                  // the press fall through to whatever native default a
                  // `<button>` inside this table carries. Nothing else here
                  // reads pointerdown for this row (no pressRef entry is
                  // ever created for the sentinel path), so this only needs
                  // to stop that default, not track anything.
                  e.preventDefault();
                }}
                onClick={(e) => {
                  // A focused button never satisfies useListingSelection's
                  // `navActive` (search input or document body/root only),
                  // so a keyboard Tab+Enter/Space never reaches the
                  // document-level Enter handler's own offer branch — this
                  // is the one path that lets keyboard activation work at
                  // all. A pointer interaction is already handled by
                  // `onPointerUp` above; this must not run a second time for
                  // one. `detail` is the click count a pointer device
                  // reports (always >= 1) — a keyboard-synthesized click
                  // reports 0, which is the one case `onPointerUp` never
                  // sees at all (no pointer events fire for it).
                  if (e.detail !== 0) return;
                  rerunBroadenedSearch();
                }}
              >
                <strong>{broadenOffer.pattern}</strong>
              </button>
                </span>
                {/* The dropdown's own `↵` vocabulary
                    (`.listing-completion-hint`), on the one row in the body
                    that Enter acts on. Without it the offer states a pattern
                    and leaves the reader to guess there is a way to run it —
                    and the row carries no other affordance, since the
                    highlight it wears is a colour, not a control. */}
                <span className="listing-completion-hint" aria-hidden="true">
                  ↵
                </span>
              </span>
            </td>
          </tr>
        ) : (
          <tr>
            <td colSpan={cols} className="status-message">
              <EmptyResultMessage
                reason={reason}
                scanning={indexScan === null ? null : indexScan.scanning}
                ourScanRunning={ourScanRunning}
                filesScanned={indexScan?.files ?? 0}
              />
            </td>
          </tr>
        );
    }
  } else if (state.status === "loading") {
    body = skeletonRows(8);
  } else if (state.status === "error") {
    // In the provisional scaffold phase a list failure is most likely a stale
    // dir hint pointing at a file (its /api/fs/list 404s); suppress the hard
    // error and show the neutral loading skeleton — stat is still resolving and
    // will replace this scaffold with the correct file view. Post-stat
    // (committed render), a genuine list failure surfaces normally.
    //
    // A REFUSED read (403 — macOS TCC, mode bits) is not a failure of ours to
    // report in red: it gets the plain access card with the Full Disk Access
    // strip, so the fix sits where the error is (AccessDenied.tsx).
    body = provisional ? (
      skeletonRows(8)
    ) : isAccessDenied({ status: state.httpStatus, message: state.message }) ? (
      <tr>
        <td colSpan={cols} className="status-message">
          <AccessDenied path={fsPath} />
        </td>
      </tr>
    ) : (
      <tr>
        <td colSpan={cols} className="status-message error">
          Failed to list {fsPath}: {state.message}
        </td>
      </tr>
    );
  } else {
    const rows = sortedEntries.map((entry) => {
      const childPath = base + "/" + entry.name;
      return (
        <tr
          key={entry.name}
          data-flip-key={childPath}
          /* See the search-hit row above: what this row ACCEPTS, never where a
             drag may start. */
          data-fs-drop-path={childPath}
          data-fs-drop-dir={entry.is_dir ? "1" : "0"}
          className={
            (entry.ignored ? "row ignored" : "row") +
            gitRowClass(entry.git) + // git tints the NAME, not the row
            (newNames.has(entry.name) ? " row-new" : "") + // brief dir-watch tint
            (selectedSet.has(childPath) ? " selected" : "") +
            (childPath === selectedPath ? " lead" : "") + // scroll-into-view marker
            (cutSet.has(childPath) ? " cut" : "") +
            (copiedSet.has(childPath) ? " copied" : "")
          }
          onPointerDown={(e) => onRowPointerDown(e, childPath, entry.is_dir)}
          onPointerUp={(e) => onRowPointerUp(e, childPath)}
          onContextMenu={(e) =>
            openRowMenu(e, {
              path: childPath,
              name: entry.name,
              isDir: entry.is_dir,
              parentDir: base,
            })
          }
        >
          <td className="name">
            {/* The item's drag source — see the search-hit row above. */}
            <span className="row-handle" data-fs-drag-handle="1">
              <span className="icon">
                {entryIcon(entry.name, entry.is_dir, childPath)}
              </span>
              {/* Its own span so a row hover can underline the name alone
                  (explorer.css, tr.row:hover .name-text) — the one thing in
                  an otherwise-plain row a hover singles out as "go here". */}
              <span className="name-text">{entry.is_dir ? entry.name : siteLabel(entry.name)}</span>
            </span>
            <GitMark status={entry.git} />
            <GitAheadMark count={entry.git_ahead} status={entry.git} />
            {/* Guaranteed sweep-start strip — see explorer.css's
                .sweep-anchor comment. Before ClipMark in the DOM so a
                cut/copied badge, when present, still wins the overlap at
                the very right edge. */}
            <span className="sweep-anchor" aria-hidden="true" />
            <ClipMark
              cut={cutSet.has(childPath)}
              copied={copiedSet.has(childPath)}
            />
          </td>
          {/* A local folder's size is its inode's, not its contents': blank. An S3
              folder's is its whole subtree's, summed from the index. */}
          <td className="size">{entry.is_dir && !remote ? "" : formatSize(entry.size)}</td>
          <td className="mtime" title={formatMtimeFull(entry.mtime)}>
            {formatMtime(entry.mtime)}
          </td>
        </tr>
      );
    });
    // A truncated listing gets a slim banner row after the entries: the
    // directory has more than the server cap. On the resumable S3-direct route
    // (cursor non-null) it carries a Load more button that appends the next
    // page; otherwise it just states the listing is partial.
    const banner = state.truncated ? (
      <tr key="__truncated__" className="listing-truncated">
        <td colSpan={cols} className="status-message">
          Showing first {sortedEntries.length} entries — directory listing is
          partial.
          {state.cursor && (
            <button
              type="button"
              className="listing-load-more"
              disabled={loadingMore}
              onClick={loadMore}
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          )}
        </td>
      </tr>
    ) : null;
    emptyDir = !rows.length && !banner;
    body = emptyDir ? (
      <tr>
        {siteHere ? (
          // A site with no files of its own yet shows the site, not a blank list.
          <td colSpan={cols} className="whitespace-normal">
            <SiteCard path={normDir(base)} onOpen={(url, data) => openSiteInTab(url, data.profile?.id ?? null)} />
          </td>
        ) : (
          <td colSpan={cols} className="status-message">
            Empty directory
          </td>
        )}
      </tr>
    ) : (
      <>
        {rows}
        {banner}
      </>
    );
  }

  // The banner that used to
  // sit here — "press Enter to open that folder and search" for an
  // uncommitted path-shaped/escaping query, or the "No such file or
  // folder" refusal for one already committed and missing — is gone. Both
  // moved into SearchField.tsx's own completion dropdown as rows
  // (search-action-rows.ts's `searchAffordance`), which is exactly where
  // the rest of this spec's guidance is moving TO, not a special case of
  // its own any more. Removing it also gets the file list its full height
  // back — the banner pushed every row down by one.

  // --- search match count (inline in the search row) ------------------------
  //
  // Two strings per state: a TERSE one to show and the full sentence to say.
  // The chip is pinned inside the input's right edge, so every character it
  // spends is a character the query cannot use — and since the row moved up
  // into the crumb bar (search-slot.ts) it is competing with the path as well.
  // "1,204 matches · 45,110 scanned…" was most of a narrow box, so the chip
  // stays terse everywhere it can: compact notation for the count, and the
  // "top N of M" branch names its own numbers well enough without a noun.
  // The plain branch, though, is two bare numbers once a latency or caveat
  // suffix joins it (e.g. "10 · 45 ms"), which reads as unrelated figures —
  // so it alone carries "matches", pluralised off the raw hit count. The full
  // sentence (`resultCountLabel`) stays in the title and the aria-label.
  const compact = (n: number) =>
    n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 });

  let searchCount: string | null = null;
  let searchCountFull: string | undefined;
  // The count and the caveat/latency are threaded to SearchField.tsx as two
  // SEPARATE values, not one pre-joined string, so it can render them as two
  // elements and degrade the detail first at a narrow width (see explorer.css's
  // container-query rules on `.listing-search-count-*`) instead of hiding the
  // whole pin — the count is the most useful part of it, so it should be the
  // last thing to go. `searchCountFull` (the title/aria-label sentence) is
  // unaffected — it is never truncated, only the VISIBLE chip is.
  let searchCountDetail: string | null = null;
  // The chip's reserved width covers a match count; the scan caveat makes it
  // longer, so the input reserves more while one is running.
  let widePin = false;
  if (showsSearchHits && searchState.status === "ok") {
    // A truncated rank (server per-query cap) means `hits` undercounts the
    // real tree. Signal that without new UI: a "+" on the number plus a
    // tooltip. Terse form for the chip, full sentence for title/aria. Past the
    // display cap the chip has to own up to it — "top 100 of 4.9K+" — because
    // the rendered list stops at the cap while the count keeps reporting the
    // whole ranking. The cap itself stays out of this file (result-cap.ts
    // owns it): `cappedAway` says whether it bit, `visibleHits` says how many
    // rows show.
    const suffix = searchState.truncated ? "+" : "";
    searchCount =
      cappedAway > 0
        ? `top ${visibleHits.length} of ${compact(hits.length)}${suffix}`
        : `${compact(hits.length)}${suffix} match${hits.length === 1 ? "" : "es"}`;
    searchCountFull = resultCountLabel(hits.length, searchState.truncated, mode);
  }

  // --- index scan caveat ----------------------------------------------------
  // Folded into the status chip rather than added beside it: the chip is
  // absolutely pinned inside the input, so a second element in that row would
  // have to compete with it for the same few pixels on a narrow pane. Both
  // facts are about the same search, and one line says both. Which message
  // appears is a claim about how far the results can be trusted, so it lives
  // in a pure, tested helper (listing/index-caveat).
  // `pending` is the listing's `requestComing`: an answer is on its way —
  // scheduled, or already in flight — which is not the same claim as the
  // rows being stuck (listing/index-caveat).
  const caveat = showsSearchHits
    ? searchCaveat(indexScan, { behind, pending: requestComing, rescanPending, failed: requestFailed })
    : null;
  if (caveat) {
    searchCountDetail = caveat.note;
    searchCountFull = caveat.title;
    widePin = true;
  } else if (searchState.status === "ok" && searchCount !== null) {
    // Decision 10: the latency readout home's box already shows beside its
    // own count (formatElapsed, home-search.ts) — reused rather than
    // reimplemented so the two boxes speak the same units. Only alongside a
    // SETTLED count, and only once nothing above has already folded a
    // caveat into the chip: `behind` (a stale count) always produces one
    // (index-caveat.ts), so this branch only runs when the count is both
    // present and current — a stale count paired with a fresh latency
    // figure would describe two different requests.
    const elapsed = formatElapsed(searchState.elapsedMs);
    searchCountDetail = elapsed;
    searchCountFull = `${searchCountFull} · ${elapsed}`;
    widePin = true;
  }

  // Is anything pinned inside the search input right now? Mirrors the chip
  // conditions in the render below; drives the input's right padding, so an
  // idle box gives its whole width to the placeholder. `searchCountDetail`
  // is checked on its own, not just alongside `searchCount` (code review,
  // 2026-09-10): a caveat with no settled count yet — "indexing…", "search
  // failed" — still pins the chip, so the padding has to reserve room for
  // it even though `searchCount` itself is still null.
  const hasPin =
    (searching && spinner) ||
    searchCount !== null ||
    searchCountDetail !== null;

  // The status strip's inputs. A search hit carries no size (the comment on
  // its row explains why), so the byte sum is only ever taken over the plain
  // listing — statusLine's own "searching" branch never reads either number.
  //
  // ITEM 11 (running-screen review, 2026-09-10) folded ITEM 6 into this
  // same predicate, so there is now exactly one reason for `showsSearchHits`
  // to appear down here rather than the two half-reasons an earlier
  // `showsSearchFooter` alias used to carry: it decides whether search hits
  // (sizeless) or the folder's own rows (sized) are what the strip is
  // summing. `statusLine`'s own "searching" branch handles the rest —
  // ITEM 6's fix (a gated, uncommitted query is NOT `showsSearchHits`, so it
  // falls back to the folder's own honest item count) and ITEM 11's fix (a
  // search with nothing selected returns `null` — no line, not "0 matches"
  // — since the box's own pinned chip already reports the match count and
  // this strip's only remaining job is the SELECTION the chip says nothing
  // about) both live in that one function, not here.
  let selectedBytes = 0;
  let selectedFolders = 0;
  if (!showsSearchHits) {
    for (const entry of sortedEntries) {
      if (!selectedSet.has(base + "/" + entry.name)) continue;
      if (entry.is_dir) selectedFolders++;
      else selectedBytes += entry.size ?? 0;
    }
  }
  const statusText = statusLine({
    total: sortedEntries.length,
    selected: sel.paths.length,
    selectedBytes,
    folderCount: selectedFolders,
    truncated: state.status === "ok" && state.truncated,
    searching: showsSearchHits,
    // The CAPPED, on-screen count (`visibleHits`, result-cap.ts's capHits),
    // not the raw match total (`hits.length`): a selection can only ever
    // include rows the body actually rendered, and the search box's own
    // pinned chip already owns up to the "top 100 of 4.9K" split when the
    // cap bites (searchCount above) — this line must not restate the bigger,
    // unreachable number as the selection's denominator.
    visibleHits: visibleHits.length,
  });

  return (
    <div className="listing">
      <div className="listing-split">
        <div className="listing-main">
          {/* The one piece of chrome `_snapshot` adds: everywhere else the
              state is invisible by design (the plan's decisions log), but a
              listing has no per-row "as of" heading the way a content pane's
              template does, so silently showing a frozen tree with no
              explanation would read as a bug, not a feature. */}
          {inSnapshot && resolvedSnapshot && (
            <div className="listing-snapshot-banner">
              Showing this folder as of commit{" "}
              <span className="listing-snapshot-sha">
                {shortSha(resolvedSnapshot.sha)}
              </span>
              .
              <button
                type="button"
                className="listing-snapshot-back"
                onClick={backToLive}
              >
                Back to live
              </button>
            </div>
          )}
          {inSearchSlot(
            barSearchSlot,
            /* `searching` (a non-empty query) is what tells the crumb bar to
               stand the crumbs down and give the row its whole width — see
               #breadcrumb:has(.listing-search.searching) in explorer.css.
               Nothing to hand upward: the row is portaled INTO the bar, so a
               class on the row is already inside the bar's subtree.
               SearchField owns the box's own markup; this Listing supplies
               its OWN search state (this is the folder host — it answers
               the rows below with the same query) and the row's trailing
               chrome (the kebab) as children, which a
               file host's own SearchField call has none of. */
            <SearchField
              active={ownsBarChrome}
              searchInputRef={searchInputRef}
              fsPath={fsPath}
              home={home}
              query={query}
              q={q}
              setQuery={setQuery}
              searching={searching}
              isPathQuery={isPathQuery}
              committed={showsSearchHits}
              awaitingCommit={!gateOpen}
              commitSearch={commitSearch}
              prefetchIndex={prefetchIndex}
              typedAddress={typedAddress}
              completion={completion}
              spinner={spinner}
              searchCount={searchCount}
              searchCountFull={searchCountFull}
              searchCountDetail={searchCountDetail}
              hasPin={hasPin}
              widePin={widePin}
            >
              {/* THE KEBAB: the folder menu (`buildFolderMenu`, below the hook
                  calls) in a `⋮`. It is the SAME list a right-click on the
                  crumb bar opens, and the background's (which adds New
                  Folder… · New File… · Paste on an app or canvas). A folder that qualifies for no row gets no `⋮`
                  at all (OverflowMenu renders nothing on an empty list). Not on
                  a snapshot that does not own the bar (`kebabHere`) — those
                  still get the background right-click,
                  with what they may offer. The App Doctor's dot rides the
                  trigger so it is seen without a click. */}
              {/* IN A WORKSPACE TAB the `⋮` is the bar's LAST control, after
                  the mode control (`Listing | Git`, Preview.tsx), as on a file
                  page and on the folder's Git view: portaled into the bar's
                  actions slot, and ordered last there whichever of the two
                  portals mounted first (`.crumb-actions-last`). */}
              {kebabHere &&
                (ownsBarChrome && IS_WS_FRAME ? (
                  <InBarActionsLast>
                    <OverflowMenu items={buildFolderMenu()} title="Folder actions" badge={appRows.badge} />
                  </InBarActionsLast>
                ) : (
                  <OverflowMenu items={buildFolderMenu()} title="Folder actions" badge={appRows.badge} />
                ))}
              {/* The path `···` is not here any more: it rides the crumb strip
                  now (Breadcrumb.tsx), immediately right of the folder name it
                  acts on, which is one home instead of this row's and the
                  file view's. */}
            </SearchField>,
          )}
          <div
            ref={scrollRef}
            /* Two different dims, two different claims. `listing-stale` means
               an answer is on its way (the deferred render lags a keystroke,
               or the fetch/scan is mid-flight). `listing-behind` means the
               opposite: no answer is coming, these results are a generation
               old and staying that way until a boundary (listing/revalidate).
               The second can last the whole session, so it is deliberately
               the lighter of the two — it has to be legible to read under,
               not merely noticeable. */
            className={
              "listing-scroll" +
              (isStale ? " listing-stale" : "") +
              (behind ? " listing-behind" : "")
            }
            /* The background means THIS FOLDER: "move these here". It lights up
               (.drop-into, painted by row-drag.ts) only when that would actually
               move something — dropping rows into the folder they already live
               in is a no-op, which dropIsValid already spells out. */
            data-fs-drop-path={normDir(base)}
            data-fs-drop-dir="1"
            /* THE PRESS ARBITER, and the CAPTURE phase is load-bearing: it runs
               before the row's own pointerdown, so the selection it snapshots is
               the one from before this press. A press on a row's icon+name
               handle, or anywhere on an already-selected row, drags; everything
               else sweeps; a press that barely moves is still the click it
               always was. */
            onPointerDownCapture={onListingPointerDownCapture}
            /* Bubble phase, so the marquee's capture snapshot above runs
               first. Deselecting on the CLICK instead is a trap — see
               onBackgroundPointerDown. */
            onPointerDown={onBackgroundPointerDown}
            onContextMenu={openBackgroundMenu}
          >
            <table className="listing-table">
              {/* Over an empty folder the column LABELS hide (visibility, see
                  .listing-head-empty); the strip itself stays so the table
                  keeps its shape under the "Empty directory" message. */}
              <thead className={emptyDir ? "listing-head-empty" : undefined}>
                <tr>
                  {showsSearchHits ? (
                    // One column, and NOT a sort control. Results are in
                    // relevance (fuzzy-rank) order, full stop: the hit set is
                    // capped and, while the walk streams, partial — ordering
                    // that by name or date presents it as an answer it isn't,
                    // and the search box already says the coverage is
                    // approximate (listing/index-caveat).
                    //
                    // The header names the base the shown relative paths are
                    // rooted at — the search field portaled into the crumb
                    // bar replaced the crumbs that used to answer that —
                    // falling back to the bare label if the base isn't known.
                    (() => {
                      // The base is a path, not a label: NAME and MODIFIED read as
                      // chrome in caps, but a Linux path is case-sensitive, so
                      // uppercasing it would show a path ("/HOME/IAMSDAS") that
                      // doesn't exist. Only "Path in " inherits the header's
                      // uppercase transform; the path itself is exempted below.
                      // Home contracts to a lone "~" here even though the three
                      // crumb-strip sites keep showing home's full path for a
                      // resting bar (contractHome's own contract) — in this
                      // header, home is the base most in need of shortening.
                      const baseText = searchBase === home ? "~" : contractHome(searchBase, home);
                      const baseLabel = searchBase ? `Path in ${baseText}` : "";
                      return (
                        <th className="col-name col-search-base" title={(!scopeGlobal && baseLabel) || undefined}>
                          {/* D1642: Finder's "This Mac | <folder>" — the same query,
                              from the folder open or from the home root (the root the
                              home page's box searches). Rides the header's own
                              "Path in …" row. Not on home itself. The machine first,
                              the folder second and the one selected at first; "Path
                              in …" is the folder scope's alone (owner, 2026-12-13:
                              "this computer should be first option, and don't show
                              path in in this case"). In S3 it is "All S3 | <folder>",
                              and "All S3" opens the S3 home on the same query
                              (search-scope.ts allS3Hop). */}
                          {scopeSwitchOffered(fsPath, home) && (
                            <ScopeSwitch
                              globalLabel={globalScopeLabel(isMac, remote)}
                              folder={folderScopeLabel(fsPath)}
                              global={scopeGlobal}
                              onPick={(global) => {
                                if (!remote) return setScopeGlobal(global);
                                if (!global) return;
                                const hop = allS3Hop(fsPath, query);
                                navigate(hop.to, { isDir: hop.isDir, q: hop.q, sel: hop.sel });
                              }}
                            />
                          )}
                          {scopeGlobal ? null : searchBase ? (
                            <>
                              Path in <span className="col-search-base-path">{baseText}</span>
                            </>
                          ) : (
                            "Path"
                          )}
                        </th>
                      );
                    })()
                  ) : (
                    (Object.entries(SORT_KEYS) as [SortKey, string][]).map(
                      ([key, label]) => (
                        <th
                          key={key}
                          className={
                            `sortable col-${key}` +
                            (key === sort ? " sorted" : "")
                          }
                          onClick={() => {
                            setSort(key);
                            selectPaths([]);
                          }}
                        >
                          {/* Wrapped so the empty-folder state can hide the
                              LABEL without unmounting the strip (explorer.css,
                              .listing-head-empty). */}
                          <span className="col-label">{label}</span>
                          {/* One glyph that ROTATES for desc (see .sort-arrow):
                          swapping ▲ for ▼ replaced the element, so the change
                          could only ever pop. */}
                          {key === sort && (
                            <span
                              className={
                                "sort-arrow" + (order === "desc" ? " desc" : "")
                              }
                            >
                              ▲
                            </span>
                          )}
                        </th>
                      ),
                    )
                  )}
                </tr>
              </thead>
              <tbody>{body}</tbody>
            </table>
          </div>
          {/* It sits INSIDE .listing-main, after the scroller.
              statusLine decides the
              string, INCLUDING whether there is one at all (`null` — ITEM
              11 — while search hits are showing and nothing is selected,
              since the box's own pinned chip already reports the match
              count); this only renders it.

              Gated on the folder having an actual answer — loaded
              (`state.status === "ok"`) or a search in flight or done —
              because `sortedEntries` is `[]` for every other state (still
              loading, failed, access denied) and an ungated footer would
              read "Empty folder" for a folder the app has not read yet.

              `showsSearchHits`, not raw `searching` (finding 4, code
              review): a path-shaped query is `searching` but never gets an
              answer (`isPathQuery` suppresses the rank request by design),
              so `showsSearchHits` is false for it and `statusText` falls
              through to the non-searching branch, keyed on `sortedEntries`
              — exactly the case this comment already warns about. Gating on
              raw `searching` let a path-shaped query slip past this check
              while the folder was still loading or had errored, showing
              "Empty folder" for a folder that was never actually read. */}
          {(state.status === "ok" || showsSearchHits) && statusText !== null && (
            <footer className="listing-status" title={statusText}>
              {statusText}
            </footer>
          )}
        </div>
      </div>

      {menu && (
        <ContextMenu
          key={menuGen}
          x={menu.x}
          y={menu.y}
          items={menu.items}
          onClose={() => setMenu(null)}
        />
      )}

      {dialog?.kind === "prompt" && (
        <PromptDialog
          title={dialog.title}
          initialValue={dialog.initial}
          confirmLabel={dialog.confirmLabel}
          selectStem={dialog.selectStem}
          onConfirm={(v) => {
            const { onConfirm } = dialog;
            setDialog(null);
            onConfirm(v);
          }}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "confirm" && (
        <ConfirmDialog
          title={dialog.title}
          message={dialog.message}
          confirmLabel={dialog.confirmLabel}
          danger={dialog.danger}
          onConfirm={() => {
            const { onConfirm } = dialog;
            setDialog(null);
            onConfirm();
          }}
          onCancel={() => setDialog(null)}
        />
      )}
    </div>
  );
}

// TABS MODE: a folder listing's `⋮` in the bar's actions slot, after the mode
// control Preview portals there (`.crumb-actions-last` orders it last,
// whichever portal mounted first). Its own component so the slot's
// subscription exists only in a workspace tab frame — outside one the listing
// renders its `⋮` in the search row and never reads the slot. The S3 home
// (shell/S3Home.tsx) puts its `⋮` here too.
export function InBarActionsLast({ children }: { children: ReactNode }) {
  const slot = useSyncExternalStore(subscribeTopbarSlot, topbarSlot, () => null);
  return slot ? createPortal(<div className="crumb-actions-last">{children}</div>, slot) : null;
}
