// What the collapsed rail shows below its nav icons (GlobalSidebar): the
// desk's apps, then its canvases, then the pinned bookmarks — each capped so
// the rail stays a column of doors, not a second sidebar. Pure, so the caps,
// the split and the gates are testable without rendering the shell.
//
// …and, in a WORKSPACE HOST (tabs mode, `workspace_tabs_enabled`), the
// tabs-mode rail's own lists and its height fit (the second half below).
import type { Bookmark } from "@platform/lib/bookmarks";
import type { BotsPulse } from "@platform/lib/botsPulse";
import type { CurrentApp } from "@shell/current-apps-lib";
import type { TasksPulse } from "@shell/tasks-lib";

// Seven of each (owner, 2026-11-09: was 5 / 5 / 3); the rail's middle
// scrolls on a short window (sidebar.css `.sidebar-rail-scroll`).
export const RAIL_APPS_MAX = 7;
export const RAIL_CANVASES_MAX = 7;
export const RAIL_PINS_MAX = 7;

/** The three groups in the order their sections show them, capped. `desk` is
 *  the whole desk in section order; it splits on `canvas` exactly as the
 *  sections do (CurrentAppsSection `inSection`). The canvases group follows
 *  the Canvases section's own gate (`canvases`: the feature on, owner 2026-10-22 — no
 *  sign-in half, so a new machine sees the group with the switch). */
export function railExtras({
  desk,
  pins,
  canvases,
}: {
  desk: CurrentApp[];
  pins: Bookmark[];
  canvases: boolean;
}): { apps: CurrentApp[]; canvases: CurrentApp[]; pins: Bookmark[] } {
  return {
    apps: desk.filter((a) => a.canvas === null).slice(0, RAIL_APPS_MAX),
    canvases: canvases ? desk.filter((a) => a.canvas !== null).slice(0, RAIL_CANVASES_MAX) : [],
    pins: pins.slice(0, RAIL_PINS_MAX),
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
// whole icons only (`fitTabsRail`).

/** At most this many Recent icons, whatever the height. */
export const RAIL_RECENTS_MAX = 7;

/** When a desk row was last OPENED, for Recent's order: `opened_at`, else —
 *  never opened — when it was added. Task activity (`active_at`) never moves
 *  a row here (owner: "if I open app1, canvas1 and app2, order from top to
 *  bottom will be app2, canvas1, app1"). */
export function recentAt(a: Pick<CurrentApp, "openedAt" | "addedAt">): number {
  const opened = a.openedAt ?? 0;
  return opened > 0 ? opened : (a.addedAt ?? 0);
}

/** Recent: the desk's apps and (with the feature on) canvases, mixed, last
 *  opened first, capped. A row that was NEVER opened sorts after every opened
 *  one (newest added first): the desk also gains rows by itself — a task that
 *  ran in a folder puts it there (`current_apps.observe`) — and such a row
 *  must not outrank what the user actually opened. Stable, so equal clocks
 *  keep the server's order. */
export function railRecents(desk: readonly CurrentApp[], canvases: boolean): CurrentApp[] {
  return desk
    .filter((a) => canvases || a.canvas === null)
    .map((a, i) => ({ a, i, opened: (a.openedAt ?? 0) > 0, at: recentAt(a) }))
    .sort((x, y) => Number(y.opened) - Number(x.opened) || y.at - x.at || x.i - y.i)
    .slice(0, RAIL_RECENTS_MAX)
    .map((x) => x.a);
}

/** At most seven favourites on the tabs-mode rail (owner, 2026-12-03: "for
 *  bookmarks let's add a cap of 7") — Recent's cap; the rest are the +
 *  menu's Favourites list. */
export const RAIL_FAVS_MAX = 7;

/** The rail's favourites: the FIRST SEVEN of the + menu's list
 *  (shell/workspace/newtab-lib) — `all` is the bookmarks flattened out of
 *  their folders in the sidebar's order (bookmarks `allBookmarks`), a missing
 *  one left out before the cap, so it never costs a seat. Pinned or not is no
 *  longer a difference here — there is no pin in tabs mode. */
export function railFavourites(all: readonly Bookmark[], missing: (id: string) => boolean): Bookmark[] {
  return all.filter((b) => !missing(b.id)).slice(0, RAIL_FAVS_MAX);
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

/** The tabs-mode rail with `r` Recent and `f` favourite icons, its groups'
 *  hairlines and the bottom push set: the first Recent icon starts the
 *  section under Community; the first favourite is pushed to the bottom
 *  behind a hairline; under favourites the foot (setup ring, Settings) takes
 *  a hairline, with none it takes the push — today's pinned favourites'
 *  rules exactly. */
export function tabsRail<T extends RailSlot>(
  { top, recents, favs, foot }: { top: readonly T[]; recents: readonly T[]; favs: readonly T[]; foot: readonly T[] },
  r: number,
  f: number,
): T[] {
  const rs = recents.slice(0, Math.max(0, r)).map((it, i) => (i === 0 ? { ...it, dividerBefore: true } : it));
  const fs = favs
    .slice(0, Math.max(0, f))
    .map((it, i) => (i === 0 ? { ...it, dividerBefore: true, pinBottom: true } : it));
  const ft = foot.map((it, i) => (i === 0 ? { ...it, pinBottom: fs.length === 0, dividerBefore: fs.length > 0 } : it));
  return [...top, ...rs, ...fs, ...ft];
}

/** How many Recent and favourite icons fit `space` px (the rail's item
 *  column, measured): the two lists SHRINK AT THE SAME RATE, each to half of
 *  the room (owner, 2026-12-03: "the recents and the bookmarks should have
 *  50% height, basically both should shrink at same rate") — the list
 *  showing MORE icons gives one up, a tie is Recent's to pay, so the two are
 *  never more than one apart once both have given, and a list shorter than
 *  its half leaves the rest to the other. Whole icons only, never a scroll.
 *  A `space` of null (not measured yet) fits everything. */
export type RailFit = { recents: number; favs: number };
export type RailParts = {
  top: readonly RailSlot[];
  recents: readonly RailSlot[];
  favs: readonly RailSlot[];
  foot: readonly RailSlot[];
};

export function fitTabsRail(parts: RailParts, space: number | null): RailFit {
  let r = parts.recents.length;
  let f = parts.favs.length;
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

/** The bookmark a Shift+click in the sidebar landed on (a workspace host arms
 *  it before opening the new tab): a row's id (the expanded Favourites), else
 *  the first pinned bookmark at the link's address (a collapsed rail icon).
 *  Null for anything else, or an address that is not this server's. */
export function shiftClickBookmark(
  link: { closest(selector: string): unknown; getAttribute(name: string): string | null },
  pins: readonly { id: string; url: string }[],
): { id: string; url: string } | null {
  const href = link.getAttribute("href");
  if (!href || !href.startsWith("/") || href.startsWith("//")) return null;
  const row = link.closest(".bookmark-row[data-id]") as { getAttribute(name: string): string | null } | null;
  const id = row?.getAttribute("data-id") ?? null;
  if (id) return { id, url: href };
  if (!link.closest(".sidebar-rail-btn")) return null;
  const pin = pins.find((b) => b.url === href);
  return pin ? { id: pin.id, url: href } : null;
}
