// Bookmark store, persisted server-side at ~/.fused-render/bookmarks.json via
// GET/PUT /api/bookmarks. Pure data layer — no DOM, no React.
//
// Reads are synchronous off an in-memory cache (React renders can't await);
// hydrateBookmarks() fills it once at boot. Mutations are async: they apply to
// a clone, `await` the whole-tree PUT, and only then advance the cache — so a
// failed write never leaves the UI showing an unpersisted state (no optimism,
// no rollback; a localhost PUT of this tiny tree is sub-millisecond). UI
// components still subscribe via useBookmarksVersion (lib/hooks.ts) and call
// notifyBookmarksChanged() after each mutation they trigger.
import { getBookmarks, putBookmarks } from "@platform/lib/api";
import { onFsMoved } from "@platform/lib/fs-moved";
import {
  announceBookmarksWritten,
  announceTabArmed,
  currentPageArm,
  isWorkspaceHost,
  WS_ARM_BOOKMARK_EVENT,
} from "@platform/lib/workspace-bridge";
import { notifyArmedChanged, notifyBookmarksChanged } from "@platform/lib/hooks";
import { splitShellSearch } from "@platform/lib/layout-codec";
import { IS_WS_FRAME, rewriteLegacyUrl } from "@platform/lib/router";

export interface Bookmark {
  id: string;
  name: string;
  url: string;
  created_at: number;
  icon?: string; // single emoji; absent -> default ★ glyph
  // No `pinned` any more (owner, 2026-12-04: "keep bookmark, remove pins"):
  // the pinned head is ordinary bookmarks at the top of the list, and an old
  // payload's key is dropped on read (`normalizeTree`; the server's GET and
  // PUT drop it too, fused_render/shell/bookmarks.py).
  type?: undefined; // discriminant vs BookmarkFolder
}

export interface BookmarkFolder {
  id: string;
  type: "folder";
  name: string;
  collapsed: boolean;
  children: BookmarkItem[]; // folders may nest to any depth (D121)
}

export type BookmarkItem = Bookmark | BookmarkFolder;

// In-memory mirror of the server file. Empty until hydrateBookmarks() resolves;
// the cache only advances after a successful PUT, so it never holds unsaved
// state. loadBookmarks() hands out this live array — callers must treat it as
// read-only (mutators clone before changing).
let cache: BookmarkItem[] = [];

// Ids the server's last GET confirmed missing (target gone from disk) — a
// side-channel, never part of `cache`/the persisted tree, so it can never leak
// into a PUT. Refreshed by hydrate/refresh alongside the tree; NOT updated by
// local mutations (a just-added/renamed bookmark reads as present until the
// next hydrate/poll — same eventual-consistency posture as the tree poll
// itself, D77).
let missingIds = new Set<string>();

export function loadBookmarks(): BookmarkItem[] {
  return cache;
}

export function isBookmarkMissing(id: string): boolean {
  return missingIds.has(id);
}

const clone = (items: BookmarkItem[]): BookmarkItem[] =>
  JSON.parse(JSON.stringify(items));

// Persist a new tree, then advance the cache (order matters: on PUT failure the
// cache is untouched and the mutation rejects, so the UI stays consistent).
async function commit(items: BookmarkItem[]): Promise<void> {
  await putBookmarks(items);
  cache = items;
  // In a workspace the window's other documents re-read now (workspace-bridge).
  announceBookmarksWritten();
}

// All cache access runs through one serial promise chain — hydration, every
// mutation, and the cross-tab refresh poll. So: (1) a mutation never reads a
// half-hydrated cache — an early click before the initial GET returns waits for
// the load instead of PUTting an empty tree over the file; (2) two overlapping
// mutations can't both clone the same snapshot and clobber each other — each
// runs after the previous one's commit; (3) the poll can't overwrite the cache
// mid-mutation. Cross-tab convergence is eventual (≤ the poll interval), still
// last-write-wins on simultaneous writes — D77.
let tail: Promise<unknown> = Promise.resolve();
let hydrated = false;

function enqueue<T>(op: () => Promise<T>): Promise<T> {
  const run = tail.then(op, op); // run regardless of a prior rejection
  tail = run.catch(() => {}); // keep the chain alive after a failed op
  return run;
}

/** Is `url` Home — the app's front door, `/home`, or `/` (App.tsx sends it
 *  there)? The path before any query or hash, compared whole: the
 *  workspace's own reading (shell/workspace/workspace-lib `isHomeUrl`, which
 *  platform may not import) and the server's (`_is_home_url`,
 *  fused_render/shell/bookmarks.py). Home cannot be bookmarked (owner,
 *  2026-12-04: "you can't bookmark home"). */
