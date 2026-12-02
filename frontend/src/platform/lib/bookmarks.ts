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
import {
  announceBookmarksWritten,
  announceTabArmed,
  currentPageArm,
  isWorkspaceHost,
  WS_ARM_BOOKMARK_EVENT,
  takeNewTabClick,
} from "@platform/lib/workspace-bridge";
import { notifyArmedChanged } from "@platform/lib/hooks";
import { splitShellSearch } from "@platform/lib/layout-codec";
import { IS_WS_FRAME, rewriteLegacyUrl } from "@platform/lib/router";

export interface Bookmark {
  id: string;
  name: string;
  url: string;
  created_at: number;
  icon?: string; // single emoji; absent -> default ★ glyph
  // Top-level only (folders and nested rows never pin). Pinned rows are always
  // the HEAD of the top-level array, so pin order is just array order.
  pinned?: boolean;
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

// Urls saved before the /explorer prefix rename ("/view/...", "/embed/...")
// normalized to their current shape. In-memory only, applied to every tree
// that arrives from the server — the shell compares bookmark urls against
// location by string equality (active-row highlight, breadcrumb star, and the
// armed pathname check that otherwise PERMANENTLY disarms on first open), so
// a stale prefix breaks all three. Disk self-heals for free: the next
// mutation commits the normalized cache.
function normalizeUrls(items: BookmarkItem[]): BookmarkItem[] {
  return items.map((it) =>
    isFolder(it) ? { ...it, children: normalizeUrls(it.children) } : { ...it, url: rewriteLegacyUrl(it.url) }
  );
}

// Load the cache from the server once at boot (idempotent; enqueued so it wins
// the race against any early mutation).
export function hydrateBookmarks(): Promise<void> {
  return enqueue(async () => {
    if (hydrated) return;
    try {
      const { exists, bookmarks, missing } = await getBookmarks();
      cache = exists ? normalizeUrls(bookmarks as BookmarkItem[]) : [];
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
      const next = normalizeUrls(bookmarks as BookmarkItem[]);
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

// The children array a move should insert into: the tree root for parentId
// null, else the named folder's children (undefined if it no longer exists).
function containerOf(items: BookmarkItem[], parentId: string | null): BookmarkItem[] | undefined {
  if (parentId === null) return items;
  const dest = findById(items, parentId);
  return dest && isFolder(dest) ? dest.children : undefined;
}

// True when `id` lives anywhere inside folder `ancestorId`'s subtree. Used as
// the cycle guard for folder moves (a folder must never become its own
// descendant) and exported for drag-over feedback in the sidebar.
export function isDescendant(items: BookmarkItem[], ancestorId: string, id: string): boolean {
  const ancestor = findById(items, ancestorId);
  return !!ancestor && isFolder(ancestor) && !!findById(ancestor.children, id);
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

// --- pinned head ---------------------------------------------------------------
// Pinned bookmarks are the head of the top-level array, so the sidebar's
// non-scrolling pinned block and the tree below it are one ordered list split
// at a point. Both readers below go by the flag rather than by position, so a
// hand-edited file with a pin out of place still renders every pin once.

const isPinned = (item: BookmarkItem): boolean => !isFolder(item) && item.pinned === true;

export function pinnedBookmarks(items: BookmarkItem[]): Bookmark[] {
  return items.filter((it): it is Bookmark => isPinned(it));
}

export function unpinnedItems(items: BookmarkItem[]): BookmarkItem[] {
  return items.filter((it) => !isPinned(it));
}

// Index just past the last pinned top-level item — where the unpinned list
// starts. Equal to the pinned count on a well-formed tree.
function pinnedHeadEnd(items: BookmarkItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (isPinned(items[i])) return i + 1;
  return 0;
}

// Pin (true) or unpin (false) a TOP-LEVEL bookmark. Pin moves it to the end of
// the pinned head; unpin moves it to the top of the unpinned list — the same
// slot, seen from either side. A nested bookmark, a folder, or a no-op
// (already in that state) writes nothing.
function setPinned(id: string, pinned: boolean): Promise<void> {
  return mutate((items) => {
    const at = items.findIndex((it) => it.id === id);
    const target = items[at];
    if (!target || isFolder(target) || isPinned(target) === pinned) return null;
    items.splice(at, 1);
    if (pinned) target.pinned = true;
    else delete target.pinned;
    items.splice(pinnedHeadEnd(items), 0, target);
    return items;
  });
}

export function pinBookmark(id: string): Promise<void> {
  return setPinned(id, true);
}

export function unpinBookmark(id: string): Promise<void> {
  return setPinned(id, false);
}

// Reorder INSIDE the pinned head: `id` lands just above or below `targetId`.
// Both must be pinned top-level bookmarks; anything else writes nothing (the
// sidebar only offers this drag between pinned rows, this is the backstop).
export function movePinned(id: string, targetId: string, below: boolean): Promise<void> {
  return mutate((items) => {
    if (id === targetId) return null;
    const from = items.findIndex((it) => it.id === id);
    const moved = items[from];
    const target = items.find((it) => it.id === targetId);
    if (!moved || !target || !isPinned(moved) || !isPinned(target)) return null;
    items.splice(from, 1);
    const to = items.findIndex((it) => it.id === targetId) + (below ? 1 : 0);
    items.splice(to, 0, moved);
    return items;
  });
}

// Id of the bookmark most recently added in this shell, for the sidebar to
// scroll the new row into view (a new bookmark lands at the TOP of the
// unpinned top-level list, which is above the fold once the reader has
// scrolled the section). Consume-once via takeLastAddedBookmarkId so an unrelated later
// re-render can't scroll again.
let lastAddedId: string | null = null;

export function takeLastAddedBookmarkId(): string | null {
  const id = lastAddedId;
  lastAddedId = null;
  return id;
}

export async function addBookmark(name: string, url: string): Promise<void> {
  const item: Bookmark = { id: crypto.randomUUID(), name, url, created_at: Date.now() };
  await mutate((items) => {
    item.name = uniqueNameIn(items, name); // dedupe against the same snapshot we push into
    // NEWEST FIRST (Akshil, 2026-10-04): the bookmark just made is the one the
    // reader is about to use, so it opens the list rather than closing it —
    // appended, it sat under every folder and older row, below the fold on a
    // tree of any size. "The list" is the UNPINNED one: it lands right after
    // the pinned head, never above a pin. Everything else keeps its order.
    items.splice(pinnedHeadEnd(items), 0, item);
    return items;
  });
  // Only after the write commits — a failed PUT rejects above and leaves no
  // row to scroll to.
  lastAddedId = item.id;
}

export function deleteBookmark(id: string): Promise<void> {
  return mutate((items) => {
    removeById(items, id);
    return prune(items);
  });
}

// Remove a folder (and its whole subtree) entirely, wherever it nests.
export function deleteFolder(id: string): Promise<void> {
  return mutate((items) => {
    removeById(items, id);
    return prune(items); // removal may leave an emptied ancestor behind
  });
}

// Rename a bookmark or a folder, at any depth.
export function renameBookmark(id: string, name: string): Promise<void> {
  return mutate((items) => {
    const target = findById(items, id);
    if (!target) return null; // nothing to change -> no write
    // Folders keep their own namespace; bookmark names auto-suffix on clash.
    target.name = isFolder(target) ? name : uniqueNameIn(items, name, id);
    return items;
  });
}

// Move an item (bookmark or folder) to a new position. parentId null = top
// level; otherwise the id of the destination folder, at any depth. targetIndex
// is the index in the destination array AFTER the moved item is removed; the
// caller is responsible for that convention.
export function moveItem(
  id: string,
  parentId: string | null,
  targetIndex: number
): Promise<void> {
  return mutate((items) => {
    // Cycle guard: a folder dropped onto itself or anywhere inside its own
    // subtree would orphan the whole branch — abort before removal.
    if (parentId !== null) {
      const moved = findById(items, id);
      if (moved && isFolder(moved) && (parentId === id || isDescendant(items, id, parentId))) {
        return null;
      }
    }

    // Pinned rows don't drag (the sidebar gives them no drag handlers); this
    // is the backstop, so a pin never lands in a folder or mid-list.
    const moved = removeById(items, id);
    if (!moved || isPinned(moved)) return null;

    // Destination resolved AFTER removal so a vanished folder (or one that
    // lived inside the moved subtree) bails without saving — nothing is lost.
    const dest = containerOf(items, parentId);
    if (!dest) return null;
    // Nothing unpinned may land inside the pinned head: clamp to just past it.
    const at = parentId === null ? Math.max(targetIndex, pinnedHeadEnd(dest)) : targetIndex;
    dest.splice(at, 0, moved);
    return prune(items);
  });
}

// The children array that directly holds item `id` (the tree root counts).
// Distinct from containerOf, which resolves a folder id to ITS children.
function arrayHolding(items: BookmarkItem[], id: string): BookmarkItem[] | undefined {
  if (items.some((it) => it.id === id)) return items;
  for (const item of items) {
    if (!isFolder(item)) continue;
    const hit = arrayHolding(item.children, id);
    if (hit) return hit;
  }
  return undefined;
}

// Replace bookmark targetId (at any depth) with a new folder containing
// [target, dragged], preserving the target's slot in its own parent. Returns
// the folder id (or null if either lookup fails). draggedId is removed from
// wherever it lives, then the folder is created.
export function createFolderWith(
  targetId: string,
  draggedId: string
): Promise<string | null> {
  return enqueue(async () => {
    const items = clone(cache);
    const target = findById(items, targetId);
    // A pin never folds into a folder (pins are top-level only).
    if (!target || isFolder(target) || isPinned(target)) return null;

    // Remove dragged from wherever it lives — top level or any nested folder.
    const dragged = removeById(items, draggedId);
    if (!dragged || isFolder(dragged) || isPinned(dragged)) return null; // combine is bookmarks-only

    // Re-find the containing array AFTER removal: if dragged shared the
    // target's parent and sat earlier, the target's index has shifted.
    const siblings = arrayHolding(items, targetId);
    if (!siblings) return null;
    const at = siblings.findIndex((it) => it.id === targetId);
    const folder: BookmarkFolder = {
      id: crypto.randomUUID(),
      type: "folder",
      name: "New folder",
      collapsed: false,
      children: [target, dragged],
    };
    siblings.splice(at, 1, folder);
    await commit(prune(items));
    return folder.id;
  });
}

export function toggleFolder(id: string): Promise<void> {
  return mutate((items) => {
    const folder = findById(items, id);
    if (!folder || !isFolder(folder)) return null;
    folder.collapsed = !folder.collapsed;
    return items;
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

// Armed-bookmark tracking on sessionStorage. Records the bookmark being
// "followed" so the shell can offer to update its saved url when the current
// params diverge. `url` is the SAVED bookmark url at arm/update time.
const ARMED_KEY = "fused.armedBookmark";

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
  if (isWorkspaceHost()) {
    handoff = { id, url };
    return;
  }
  try {
    sessionStorage.setItem(ARMED_KEY, JSON.stringify({ id, url }));
  } catch (e) {
    console.error("[fused] failed to arm bookmark:", e);
  }
  notifyArmedChanged();
}

/** A FAVOURITE'S ⌘-CLICK IN A WORKSPACE (SPEC §56 WS-29, WS-51): its page as
 *  a new tab of the host — from the host's sidebar or from a favourites list
 *  in a tab frame alike (`takeNewTabClick` reaches the top's host). True when
 *  it opened so (the click is taken); false for any other click and outside a
 *  workspace, and the row opens it here as before. In the HOST the bookmark
 *  is armed first, so the open carries it to the new tab as Shift's does
 *  (`takeArmedHandoff`); an arm the open did not take is let go. A tab frame
 *  arms nothing: the page opens in another tab, not in this document. */
export function openFavouriteInNewTab(
  e: Parameters<typeof takeNewTabClick>[0],
  b: { id: string; url: string },
  mac?: boolean,
): boolean {
  const inHost = isWorkspaceHost();
  if (inHost) armBookmark(b.id, b.url);
  if (takeNewTabClick(e, b.url, mac)) return true;
  if (inHost) takeArmedHandoff();
  return false;
}

export function disarmBookmark(): void {
  if (IS_WS_FRAME) {
    frameArmed = null;
    announceTabArmed(null);
    notifyArmedChanged();
    return;
  }
  if (isWorkspaceHost()) {
    // The tab that follows the bookmark lets go itself (its Breadcrumb, once
    // it hears of the change): here only an arm no open has taken yet.
    handoff = null;
    return;
  }
  try {
    sessionStorage.removeItem(ARMED_KEY);
  } catch (e) {
    console.error("[fused] failed to disarm bookmark:", e);
  }
  notifyArmedChanged();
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

// The armed bookmark, gated on the current page: null when nothing is armed
// OR the armed url's pathname differs from `pathname`. Sidebar highlighting
// reads through this so a stale armed entry (page changed, Breadcrumb's
// disarm effect not yet run — or never run, on routes without CrumbActions)
// can't keep the old row lit or block the exact-url fallback. Read-only: the
// permanent disarm on page change stays Breadcrumb's job.
export function getArmedBookmarkFor(pathname: string): ArmedBookmark | null {
  const armed = getArmedBookmark();
  if (!armed || splitBookmarkUrl(armed.url).pathname !== pathname) return null;
  return armed;
}

export function getArmedBookmark(): ArmedBookmark | null {
  if (IS_WS_FRAME) return frameArmed;
  // The host's chrome asks about the page on screen: the active tab's own.
  if (isWorkspaceHost()) return currentPageArm();
  try {
    const raw = sessionStorage.getItem(ARMED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.id === "string" && typeof parsed.url === "string") {
      return parsed;
    }
    return null;
  } catch {
    return null; // corrupt JSON -> treat as not armed
  }
}
