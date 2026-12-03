// Shared re-render signals. The shell has two distinct "URL changed" tiers
// (mirrors the vanilla shell's route()-vs-syncUpdateButton split):
//
//  - nav epoch:  popstate or an explicit navigate()/navigateUrl(). Route is
//    re-derived and the active view remounts (vanilla rebuilt the view DOM on
//    every route() call — a remount is the faithful equivalent).
//  - url version: ANY history write, including replaceState param writes from
//    iframe runtimes and the layout modes' `_layout` sync. Chrome (bookmark
//    buttons, active-bookmark highlight) re-renders; views do NOT remount.
//
// main.tsx wraps history.replaceState/pushState to dispatch "fused:urlchange"
// (the injected runtime writes params through the parent's history object,
// which fires no native event) — that wrapping is load-bearing for the
// layout modes and the update-bookmark flow, not just for these hooks.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { NAV_EVENT } from "@platform/lib/router";
import { displayName } from "@platform/lib/flavor";
import { createCloseDeferrer } from "@platform/lib/exit-animation";
import { navReach, subscribeNavReach, type NavReach } from "@platform/lib/nav-history";
import { TAB_VISIBILITY_EVENT, isPageHidden } from "@platform/lib/pause-while-hidden";
import {
  getSidebarState,
  subscribeSidebarState,
  type SidebarState,
} from "@platform/lib/sidebarstate";

export function useEventCounter(events: readonly string[]): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const bump = () => setN((v) => v + 1);
    for (const ev of events) window.addEventListener(ev, bump);
    return () => {
      for (const ev of events) window.removeEventListener(ev, bump);
    };
    // events is a constant array per call site
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return n;
}

/**
 * The part of the URL a ROUTE is about: the path, plus every query param except
 * the ones the caller names as "chrome of the page itself".
 *
 * Pure, and it takes its pieces rather than reading `location`, so the rule is
 * testable without a history (hooks.test.ts).
 */
export function routeMark(
  pathname: string,
  search: string,
  ignore: readonly string[] = [],
): string {
  if (ignore.length === 0) return pathname + search;
  const params = new URLSearchParams(search);
  for (const name of ignore) params.delete(name);
  const rest = params.toString();
  return pathname + (rest ? `?${rest}` : "");
}

/**
 * THE ROUTE EPOCH: bumped on an explicit navigation, and on a Back/Forward that
 * actually lands somewhere else.
 *
 * `ignore` names params that belong to the PAGE rather than to the route — a
 * panel the page opened, whose open/close is pushed so Back can undo it. A
 * traversal that only moves such a param is the page's own business, and
 * bumping the epoch for it would remount the very page the param is about:
 * `App` keys its route on this, so Back out of an open task peek used to throw
 * away the Tasks page's filters, its expanded rows and its scroll position and
 * rebuild the whole thing — to close a panel.
 *
 * NAV_EVENT still bumps unconditionally: that is an explicit navigate()/
 * navigateUrl(), which every route has always been remounted by, including the
 * same-path ones. Only the TRAVERSAL is narrowed, and only by the params the
 * caller hands over.
 */
export function useNavEpoch(ignore: readonly string[] = []): number {
  const [n, setN] = useState(0);
  // Read through a ref so the effect can stay mounted for the life of the app
  // while a caller is free to pass a fresh array literal on every render.
  const ignoreRef = useRef(ignore);
  ignoreRef.current = ignore;
  const markRef = useRef("");
  // THE MARK HAS TO BE RE-READ WHEN THE IGNORE LIST CHANGES, and it is its own
  // effect because the subscription below deliberately never re-runs.
  //
  // The list arrives LATE: it comes from a pref, so the first paint passes an
  // empty one and the mark recorded then still carries `?peek=`. Once the pref
  // lands and `peek` joins the list, every later read strips it — and a Back
  // that only dropped that param compared a stripped mark against the stale
  // one, saw a difference, and remounted the very page the param belongs to
  // (Bugbot, PR #1133). Re-recording it is enough: this is a correction to what
  // "where we are" means, not a navigation, so nothing bumps.
  const ignoreKey = ignore.join("\u0000");
  useEffect(() => {
    markRef.current = routeMark(location.pathname, location.search, ignoreRef.current);
  }, [ignoreKey]);
  useEffect(() => {
    const read = () => routeMark(location.pathname, location.search, ignoreRef.current);
    markRef.current = read();
    const bump = () => {
      markRef.current = read();
      setN((v) => v + 1);
    };
    const onPop = () => {
      const next = read();
      if (next === markRef.current) return;
      markRef.current = next;
      setN((v) => v + 1);
    };
    window.addEventListener(NAV_EVENT, bump);
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener(NAV_EVENT, bump);
      window.removeEventListener("popstate", onPop);
    };
  }, []);
  return n;
}

