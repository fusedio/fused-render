import { useEffect, useMemo, useRef, useState } from "react";
import { getAppsPage, getBackgroundAppsRunning } from "@platform/lib/api";
import type { AppInfo, AppsPage, Config, GallerySort } from "@platform/lib/api";
import { useCurrentAppsChanged } from "@platform/lib/tasksChanged";
import { appCardMenu } from "@platform/lib/appCardMenu";
import ContextMenu, { type MenuEntry } from "@platform/ui/ContextMenu";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { AppPreviewCard } from "@platform/ui/AppPreviewCard";
import { ChevronDown, Plus, Search, X } from "lucide-react";
import { addBookmark, allBookmarks, bookmarksHydrated, deleteBookmark } from "@platform/lib/bookmarks";
import { blockedCardHref, entryOf } from "@platform/lib/appEntry";
import { appStarUrl, appStars, type StarApp } from "@platform/lib/app-star";
import { BookmarkStarIcon, FAVOURITE_ADD_TITLE, FAVOURITE_REMOVE_TITLE } from "@platform/ui/BookmarkStarIcon";
import { notifyBookmarksChanged, useBookmarksVersion, useNavEpoch } from "@platform/lib/hooks";
import { navigateUrl } from "@platform/lib/router";
import { HeroComposer } from "./HomeHero";
import { SkeletonLines } from "@platform/ui/Skeleton";
import { FdaStrip } from "@platform/ui/FdaStrip";

// How many cards one page asks for. The server fetches its catalog from a
// snapshot and hydrates only this many, and the grid grows by this many as the
// reader nears the bottom (the sentinel below) or asks for more. 24 is six
// rows at the layout's usual four columns: well past a tall viewport, so the
// first page never looks like a fold. Every card is a DOM subtree, a
// preview.png request and two IntersectionObserver entries — AppPreviewCard's
// near-viewport gate only spares the iframe — so what is NOT on a page is
// what this number saves.
const PAGE_SIZE = 24;

// The last first-page answer per filter, kept at MODULE scope so it outlives
// the page's unmount. Revisiting /apps is a common move (open an app, come
// back) and a grid drawn instantly from the previous answer, then quietly
// replaced, beats a skeleton every time. Stale for as long as one fetch
// takes: a card for an app deleted since is clickable and 404s on open, the
// same as one deleted while the page sat open.
const firstPages = new Map<string, AppsPage>();