export function isHomeBookmarkUrl(url: string): boolean {
  const path = url.split(/[?#]/, 1)[0];
  return path === "/home" || path === "/" || path === "";
}

// Every tree that arrives from the server, made current. In-memory only;
// disk self-heals for free: the next mutation commits the normalized cache.
//   - Urls saved before the /explorer prefix rename ("/view/...",
//     "/embed/...") take their current shape — the shell compares bookmark
//     urls against location by string equality (active-row highlight,
//     breadcrumb star, and the armed pathname check that otherwise
//     PERMANENTLY disarms on first open), so a stale prefix breaks all three.
//   - A `pinned` key is dropped: there are no pinned bookmarks (owner,
//     2026-12-04), and the row stays where it is.
//   - A Home bookmark is left out, at any depth (its folder stays): the
//     server drops the plain ones, this catches a legacy url that only
//     rewrites to Home here (`/mounts` → `/`).
function normalizeTree(items: BookmarkItem[]): BookmarkItem[] {
  const out: BookmarkItem[] = [];
  for (const it of items) {
    if (isFolder(it)) {
      out.push({ ...it, children: normalizeTree(it.children) });
      continue;
    }
    const url = rewriteLegacyUrl(it.url);
    if (isHomeBookmarkUrl(url)) continue;
    const { pinned: _retired, ...rest } = it as Bookmark & { pinned?: unknown };
    out.push({ ...rest, url });
  }
  return out;
}

// Load the cache from the server once at boot (idempotent; enqueued so it wins
// the race against any early mutation).
export function hydrateBookmarks(): Promise<void> {
  return enqueue(async () => {
    if (hydrated) return;
    try {
      const { exists, bookmarks, missing } = await getBookmarks();
      cache = exists ? normalizeTree(bookmarks as BookmarkItem[]) : [];
      missingIds = new Set(missing);
      hydrated = true;
    } catch (e) {
      console.error("[fused] failed to load bookmarks:", e);
    }
  });
}

/** The cache holds the server's tree (hydrate came back). Before that an
 *  empty list says nothing: a fresh tab of a workspace (D1514) must not read
 *  its armed bookmark as deleted. */
export function bookmarksHydrated(): boolean {
  return hydrated;
}

// Re-read the server tree to pick up another tab's writes (D77 poll), AND the
// latest missing-file flags (a target can vanish/reappear between polls with
// the tree itself unchanged). Enqueued so it never overwrites an in-flight
// local mutation; resolves true only when the tree OR the missing set actually
// changed, so the caller re-renders once every 30 s at most, not on every tick.
// No import logic — plain GET (hydrate owns the one-time import); a failed
// poll is logged and skipped.
export function refreshBookmarks(): Promise<boolean> {
  return enqueue(async () => {
    try {
      const { bookmarks, missing } = await getBookmarks();
      // Same normalization as hydrate — the poll would otherwise resurrect
      // legacy urls right after hydrate cleaned them (tree-changed compare is
      // against the normalized cache).
      const next = normalizeTree(bookmarks as BookmarkItem[]);
      const nextMissing = new Set(missing);
      const treeChanged = JSON.stringify(next) !== JSON.stringify(cache);
      const missingChanged =
        nextMissing.size !== missingIds.size || [...nextMissing].some((id) => !missingIds.has(id));
      if (!treeChanged && !missingChanged) return false;
      cache = next;
      missingIds = nextMissing;
      return true;
    } catch (e) {
      console.error("[fused] failed to refresh bookmarks:", e);
      return false;
    }
  });
}

// A STAR FOLLOWS ITS FILE (D1700). A rename or move made in this document
// (api.ts `renameEntry`) has already re-pointed the favourites on disk; read
// them back now rather than at the next 30 s poll — the star must be on the
// new name when the row lands there, and a mutation made before the poll
// would otherwise PUT the old tree back over the rewrite. The window's other
// documents (a workspace's sidebar and tabs) are told to do the same.
export function followFsMove(): Promise<void> {
  announceBookmarksWritten();
  return refreshBookmarks().then((changed) => {
    if (changed) notifyBookmarksChanged();
  });
}

onFsMoved(() => void followFsMove());

export function isFolder(item: BookmarkItem): item is BookmarkFolder {
  return item.type === "folder";
}

// --- recursive tree helpers (D121) ------------------------------------------
// Folders nest arbitrarily, so every lookup/removal walks the whole tree.
// These are the single source of that walk; mutators below build on them.

function findById(items: BookmarkItem[], id: string): BookmarkItem | undefined {
  for (const item of items) {
    if (item.id === id) return item;
    if (isFolder(item)) {
      const hit = findById(item.children, id);
      if (hit) return hit;
    }
  }
  return undefined;
}

// Splice the item out of whichever children array holds it; returns it.
function removeById(items: BookmarkItem[], id: string): BookmarkItem | undefined {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.id === id) {
      items.splice(i, 1);
      return item;
    }
    if (isFolder(item)) {
      const removed = removeById(item.children, id);
      if (removed) return removed;
    }
  }
  return undefined;
}

