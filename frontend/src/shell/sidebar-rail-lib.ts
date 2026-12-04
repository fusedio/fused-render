// What the collapsed rail shows below its nav icons (GlobalSidebar): the
// desk's apps, then its canvases, then the favourites — each capped so the
// rail stays a column of doors, not a second sidebar. Pure, so the caps, the
// split and the gates are testable without rendering the shell.
//
// …and, in a WORKSPACE HOST (tabs mode, `workspace_tabs_enabled`), the
// tabs-mode rail's own lists and its height fit (the second half below).
import type { Bookmark } from "@platform/lib/bookmarks";
import type { BotsPulse } from "@platform/lib/botsPulse";
import type { CurrentApp } from "@shell/current-apps-lib";
import type { TasksPulse } from "@shell/tasks-lib";

// Seven of each (owner, 2026-11-09: was 5 / 5 / 3); the rail's middle
// scrolls on a short window (sidebar.css `.sidebar-rail-scroll`). The
// favourites take the tabs-mode rail's cap (`RAIL_FAVS_MAX`, below).
export const RAIL_APPS_MAX = 7;
export const RAIL_CANVASES_MAX = 7;

/** The three groups in the order their sections show them, capped. `desk` is
 *  the whole desk in section order; it splits on `canvas` exactly as the
 *  sections do (CurrentAppsSection `inSection`). The canvases group follows
 *  the Canvases section's own gate (`canvases`: the feature on, owner 2026-10-22 — no
 *  sign-in half, so a new machine sees the group with the switch).
 *  `favourites` (`railFavourites`) are the FIRST SEVEN, in the seat the
 *  pinned bookmarks had: there are no pins any more (owner, 2026-12-04:
 *  "keep bookmark, remove pins"), so this rail shows what the tabs-mode one
 *  does, without its "more" button. */
export function railExtras({
  desk,
  favourites,
  canvases,
}: {
  desk: CurrentApp[];
  favourites: readonly Bookmark[];
  canvases: boolean;
}): { apps: CurrentApp[]; canvases: CurrentApp[]; favourites: Bookmark[] } {
  return {
    apps: desk.filter((a) => a.canvas === null).slice(0, RAIL_APPS_MAX),
    canvases: canvases ? desk.filter((a) => a.canvas !== null).slice(0, RAIL_CANVASES_MAX) : [],
    favourites: favourites.slice(0, RAIL_FAVS_MAX),
  };
}

// ---- the tabs-mode rail (owner, 2026-12-03) ---------------------------------
//
// In a workspace host the sidebar is ALWAYS this rail (platform/lib/
// sidebarstate): the Fused mark (Home) on top, then Tasks, Bots, AI Models,
// Community, a hairline, RECENT — apps and canvases in ONE list, last opened
// first — and every favourite bottom-anchored above the setup ring and
// Settings. No "+" doors, no Search, no scroll box: on a short window Recent
// gives up icons first (down to none), then the favourites are clipped,
// whole icons only (`fitTabsRail`) — and when not every favourite is drawn,
// the last seat is a "more" button (`railFavsShown`); Recent has one too,
// when an app or canvas the reader OPENED is not drawn (`railRecentsShown`).

/** At most this many Recent seats, whatever the height — on overflow the
 *  last is the more button (`railRecentsShown`). */
export const RAIL_RECENTS_MAX = 7;

/** When a desk row was last OPENED, for Recent's order: `opened_at`, else —
 *  never opened — when it was added. Task activity (`active_at`) never moves
 *  a row here (owner: "if I open app1, canvas1 and app2, order from top to
 *  bottom will be app2, canvas1, app1"). */
export function recentAt(a: Pick<CurrentApp, "openedAt" | "addedAt">): number {
  const opened = a.openedAt ?? 0;
  return opened > 0 ? opened : (a.addedAt ?? 0);
}

/** A desk row the reader has OPENED (`opened_at` set) — what Recent's more
 *  list holds (owner, 2026-12-04: only the opened ones). */