// Folder paths (keys of GET /api/apps/background/running) whose background
// daemon is currently live — feeds the "running" badge on background-app
// cards. Decoration only: one fetch per
// mount, no polling (a stale badge just means "reload to see it flip"), and a
// failure yields an empty set rather than a card-breaking error — failures
// just mean no badges.
function useRunningBackgroundApps(): Set<string> {
  const [running, setRunning] = useState<Set<string>>(new Set());
  useEffect(() => {
    let alive = true;
    getBackgroundAppsRunning()
      .then(({ running: byPath }) => {
        if (!alive) return;
        setRunning(new Set(Object.keys(byPath).filter((path) => byPath[path])));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return running;
}

export default function Apps({ config }: { config: Config }) {
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [starred, setStarred] = useState(false);
  const [sort, setSort] = useState<GallerySort>("edited");
  // Keep the draft owner mounted after the dialog is first opened.
  // The AI Playground hands us a model with its Build an app link.
  const [composer, setComposer] = useState<"unused" | "open" | "closed">(
    () => new URLSearchParams(location.search).has("annot") ? "open" : "unused",
  );
  const creating = composer === "open";
  const bookmarkVersion = useBookmarksVersion();
  // Read once per store change; each card filters it through the app-star
  // normaliser (D1700), so a star saved on the app's folder in the explorer
  // lights this card's star too.
  const saved = useMemo(() => allBookmarks(), [bookmarkVersion]);
  const favouritesVersion = starred ? bookmarkVersion : 0;
  const [saving, setSaving] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (creating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      if (el?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el?.tagName ?? "")) return;
      if (!searchRef.current?.offsetParent) return;
      e.preventDefault();
      searchRef.current.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [creating]);

  // Keep existing folder and category deep links usable and clearable.
  const navEpoch = useNavEpoch();
  const { tag, category } = useMemo(() => {
    const params = new URLSearchParams(location.search);
    return { tag: params.get("tag"), category: params.get("category") };
  }, [navEpoch]);
  function clearFilter() {
    const params = new URLSearchParams(location.search);
    params.delete("tag");
    params.delete("category");
    navigateUrl(location.pathname + (params.size ? "?" + params : ""));
  }

  async function toggleStar(app: AppInfo, star: StarApp, ids: string[]) {
    setSaving(true);
    try {
      // Off removes every star of the app, whichever form it was saved in.
      if (ids.length) for (const id of ids) await deleteBookmark(id);
      else await addBookmark(app.title || app.name, blockedCardHref(app) ?? appStarUrl(star));
      setError(null);
      notifyBookmarksChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  // Bumped when the panel creates an app, and on the desk-changed announcement
  // (an icon picked from the sidebar's Projects row while the grid is on
  // screen): refetches the grid without clearing it, so the card's mark
  // follows the new icon.svg.
  const [nonce, setNonce] = useState(0);
  useCurrentAppsChanged(() => setNonce((n) => n + 1));
  // One context-menu portal for the whole grid, at the cursor coords — same
  // shape as the explorer listing's (Listing.tsx openRowMenu).
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);

  const openCardMenu = (e: React.MouseEvent, app: AppInfo) => {
    // The card is an anchor: without this the browser's own link menu wins.
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items: appCardMenu(app) });
  };

  // The search box, debounced into the request. Search is a server round trip
  // now (it has to be: a page of a filtered list cannot be cut on the client
  // from a list it does not hold), so a keystroke waits 150 ms for the next
  // one before it becomes a request. Against the server's snapshot a filtered
  // page is a few milliseconds plus hydrating one page of cards.
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 150);
    return () => clearTimeout(t);
  }, [query]);

  // The filter this grid is for. A new sort or query is a new list and its
  // first page is the right place to land, so the pages below are keyed by
  // it and discarded the render it changes — DURING render (React re-renders
  // before committing), not in an effect after paint: an effect would commit
  // one frame of the OLD list's pages under the new filter first, which for a
  // reader who had scrolled a hundred cards deep is a hundred mounts, image
  // requests and observers for cards about to vanish. `nonce` is deliberately
  // not in the key: a refetch after create/sync keeps the reader's place.
  const filterKey = JSON.stringify([tag, category, q, sort, starred]);
  // A new list starts at its top. The scroller (`.apps-page`) keeps its
  // scrollTop across the collapse to a first page, and a reader who typed a
  // query from deep in a grown grid would otherwise be left clamped to the
  // new list's bottom — first cards off screen, sentinel already in view and
  // asking for more. Clamp to the toolbar's top rather than zero: a reader
  // already above it (header in view) is not moved, one below it comes back to
  // the row they just used. Not on mount: a deep link or a back/forward
  // restore arrives with the scroll position it should keep.
  const toolbarRef = useRef<HTMLDivElement>(null);
  const firstFilter = useRef(true);
  useEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false;
      return;
    }
    const bar = toolbarRef.current;
    const scroller = bar?.closest(".apps-page");
    if (!bar || !(scroller instanceof HTMLElement)) return;
    const barTop =
      bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    if (scroller.scrollTop > barTop) scroller.scrollTop = barTop;
  }, [filterKey]);
  const [loaded, setLoaded] = useState<{ key: string; page: AppsPage | null }>(() => ({
    key: filterKey,
    page: firstPages.get(filterKey) ?? null,
  }));
  if (loaded.key !== filterKey) {
    setLoaded({ key: filterKey, page: firstPages.get(filterKey) ?? null });
    // The error belonged to the old list. Cleared here, in the same render,
    // rather than in the effect after paint: the skeleton is gated on
    // `!error`, so an uncached filter after a failure would otherwise show the
    // old banner over a blank grid for one frame — or, if the new request
    // also fails, until the reader moves on.
    setError(null);
  }
  const page = loaded.key === filterKey ? loaded.page : (firstPages.get(filterKey) ?? null);

  // Page 1 (and the refetch). One request per filter key / nonce, the previous
  // one aborted: a fast typist's intermediate queries never land out of order
  // over the one they meant. It asks for as many cards as the cache already
  // holds for this filter (never fewer than a page): a revisit to a grid the
  // reader had grown to three pages re-requests three pages and replaces the
  // cache like for like, rather than writing 24 cards over it and snapping
  // the reader to the top. A `nonce` refetch adds `fresh`, so the snapshot
  // behind it is rebuilt. A failed fetch keeps whatever grid is drawn — the
  // error is its own state, not a phase that blanks the cards.
  //
  // "Is this a refetch" is "did `nonce` change since this effect last ran",
  // held in a ref — NOT `nonce > 0`. After the first create or sync that
  // test would stay true for every later tab change and search keystroke,
  // and each would carry `fresh=1` and put the workspace walk back into the
  // request path, which is exactly what the server's snapshot exists to
  // remove.
  const seenNonce = useRef(nonce);
  useEffect(() => {
    // A next page still in flight belongs to the list this request replaces.
    // Abort it here, where the replacement starts, rather than trusting an
    // offset check at its arrival: a refetch that asked for the same count
    // would pass that check and append a page of the OLD snapshot onto the
    // new list.
    moreCtl.current?.abort();
    moreCtl.current = null;
    setLoadingMore(false);
    setMoreFailed(false);
    const ctl = new AbortController();
    const refetch = nonce !== seenNonce.current;
    seenNonce.current = nonce;
    // The server clamps `limit` to 200 (routers/apps.py api_apps): a grid
    // grown past that comes back as 200 with `hasMore` still true — one page
    // shorter, never wrong. Not worth a second request to avoid.
    const limit = Math.max(PAGE_SIZE, firstPages.get(filterKey)?.apps.length ?? 0);
    getAppsPage({ offset: 0, limit, tag, category, q, sort, starred, fresh: refetch }, ctl.signal).then(
      (res) => {
        if (ctl.signal.aborted) return;
        firstPages.set(filterKey, res);
        setError(null);
        setLoaded({ key: filterKey, page: res });
      },
      (e: Error) => {
        if (!ctl.signal.aborted) setError(e.message);
      },
    );
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tag/category/q are inside filterKey
  }, [filterKey, nonce, favouritesVersion]);

  // The next page, appended. One in flight at a time, guarded by the REF
  // (`moreCtl`), not by `loadingMore` state: the sentinel's observer calls
  // this from a closure that may predate the state update, and a tall
  // viewport asks several times in a row. The appended result is also stored
  // as the filter's first-page answer so a revisit paints the whole grown
  // grid, not just its first page.
  //
  // A failure stops the AUTO-load (`moreFailed` unmounts the sentinel's
  // observer) and leaves the pill as a Retry. Without that, the effect that
  // re-observes on every state change would see the still-visible sentinel,
  // call this again, fail again — a persistent error as a tight request loop.
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const moreCtl = useRef<AbortController | null>(null);
  const hasMore = page !== null && page.apps.length < page.total;
  const loadMore = () => {
    if (!page || !hasMore || moreCtl.current) return;
    const ctl = new AbortController();
    moreCtl.current = ctl;
    setLoadingMore(true);
    setMoreFailed(false);
    const key = filterKey;
    getAppsPage(
      { offset: page.apps.length, limit: PAGE_SIZE, tag, category, q, sort, starred },
      ctl.signal,
    ).then(
      (res) => {
        if (ctl.signal.aborted) return; // the page-1 effect replaced this list
        moreCtl.current = null;
        setLoadingMore(false);
        setError(null); // a Retry that succeeded clears the banner its failure raised
        const cur = firstPages.get(key);
        if (!cur || cur.apps.length !== res.offset) return;
        const grown = { ...res, offset: 0, apps: [...cur.apps, ...res.apps] };
        firstPages.set(key, grown);
        setLoaded((l) => (l.key === key ? { key, page: grown } : l));
      },
      (e: Error) => {
        if (ctl.signal.aborted) return;
        moreCtl.current = null;
        setLoadingMore(false);
        setMoreFailed(true);
        setError(e.message);
      },
    );
  };
  // Auto-extend: a sentinel after the grid, observed inside the page's own
  // scroller (the same root useNearViewport uses, since this page owns its
  // vertical scroll), with a generous lookahead so the next page is requested
  // before the reader reaches the last row.
  //
  // Re-observed on every page length, not just on `hasMore`. An observer
  // reports CHANGES of intersection, and after one page on a wide or tall
  // viewport the sentinel can still sit inside the lookahead zone — eight
  // columns put a whole page in three rows — so nothing would fire again and
  // the scroll would stall with the pill as the only way on. A fresh
  // `observe()` always delivers its initial state, which is what keeps this
  // going until the sentinel is pushed clear or `hasMore` flips.
  const sentinelRef = useRef<HTMLDivElement>(null);
  const shownCount = page?.apps.length ?? 0;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!hasMore || moreFailed || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore();
      },
      { root: el.closest(".apps-page"), rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
    // `filterKey` too: a filter switch unmounts the grid (page goes null, then
    // the cached page paints) and the sentinel that comes back is a NEW
    // element. Two filters whose cached pages have the same length — both
    // first pages, typically — leave every other dep unchanged, and the
    // observer would stay on the detached node until the pill was clicked.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadMore guards itself through moreCtl
  }, [hasMore, shownCount, moreFailed, filterKey]);

  const runningPaths = useRunningBackgroundApps();
  return (
    <div className="apps-page canvases-page">
      <div className="canvases-inner">
        <div className="canvases-head">
          <h1 className="canvases-title">Local apps</h1>
          <button
            type="button"
            className="btn btn-primary canvases-new apps-new"
            aria-haspopup="dialog"
            onClick={() => setComposer("open")}
          >
            <Plus className="canvases-new-icon" aria-hidden />
            New app
          </button>
        </div>
        {composer !== "unused" && (
          <HeroComposer
            dialog={{ open: creating, onClose: () => setComposer("closed") }}
            onCreated={() => setNonce(n => n + 1)}
          />
        )}
        <FdaStrip />
        <div className="canvases-bar has-tabs" ref={toolbarRef}>
          <div className="canvases-tabs" role="group" aria-label="Show apps">
            <button className="canvases-tab" aria-pressed={!starred} onClick={() => setStarred(false)}>Your apps</button>
            <button className="canvases-tab" aria-pressed={starred} onClick={() => setStarred(true)}>Favourites</button>
          </div>
          <label className="canvases-search">
            <Search className="canvases-search-icon" aria-hidden />
            <input type="search" aria-label="Search apps" placeholder="Search apps"
              ref={searchRef} value={query} onChange={e => setQuery(e.target.value)} />
            {!query && <kbd aria-hidden>/</kbd>}
          </label>
        </div>
        <div className="canvases-caption">
          {(tag || category) && (
            <button className="btn" onClick={clearFilter}>{tag || category}<X size={14} aria-label="Clear filter" /></button>
          )}
          <label className="canvases-sort">
            Sort:
            <select value={sort} onChange={e => setSort(e.target.value as GallerySort)}>
              <option value="edited">Last edited</option>
              <option value="name">Name</option>
              <option value="oldest">Oldest first</option>
            </select>
            <ChevronDown className="canvases-sort-chevron" aria-hidden />
          </label>
        </div>

        {error && <ErrorBanner>{error}</ErrorBanner>}
        {/* Skeleton only while there is nothing drawable at all: once a page
            has landed the cards themselves are the loading indicator. */}
        {page === null && !error && <SkeletonLines rows={4} label="Loading apps" />}
        {page !== null && (
          <>
            {page.apps.length === 0 ? (
              <div className="home-empty">
                {q || tag || category ? "No apps match your search or filter."
                  : starred ? "Star an app to add it to Favourites."
                  : "Choose New app to build your first local app."}
              </div>
            ) : (
              <>
                <div className="canvases-grid">
                  {page.apps.map((app) => {
                    const star: StarApp = { folder: app.path, entry: entryOf(app) };
                    const ids = appStars(saved, star).map((b) => b.id);
                    const on = ids.length > 0;
                    const action = on ? FAVOURITE_REMOVE_TITLE : FAVOURITE_ADD_TITLE;
                    return (
                      <div className="apps-tile" key={app.path}>
                        <AppPreviewCard
                          app={app}
                          showEdited
                          onContextMenu={openCardMenu}
                          badge={runningPaths.has(app.path) ? "running" : undefined}
                        />
                        <button
                          type="button"
                          className={"bookmark-star-btn apps-star" + (on ? " active" : "")}
                          aria-pressed={on}
                          title={action}
                          aria-label={`${action} — ${app.title || app.name}`}
                          disabled={saving || !bookmarksHydrated()}
                          onClick={() => void toggleStar(app, star, ids)}
                        >
                          <BookmarkStarIcon filled={on} />
                        </button>
                      </div>
                    );
                  })}
                </div>
                {hasMore && (
                  <>
                    <div ref={sentinelRef} className="apps-more-sentinel" aria-hidden="true" />
                    {/* The explorer home's fold pill (`.fhb-more`, preferences.css),
                        for the reader who scrolls with the keyboard or whose
                        observer never fires. The count is what is LEFT, so it
                        reads as progress rather than as a filter. */}
                    <button type="button" className="fhb-more" onClick={loadMore} disabled={loadingMore}>
                      {loadingMore
                        ? "Loading…"
                        : moreFailed
                          ? "Retry loading more"
                          : `Show more (${page.total - page.apps.length} remaining)`}
                    </button>
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}
    </div>
  );
}
