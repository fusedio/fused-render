// A RAIL CHAT'S PLACE IN THE LEFT TAB (owner, 2026-12-07): beside the open
// panel a list ring's click, and a rail window's Open (window A, the
// favourite card, a pinned window), show the chat's place in a tab — the tab
// already on it made active, else a new active one — with the chat in the
// panel, so the chat and its tab read as one. With the rail on the RIGHT the
// Tasks page stays independent: while its tab is on screen the left tab never
// moves. FROM THE LEFT BAR the place comes on every page, the Tasks page too
// (D1633; owner, 2026-12-13: "from left rail any time we open or double click
// it opens left tab as well as right tab, no matter if it is tasks page or
// not"). A place
// already on screen is left as it stands (owner, 2026-12-07: a canvas zooms
// to the task's node only when the switch changes tab — a click while that
// canvas is on screen leaves its view alone).
import type { TaskPulseTask } from "@platform/lib/api";
import { railOnLeft } from "@platform/lib/rail-side";
import { currentPageUrl, openInNewTab, topWorkspaceHost, type WsOpenTab } from "@platform/lib/workspace-bridge";
import { isTasksUrl } from "@shell/tasks-tab-lib";
import { sameUrl } from "@shell/workspace/workspace-lib";
import { placeTabHref } from "./claude-rail-lib";

/** The page path of a URL, decoded, without a trailing slash. */
function pagePath(url: string): string {
  const path = url.replace(/[?#].*$/, "").replace(/\/+$/, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The address of the right-most of `tabs` (strip order) that stands right
 *  of the tab on screen and is a COPY of it for place address `href` — on
 *  exactly `href`, or on exactly the shown tab's own address (a duplicate,
 *  D1656) — else null (D1657). Another VIEW of the page (`?_mode=git`,
 *  `?_mode=code`, another sort) is not a copy: with no duplicate a click on
 *  a place already on screen moves nothing, as before. */
export function rightOfShownTab(tabs: readonly Pick<WsOpenTab, "url" | "active">[], href: string): string | null {
  const shown = tabs.findIndex((x) => x.active);
  if (shown < 0) return null;
  const at = tabs[shown].url;
  for (let i = tabs.length - 1; i > shown; i--) if (sameUrl(tabs[i].url, href) || sameUrl(tabs[i].url, at)) return tabs[i].url;
  return null;
}
const rightOfShown = (href: string) => rightOfShownTab(topWorkspaceHost()?.openTabs?.(window.top ?? window) ?? [], href);

/** THE PLACE CHIP'S COPY (D1656/D1657): the address a press on the chip for
 *  place address `href` shows when the tab on screen is on that page and a
 *  copy of it (`rightOfShownTab`) stands further right — else null: the chip
 *  reads "here" on that page, and is an ordinary door on any other. ONE rule
 *  for whether the chip is a door (the workspace host) and where its press
 *  lands (PlaceTags), so a duplicate in Code mode or of a sorted folder is
 *  found by its own address, and a press never opens a third tab (Bugbot on
 *  #2949). */
export function placeCopyRight(tabs: readonly Pick<WsOpenTab, "url" | "active">[], href: string): string | null {
  const shown = tabs.find((x) => x.active);
  if (!shown || pagePath(shown.url) !== pagePath(href)) return null;
  return rightOfShownTab(tabs, href);
}

/** Where a press on the place chip for `href` goes: the copy right of the
 *  shown tab (`placeCopyRight`), else `href` itself. */
export function placeDoorHref(href: string): string {
  return placeCopyRight(topWorkspaceHost()?.openTabs?.(window.top ?? window) ?? [], href) ?? href;
}

/** Show `t`'s place (`placeTabHref`) as the active tab; whether it did. No
 *  workspace, the Tasks tab on screen beside a rail on the right, a row with
 *  no place, or the place's page already on screen (whatever its query)
 *  with no copy of it further right (D1657): nothing. */
export function showPlaceTab(t: Pick<TaskPulseTask, "canvas" | "target" | "project">): boolean {
  if (!topWorkspaceHost()) return false;
  // The active tab's page (`currentPageUrl`): the host's own address mirrors
  // it only for a page that can sit there (an embed or app page leaves Home).
  const here = currentPageUrl();
  if (isTasksUrl(here) && !railOnLeft()) return false;
  const tab = placeTabHref(t);
  if (!tab) return false;
  if (pagePath(tab) === pagePath(here)) {
    // …unless a tab RIGHT of the one on screen is on it too (a duplicate,
    // D1656): the right-most is the place's tab (D1657), shown by its own
    // address.
    const right = rightOfShown(tab);
    if (!right || !openInNewTab(right)) return false;
  } else if (!openInNewTab(tab)) return false;
  // The chat that follows rides on this tab's history step: Back takes both.
  topWorkspaceHost()?.joinNextRight?.();
  return true;
}

/** THE TASKS PAGE'S OPEN, BOTH SIDES (owner, 2026-12-07: "the open here should
 *  open the left panel and right panel both"): `t`'s place as the active left
 *  tab — the Tasks page's own guard aside, this IS its door — then its chat in
 *  the side panel, one history step (`joinNextRight`). False outside a
 *  workspace, or for a row with no place or no chat: the caller keeps its
 *  own door. */
export function openPlaceAndChat(t: Pick<TaskPulseTask, "canvas" | "target" | "project">, chatHref: string | null): boolean {
  const host = topWorkspaceHost();
  if (!host || !chatHref) return false;
  const tab = placeTabHref(t);
  if (!tab || !openInNewTab(tab)) return false;
  host.joinNextRight?.();
  openInNewTab(chatHref);
  return true;
}