export function recentOpened(a: Pick<CurrentApp, "openedAt">): boolean {
  return (a.openedAt ?? 0) > 0;
}

/** Recent, whole: the desk's apps and (with the feature on) canvases, mixed,
 *  last opened first. A row that was NEVER opened sorts after every opened
 *  one (newest added first): the desk also gains rows by itself — a task that
 *  ran in a folder puts it there (`current_apps.observe`) — and such a row
 *  must not outrank what the user actually opened. Stable, so equal clocks
 *  keep the server's order. Uncapped: the rail's cap is in seats
 *  (`railRecentSeats`), and the opened head of this list is the more
 *  button's (`railRecentsListed`). */
export function railRecentsAll(desk: readonly CurrentApp[], canvases: boolean): CurrentApp[] {
  return desk
    .filter((a) => canvases || a.canvas === null)
    .map((a, i) => ({ a, i, opened: recentOpened(a), at: recentAt(a) }))
    .sort((x, y) => Number(y.opened) - Number(x.opened) || y.at - x.at || x.i - y.i)
    .map((x) => x.a);
}

/** Recent as the rail's seven seats see it: `railRecentsAll`, capped. */
export function railRecents(desk: readonly CurrentApp[], canvases: boolean): CurrentApp[] {
  return railRecentsAll(desk, canvases).slice(0, RAIL_RECENTS_MAX);
}

/** Recent's more list (owner, 2026-12-04: "on left rail we have recent apps,
 *  capped to 7, can we have a ... there as well, there it lists all recents
 *  opened"): the OPENED head of `railRecentsAll` — every app and canvas the
 *  reader opened, last opened first; a row never opened is left out. */
export function railRecentsListed(all: readonly CurrentApp[]): CurrentApp[] {
  const n = all.findIndex((a) => !recentOpened(a));
  return n === -1 ? all.slice() : all.slice(0, n);
}

/** The seats Recent asks the height fit for: one per row, at most seven. */
export function railRecentSeats(count: number): number {
  return Math.min(Math.max(0, count), RAIL_RECENTS_MAX);
}

/** ONE RULE FOR A GROUP'S MORE BUTTON, Recent's and the favourites': `items`
 *  in `seats` seats (at most `max`), of which the first `listed` are the
 *  ones its more list holds. While every listed one is drawn, the first
 *  `seats` items and no more button — a hidden item past them is no
 *  overflow; else the first `seats − 1` and `more` LAST, in the seat of the
 *  one it stands for, so the group is never taller than the fit allowed. No
 *  seat, nothing (not even more). Without `more` (none offered) an overflow
 *  just clips. */
export function railGroupShown<T>(
  items: readonly T[],
  more: T | undefined,
  seats: number,
  listed: number,
  max: number,
): T[] {
  const n = Math.min(Math.max(0, seats), max);
  if (listed <= n || more === undefined) return items.slice(0, n);
  return n === 0 ? [] : [...items.slice(0, n - 1), more];
}

/** What Recent draws in `seats` seats (owner, 2026-12-04: the "…" "only on
 *  overflow", as the favourites'): the more button only while an OPENED row
 *  (`opened`, the head of `recents`, `railRecentsListed`) is not drawn — so
 *  its first `seats − 1` icons are all opened ones; with every opened row
 *  drawn, the seats left are filled with never-opened rows as before, and a
 *  never-opened row that does not fit is no overflow. */
export function railRecentsShown<T>(recents: readonly T[], more: T | undefined, seats: number, opened: number): T[] {
  return railGroupShown(recents, more, seats, opened, RAIL_RECENTS_MAX);
}

/** At most seven favourite SEATS on the tabs-mode rail (D1577, owner,
 *  2026-12-03: "for bookmarks let's add a cap of 7") — Recent's cap. Still
 *  the cap; what changed (owner, 2026-12-04: a "more" item "only on
 *  overflow", as Chrome's » on its bookmarks bar) is that on overflow the
 *  LAST seat is the more button (`railFavsShown`): six icons and more. */