export function useUrlVersion(): number {
  return useEventCounter(["popstate", NAV_EVENT, "fused:urlchange"]);
}

// Bookmark store change signal. The server-backed store (lib/bookmarks.ts)
// stays a pure data layer; every UI mutation calls notifyBookmarksChanged()
// so all subscribed components (sidebar, breadcrumb star) re-read it.
const BOOKMARKS_EVENT = "fused:bookmarks";

export function notifyBookmarksChanged(): void {
  window.dispatchEvent(new Event(BOOKMARKS_EVENT));
}

export function useBookmarksVersion(): number {
  return useEventCounter([BOOKMARKS_EVENT]);
}

// Armed-bookmark change signal — same store-owned pattern as recents below:
// armBookmark()/disarmBookmark() (lib/bookmarks.ts) dispatch it themselves,
// because not every disarm site coincides with a url or bookmark-store event
// (the Breadcrumb's pathname-change disarm runs in an effect AFTER the sidebar
// has already rendered against the stale armed value).
const ARMED_EVENT = "fused:armchange";

export function notifyArmedChanged(): void {
  window.dispatchEvent(new Event(ARMED_EVENT));
}

export function useArmedVersion(): number {
  return useEventCounter([ARMED_EVENT]);
}

// Run `cb` when the tab regains focus or becomes visible again — the app's
// "re-read cheap state on return" freshness posture (deploy dot, deploy
// pref, account status). One shared subscription instead of per-site
// listener boilerplate, and coalesced: a single tab return fires BOTH
// `focus` and `visibilitychange`, which would double every refresh — calls
// landing in the same tick collapse to one. The callback is kept fresh via
// a ref, so passing an inline closure is fine. Does NOT fire on mount —
// callers own their initial read.
export function useRefreshOnReturn(cb: () => void): void {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    let queued = false;
    const refresh = () => {
      if (queued || document.visibilityState !== "visible") return;
      queued = true;
      window.setTimeout(() => {
        queued = false;
        ref.current();
      }, 0);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
}

// `useRefreshOnReturn` for a PAGE that may be a workspace tab: also runs `cb`
// when the workspace shows this tab again (`fused:tab-visibility` — the frame's
// document never hears a tab switch on its own) and when the TOP window gets
// the focus back (back from another app with the focus left in the host's
// chrome — the tab strip, the panel — which fires no `focus` in this frame).
// Never while the page is hidden, window or tab: the tab's own "shown" event
// is the catch-up. Coalesced like `useRefreshOnReturn`, and floored at
// `minGapMs` (counted from mount) so a burst of app switches does not stack
// fetches. Does NOT fire on mount.
export function useRefreshOnPageReturn(cb: () => void, minGapMs = 5_000): void {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    let queued = false;
    let last = Date.now();
    const refresh = () => {
      if (queued || isPageHidden()) return;
      queued = true;
      window.setTimeout(() => {
        queued = false;
        if (isPageHidden() || Date.now() - last < minGapMs) return;
        last = Date.now();
        ref.current();
      }, 0);
    };
    let top: Window | null = null;
    try {
      if (window.top && window.top !== window) {
        window.top.addEventListener("focus", refresh);
        top = window.top;
      }
    } catch {
      top = null; // cross-origin top: our own window's events still cover us
    }
    window.addEventListener("focus", refresh);
    window.addEventListener(TAB_VISIBILITY_EVENT, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(TAB_VISIBILITY_EVENT, refresh);
      document.removeEventListener("visibilitychange", refresh);
      try {
        top?.removeEventListener("focus", refresh);
      } catch {
        /* the host went away */
      }
    };
  }, [minGapMs]);
}