// Flatten to bookmarks only (no folders), all depths, in display order.
export function allBookmarks(): Bookmark[] {
  const out: Bookmark[] = [];
  const walk = (list: BookmarkItem[]): void => {
    for (const item of list) {
      if (isFolder(item)) walk(item.children);
      else out.push(item);
    }
  };
  walk(cache);
  return out;
}

// Bookmark name -> uniqueness stem: path separators, the colon (legacy-HFS
// on macOS) and control chars become "-". Uniqueness
// below keys on it. Char class must stay in sync with _sanitize_stem in
// fused_render/shell/bookmarks.py.
export function sanitizeBookmarkStem(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[/\\:\u0000-\u001f\u007f]/g, "-").trim();
}

// Uniqueness comparison key (D97): the sanitized stem, lowercased. Keying on
// the stem (not the raw name) means distinct names like `a/b` and `a:b`
// sanitize to the same `a-b` and therefore count as duplicates.
const nameKey = (name: string): string => sanitizeBookmarkStem(name).toLowerCase();

// Bookmark names are globally unique by sanitized-stem key (D97); folder
// names are a separate namespace.
// Returns `base` when free, else `base-1`, `base-2`, ... (first free suffix;
// "-" and digits survive sanitization, so suffixed keys stay distinct).
// `excludeId` skips the bookmark being renamed so a no-op rename isn't suffixed.
function uniqueNameIn(items: BookmarkItem[], base: string, excludeId?: string): string {
  const taken = new Set<string>();
  const collect = (list: BookmarkItem[]): void => {
    for (const it of list) {
      if (isFolder(it)) collect(it.children);
      else if (it.id !== excludeId) taken.add(nameKey(it.name));
    }
  };
  collect(items);
  if (!taken.has(nameKey(base))) return base;
  for (let n = 1; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(nameKey(candidate))) return candidate;
  }
}

// Public preview against the current cache (mutations dedupe internally via
// uniqueNameIn on their own snapshot, so callers need not pre-clean names).
export function uniqueBookmarkName(base: string, excludeId?: string): string {
  return uniqueNameIn(cache, base, excludeId);
}

// Remove folders left empty by a mutation. Depth-first so an emptied nested
// folder disappears first and can in turn empty (and remove) its parent.
// Mutates in place, returns items.
function prune(items: BookmarkItem[]): BookmarkItem[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!isFolder(item)) continue;
    prune(item.children);
    if (item.children.length === 0) items.splice(i, 1);
  }
  return items;
}

// Every mutation goes through here: `transform` receives a fresh clone of the
// current cache and returns the tree to persist, or null to abort with no write
// (a no-op lookup). Serialized via enqueue so the clone-read and the commit are
// one atomic step relative to other mutations and to hydration.
function mutate(transform: (items: BookmarkItem[]) => BookmarkItem[] | null): Promise<void> {
  return enqueue(async () => {
    const next = transform(clone(cache));
    if (next) await commit(next);
  });
}

export async function addBookmark(name: string, url: string): Promise<void> {
  // HOME CANNOT BE BOOKMARKED (owner, 2026-12-04: "you can't bookmark home"):
  // refused here, no write — the breadcrumb's star is not drawn there either
  // (Breadcrumb `BookmarkStar`), and the server drops any it is sent.
  if (isHomeBookmarkUrl(url)) return;
  const item: Bookmark = { id: crypto.randomUUID(), name, url, created_at: Date.now() };
  await mutate((items) => {
    item.name = uniqueNameIn(items, name); // dedupe against the same snapshot we push into
    // NEWEST FIRST (Akshil, 2026-10-04): the bookmark just made is the one the
    // reader is about to use, so it opens the list rather than closing it —
    // appended, it sat under every folder and older row, below the fold on a
    // tree of any size. ON TOP OF EVERYTHING (owner, 2026-12-04, with the
    // pins gone): index 0 of the top-level list, above folders too — it
    // landed after the pinned head before. Everything else keeps its order.
    items.unshift(item);
    return items;
  });
}