export const RAIL_FAVS_MAX = 7;

/** Every favourite the rail can show, in order: the + menu's list
 *  (shell/workspace/newtab-lib) — `all` is the bookmarks flattened out of
 *  their folders in the sidebar's order (bookmarks `allBookmarks`), a missing
 *  one left out, so it never costs a seat. Not capped: the cap is in seats
 *  (`railFavSeats`), and the more button's list is this one whole. */
export function railFavourites(all: readonly Bookmark[], missing: (id: string) => boolean): Bookmark[] {
  return all.filter((b) => !missing(b.id));
}

/** The seats the favourites ask the height fit for: one per favourite, at
 *  most seven (`RAIL_FAVS_MAX`) — the more button sits in one of them. */
export function railFavSeats(count: number): number {
  return Math.min(Math.max(0, count), RAIL_FAVS_MAX);
}

/** What the favourites group draws in `seats` seats (the fit's answer, at
 *  most `railFavSeats`): every favourite when they all fit; else the first
 *  `seats − 1` and `more` LAST, in the seat of the one it stands for — so the
 *  group is never taller than the fit allowed. No seat, nothing (not even
 *  more); never a more when everything is shown. Without `more` (none
 *  offered) an overflow just clips. */
export function railFavsShown<T>(favs: readonly T[], more: T | undefined, seats: number): T[] {
  // Every favourite is in its more list.
  return railGroupShown(favs, more, seats, favs.length, RAIL_FAVS_MAX);
}

// THE RAIL'S GEOMETRY, as sidebar.css draws it — restated so the fit is plain
// arithmetic, measured once per resize instead of laid out and re-measured
// per icon. `.sidebar-rail-btn` is 28px; `.sidebar-rail-items` spaces its
// children with a 4px gap; a `.sidebar-rail-sep` is 1px plus 4px margin
// either side; a `.sidebar-rail-flex` push is a child of no height of its
// own. Change one there, change it here.
export const RAIL_ICON_PX = 28;
export const RAIL_GAP_PX = 4;
export const RAIL_SEP_PX = 9;

/** What an item asks for above itself (SidebarFrame `SidebarRailItem`). */
export interface RailSlot {
  dividerBefore?: boolean;
  pinBottom?: boolean;
}

/** The least height a flat run of rail items takes (no scroll boxes — the
 *  tabs-mode rail has none): each icon, the push and hairline it asks for,
 *  and the gap between every two children. */
export function railStackPx(items: readonly RailSlot[]): number {
  let children = 0;
  let px = 0;
  for (const it of items) {
    if (it.pinBottom) children += 1; // the push: no height, one more gap
    if (it.dividerBefore) {
      children += 1;
      px += RAIL_SEP_PX;
    }
    children += 1;
    px += RAIL_ICON_PX;
  }
  return px + Math.max(0, children - 1) * RAIL_GAP_PX;
}

/** The tabs-mode rail with `r` Recent seats and `f` favourite seats, its
 *  groups' hairlines and the bottom push set: the first Recent seat starts
 *  the section under Community; the first favourite is pushed to the bottom
 *  behind a hairline; under favourites the foot (setup ring, Settings) takes
 *  a hairline, with none it takes the push — the old pinned favourites'
 *  rules exactly. `recents` is the whole of Recent (`railRecentsAll`), its
 *  first `recentsOpened` the opened ones (all of them when left out), and
 *  `recentsMore` the button its seats end in on overflow
 *  (`railRecentsShown`) — so it closes the Recent group, above the
 *  favourites' hairline; `favs` is every favourite (`railFavourites`),
 *  `favsMore` theirs (`railFavsShown`). */
