// The sidebar's rail (GlobalSidebar): its lists and its height fit. Pure, so
// the caps, the order and the fit are testable without rendering the shell.
import type { BotsPulse } from "@platform/lib/botsPulse";
import type { CurrentApp } from "@shell/current-apps-lib";
import type { TasksPulse } from "@shell/tasks-lib";

// ---- the rail (owner, 2026-12-03) -------------------------------------------
//
// The sidebar is ALWAYS this rail (platform/ui/sidebar/SidebarFrame): the
// Fused mark (Home) on top, then Tasks, Bots, AI Models,
// Community, a hairline, RECENT — apps and canvases in ONE list, last opened
// first — then the setup ring and Settings, bottom-anchored. No favourites
// (owner, 2026-12-05: "bookmarks need to be removed from bottom left sidebar
// rail"), no "+" doors, no Search, no scroll box: on a short window Recent
// gives up icons (down to none), whole icons only (`fitTabsRail`).

// THE BAR'S PAGE ICONS, top to bottom. On its own: Tasks, Bots, AI Models,
// Community. CARRYING THE TASK RAIL ("Tasks on the left"; D1619; Akshil,
// 2026-12-11: the bar reads +, Bots, Tasks, New task, "no separator in top
// part of the rail"): none of its own — AI Models and Community leave the
// bar (Models heads the Settings menu, Community is a row of the + menu),
// and Bots and Tasks are the rail's own doors under the +, each with its
// window A card (D1620; claude-rail ClaudeRail `navDoor`).
export type RailPage = "tasks" | "bots" | "ai-models" | "marketplace";

export function railPages(railRides: boolean): readonly RailPage[] {
  return railRides ? [] : ["tasks", "bots", "ai-models", "marketplace"];
}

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
 *  rail has none): each icon, the push and hairline it asks for,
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

/** The rail with `r` Recent icons, its hairline and the bottom push set:
 *  the first Recent icon starts the section under Community behind a
 *  hairline; the foot (setup ring, Settings) is pushed to the bottom. */
export function tabsRail<T extends RailSlot>(
  { top, recents, foot }: { top: readonly T[]; recents: readonly T[]; foot: readonly T[] },
  r: number,
): T[] {
  const rs = recents.slice(0, Math.max(0, r)).map((it, i) => (i === 0 ? { ...it, dividerBefore: true } : it));
  const ft = foot.map((it, i) => (i === 0 ? { ...it, pinBottom: true } : it));
  return [...top, ...rs, ...ft];
}

export type RailParts = {
  top: readonly RailSlot[];
  recents: readonly RailSlot[];
  foot: readonly RailSlot[];
};

/** How many Recent icons fit `space` px (the rail's item column, measured):
 *  whole icons only, never a scroll. A `space` of null (not measured yet)
 *  fits every icon. */
export function fitTabsRail(parts: RailParts, space: number | null): number {
  let r = parts.recents.length;
  if (space === null) return r;
  while (r > 0 && railStackPx(tabsRail(parts, r)) > space) r--;
  return r;
}

/** A RESIZE RE-RENDERS THE RAIL ONLY WHEN ITS FIT CHANGES (D1572: resize
 *  cost). The measured height moves every frame of a window drag;
 *  the fit only every icon or so. Given the fit on screen (`shown`), the
 *  parts it was fitted from and the new height: the new fit when it differs,
 *  else null — nothing to draw again. Compared with what is SHOWN, not with
 *  a remembered answer, so a desk that changed between two measurements is
 *  never mistaken for "no change". */
export function refitTabsRail(shown: number, parts: RailParts, space: number): number | null {
  const next = fitTabsRail(parts, space);
  return next === shown ? null : next;
}

// THE TASKS AND BOTS ICONS' DOTS (`.sidebar-rail-dot`): red waits on the
// reader, yellow runs, green is news not yet seen — the Tasks one suppressed
// while the Tasks page is the one on screen. Null: no dot.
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
