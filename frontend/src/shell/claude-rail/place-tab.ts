// A RAIL CHAT'S PLACE IN THE LEFT TAB (owner, 2026-12-07): beside the open
// panel a list ring's click, and a rail window's Open (window A, the
// favourite card, a pinned window), show the chat's place in a tab — the tab
// already on it made active, else a new active one — with the chat in the
// panel, so the chat and its tab read as one. The Tasks page stays
// independent: while its tab is on screen the left tab never moves. A place
// already on screen is left as it stands (owner, 2026-12-07: a canvas zooms
// to the task's node only when the switch changes tab — a click while that
// canvas is on screen leaves its view alone).
import type { TaskPulseTask } from "@platform/lib/api";
import { currentPageUrl, openInNewTab, topWorkspaceHost } from "@platform/lib/workspace-bridge";
import { isTasksUrl } from "@shell/tasks-tab-lib";
import { taskHref } from "@shell/tasks-lib";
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

/** Show `t`'s place (`placeTabHref`) as the active tab; whether it did. No
 *  workspace, the Tasks tab on screen, a row with no place, or the place's
 *  page already on screen (whatever its query): nothing. */
export function showPlaceTab(t: Pick<TaskPulseTask, "canvas" | "target" | "project">): boolean {
  if (!topWorkspaceHost()) return false;
  // The active tab's page (`currentPageUrl`): the host's own address mirrors
  // it only for a page that can sit there (an embed or app page leaves Home).
  const here = currentPageUrl();
  if (isTasksUrl(here)) return false;
  const tab = placeTabHref(t);
  if (!tab || pagePath(tab) === pagePath(here)) return false;
  if (!openInNewTab(tab)) return false;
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
export function openPlaceAndChat(t: Pick<TaskPulseTask, "canvas" | "target" | "project"> & Parameters<typeof taskHref>[0]): boolean {
  const host = topWorkspaceHost();
  const chat = t.session_id ? taskHref(t) : null;
  if (!host || !chat) return false;
  const tab = placeTabHref(t);
  if (!tab || !openInNewTab(tab)) return false;
  host.joinNextRight?.();
  openInNewTab(chat);
  return true;
}