// Exit animation for an overlay whose CALLER owns the unmount (every dialog is
// `{open && <Modal …/>}`, so the overlay can't hold itself on screen — see
// lib/exit-animation). Returns `closing` — true while the exit runs, i.e. the
// frame budget the `.closing` CSS has to play in — and `requestClose`, which
// every close path (Esc, backdrop, ✕) calls INSTEAD of onClose.
//
// The deferrer is created once and reads `onClose` through a ref, so an inline
// arrow closure as onClose (what every call site passes) doesn't tear down and
// rebuild a pending exit mid-animation.
export function useDeferredClose(
  onClose: () => void,
  durationMs: number,
): { closing: boolean; requestClose: () => void } {
  const [closing, setClosing] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const deferrer = useMemo(
    () => createCloseDeferrer(durationMs, () => closeRef.current(), setClosing),
    [durationMs],
  );
  // Drop a pending close on unmount: the caller may have unmounted the overlay
  // for its own reasons (a navigation) and the timer must not fire into it.
  useEffect(() => () => deferrer.cancel(), [deferrer]);
  return { closing, requestClose: deferrer.request };
}

// Tab title reflects whatever's on screen (a file/dir name, or a static
// label like "Panel"), falling back to the bare app name at the root.
// `undefined` means "not this view's title to set" (e.g. App skips it for
// routes StatView owns) so effect ordering can't clobber a sibling's title.
export function useDocumentTitle(label: string | null | undefined): void {
  useEffect(() => {
    if (label === undefined) return;
    const brand = displayName();
    document.title = label ? `${label} – ${brand}` : brand;
  }, [label]);
}

// The shell's own tab icon: READ off the `<link rel="icon">` the document
// arrived with, not spelled here. frontend/index.html says `/favicon.ico`,
// but Vite rewrites that to the build's base (`/static/shell-dist/favicon.ico`,
// vite.config.js) — a hard-coded `/favicon.ico` restore was a 404, which is
// what the blank placeholder on the tab was (owner, 2026-08-27, second
// report). Captured lazily on the first swap, so it is whatever the served
// index.html linked, dev or packaged.
const DEFAULT_FAVICON = Symbol("default favicon");
let defaultHref: string | null = null;

// Set the tab icon by REPLACING the `<link rel="icon">` node, never by editing
// its href: browsers (Chrome at least) do not reliably refetch when an existing
// link's href flips back to a URL it showed before, which left the previous
// app's icon stuck on a tab until a hard reload (owner, 2026-08-27). A fresh
// node is a fresh icon request every time. EVERY href — the default and an
// app's icon alike — also carries a unique query string: Chrome's per-document
// favicon cache can answer a URL it already holds without repainting (the
// app's raw URL is stable across visits, so it hits the same cache). The
// server ignores the query, so the bytes are the same file under a new key.
let faviconSeq = 0;
function bust(url: string): string {
  // A data: URL has no query — anything appended lands INSIDE the svg text
  // (`</svg>?r=1`) and the icon fails to parse. Its content is its identity
  // (app-icon-src.ts recolours per theme), so it needs no key anyway.
  if (url.startsWith("data:")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}r=${++faviconSeq}`;
}
function setFaviconHref(href: string | typeof DEFAULT_FAVICON): void {
  const old = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (defaultHref === null && old) defaultHref = old.href;
  const link = document.createElement("link");
  link.rel = "icon";
  if (href === DEFAULT_FAVICON) {
    if (!defaultHref) return;
    link.href = bust(defaultHref);
    link.setAttribute("sizes", "any");
  } else {
    link.href = bust(href);
  }
  if (old) old.replaceWith(link);
  else document.head.appendChild(link);
}

// Tab icon: while a route inside an app is on screen, its optional icon.svg
// replaces the shell's own, AS IS — no recolouring, no livery (owner,
// 2026-08-27: render the author's svg untouched). The default comes back when
// the route leaves (cleanup) or the href goes null (no icon for this app). One
// writer at a time by construction — the callers (AppPage, StatView) are
// mutually exclusive mounts — so there is no arbitration, only the restore.
export function useFavicon(href: string | null): void {
  useEffect(() => {
    if (!href) return;
    setFaviconHref(href);
    return () => setFaviconHref(DEFAULT_FAVICON);
  }, [href]);
}

// Live sidebar chrome state (platform/lib/sidebarstate) — collapsed flag and
// dragged width, shared so every owner of the frame agrees on the layout.
export function useSidebarState(): SidebarState {
  return useSyncExternalStore(subscribeSidebarState, getSidebarState, getSidebarState);
}

// Whether Back / Forward have anywhere to go (platform/lib/nav-history). Not
// `useNavEpoch` + a read: the answer also changes on `currententrychange`, an
// event that fires on `window.navigation` rather than on `window`, so the
// counter hook above cannot see it.
export function useNavReach(): NavReach {
  return useSyncExternalStore(subscribeNavReach, navReach, navReach);
}