export function deleteBookmark(id: string): Promise<void> {
  return mutate((items) => {
    removeById(items, id);
    return prune(items);
  });
}

export function updateBookmarkUrl(id: string, url: string): Promise<void> {
  return mutate((items) => {
    const bookmark = findById(items, id);
    if (!bookmark || isFolder(bookmark)) return null;
    bookmark.url = url;
    return items;
  });
}

// Set or clear (icon = null) a bookmark's emoji icon. Bookmarks only —
// folders keep the themed folder glyph.
export function setBookmarkIcon(id: string, icon: string | null): Promise<void> {
  return mutate((items) => {
    const bookmark = findById(items, id);
    if (!bookmark || isFolder(bookmark)) return null;
    if (icon === null) delete bookmark.icon;
    else bookmark.icon = icon;
    return items;
  });
}

// Armed-bookmark tracking. Records the bookmark being "followed" so the shell
// can offer to update its saved url when the current params diverge. `url` is
// the SAVED bookmark url at arm/update time. Only a workspace's documents hold
// one — a tab frame its own, the host a handoff (below); an embed or the phone
// page has no favourites row to follow one from, so it never holds one.

export interface ArmedBookmark {
  id: string;
  url: string;
}

// IN A WORKSPACE FRAME THE ARM IS THIS DOCUMENT'S (SPEC §56 WS-38): the
// window's tabs share one sessionStorage, and every other tab's Breadcrumb
// would read a bookmark armed for another page as "page changed" and disarm
// it. The host hands the arm to the tab it opens (`WS_ARM_BOOKMARK_EVENT`),
// and each tab tells the host what it holds (`announceTabArmed`).
let frameArmed: ArmedBookmark | null = null;
if (IS_WS_FRAME && typeof window !== "undefined") {
  window.addEventListener(WS_ARM_BOOKMARK_EVENT, (e) => {
    const d = (e as CustomEvent<unknown>).detail as { id?: unknown; url?: unknown } | null;
    if (d && typeof d.id === "string" && typeof d.url === "string") armBookmark(d.id, d.url);
  });
}

// IN THE HOST ITSELF THE SIDEBAR'S ARM IS A HANDOFF, NOT A STATE (WS-38): it
// waits here for the open that follows the click and is taken by it, once
// (`takeArmedHandoff`). Kept as a state it never cleared — no Breadcrumb runs
// in the host — and every later open of that address read as the bookmark
// followed again. What the host READS as armed is the tab on screen's own.
let handoff: ArmedBookmark | null = null;

/** The host's open rules take the arm the sidebar just made — at most once,
 *  whatever the open was for: an arm no open claimed is not kept for a later
 *  one. Null outside a host. */
export function takeArmedHandoff(): ArmedBookmark | null {
  const taken = handoff;
  handoff = null;
  return taken;
}

export function armBookmark(id: string, url: string): void {
  if (IS_WS_FRAME) {
    frameArmed = { id, url };
    announceTabArmed(frameArmed);
    notifyArmedChanged();
    return;
  }
  if (isWorkspaceHost()) handoff = { id, url };
}

export function disarmBookmark(): void {
  if (IS_WS_FRAME) {
    frameArmed = null;
    announceTabArmed(null);
    notifyArmedChanged();
    return;
  }
  // In the host the tab that follows the bookmark lets go itself (its
  // Breadcrumb, once it hears of the change): here only an arm no open has
  // taken yet.
  if (isWorkspaceHost()) handoff = null;
}

// True when two query strings carry the same decoded `_layout` and the same
// key/value multiset of remaining params, ignoring encoding and ordering
// differences. `_layout` may contain literal `&` (D51), so both sides go
// through the codec's splitShellSearch, never raw URLSearchParams. Shared by
// the Update-bookmark button (Breadcrumb) and the sidebar's dirty marker.
export function sameSearch(a: string, b: string): boolean {
  const norm = (s: string) => {
    const { layout, params } = splitShellSearch(s);
    return JSON.stringify([layout, [...params].sort()]);
  };
  return norm(a) === norm(b);
}

// A bookmark url split at its first `?` — the pathname/search halves both
// armed-state consumers compare against location.
export function splitBookmarkUrl(url: string): { pathname: string; search: string } {
  const qIdx = url.indexOf("?");
  return qIdx === -1
    ? { pathname: url, search: "" }
    : { pathname: url.slice(0, qIdx), search: url.slice(qIdx) };
}

export function getArmedBookmark(): ArmedBookmark | null {
  if (IS_WS_FRAME) return frameArmed;
  // The host's chrome asks about the page on screen: the active tab's own.
  if (isWorkspaceHost()) return currentPageArm();
  return null;
}