export function tabsRail<T extends RailSlot>(
  {
    top,
    recents,
    recentsOpened,
    recentsMore,
    favs,
    favsMore,
    foot,
  }: {
    top: readonly T[];
    recents: readonly T[];
    recentsOpened?: number;
    recentsMore?: T;
    favs: readonly T[];
    favsMore?: T;
    foot: readonly T[];
  },
  r: number,
  f: number,
): T[] {
  const rs = railRecentsShown(recents, recentsMore, r, recentsOpened ?? recents.length).map((it, i) =>
    i === 0 ? { ...it, dividerBefore: true } : it,
  );
  const fs = railFavsShown(favs, favsMore, f).map((it, i) =>
    i === 0 ? { ...it, dividerBefore: true, pinBottom: true } : it,
  );
  const ft = foot.map((it, i) => (i === 0 ? { ...it, pinBottom: fs.length === 0, dividerBefore: fs.length > 0 } : it));
  return [...top, ...rs, ...fs, ...ft];
}

/** How many Recent and favourite seats fit `space` px (the rail's
 *  item column, measured): the two lists SHRINK AT THE SAME RATE, each to half of
 *  the room (owner, 2026-12-03: "the recents and the bookmarks should have
 *  50% height, basically both should shrink at same rate") — the list
 *  showing MORE icons gives one up, a tie is Recent's to pay, so the two are
 *  never more than one apart once both have given, and a list shorter than
 *  its half leaves the rest to the other. Whole icons only, never a scroll.
 *  A seat is an icon or a more button, the same 28px, so the more buttons
 *  change no sum (owner, 2026-12-04). A `space` of null (not measured yet)
 *  fits every seat. */
export type RailFit = { recents: number; favs: number };
export type RailParts = {
  top: readonly RailSlot[];
  recents: readonly RailSlot[];
  recentsOpened?: number;
  recentsMore?: RailSlot;
  favs: readonly RailSlot[];
  favsMore?: RailSlot;
  foot: readonly RailSlot[];
};

export function fitTabsRail(parts: RailParts, space: number | null): RailFit {
  // Seats, not rows: past seven a group is at most seven, its more button
  // in the last when an item of its list is left out.
  let r = railRecentSeats(parts.recents.length);
  let f = railFavSeats(parts.favs.length);
  if (space === null) return { recents: r, favs: f };
  const fits = () => railStackPx(tabsRail(parts, r, f)) <= space;
  while (r + f > 0 && !fits()) {
    if (r >= f) r--;
    else f--;
  }
  return { recents: r, favs: f };
}

/** A RESIZE RE-RENDERS THE RAIL ONLY WHEN ITS FIT CHANGES (D1572: resize cost
 *  in tabs mode). The measured height moves every frame of a window drag;
 *  the fit only every icon or so. Given the fit on screen (`shown`), the
 *  parts it was fitted from and the new height: the new fit when it differs,
 *  else null — nothing to draw again. Compared with what is SHOWN, not with
 *  a remembered answer, so a desk that changed between two measurements is
 *  never mistaken for "no change". */
export function refitTabsRail(shown: RailFit, parts: RailParts, space: number): RailFit | null {
  const next = fitTabsRail(parts, space);
  return next.recents === shown.recents && next.favs === shown.favs ? null : next;
}

// THE TASKS AND BOTS ICONS' DOTS (`.sidebar-rail-dot`), the Claude rail's own
// doors' rules (ClaudeRail `tasksDot` / `botsDot`): red waits on the reader,
// yellow runs, green is news not yet seen — the Tasks one suppressed while
// the Tasks page is the one on screen. Null: no dot.
export type RailDot = "is-attention" | "is-running" | "is-unread";

export function tasksRailDot(
  p: Pick<TasksPulse, "attention" | "blocked" | "running" | "unseen">,
  tasksHere: boolean,
): RailDot | null {
  if (p.attention + p.blocked > 0) return "is-attention";
  if (p.running > 0) return "is-running";
  return !tasksHere && p.unseen > 0 ? "is-unread" : null;
}

export function botsRailDot(p: Pick<BotsPulse, "waiting" | "running" | "unread">): RailDot | null {
  return p.waiting > 0 ? "is-attention" : p.running > 0 ? "is-running" : p.unread > 0 ? "is-unread" : null;
}
