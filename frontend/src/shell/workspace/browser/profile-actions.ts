// WHAT THE PROFILE UI DOES TO TABS (D1741, SPEC BT-15), from whichever
// document draws it: a browser tab's page, the window's own (the + menu), or
// Settings. Every tab change goes through the window's host.
import { workspaceHost, type WorkspaceHostApi } from "@platform/lib/workspace-bridge";
import { noteProfileUsed } from "@platform/lib/browser-profiles";
import { spaLinkProps } from "@platform/lib/router";
import { BROWSER_PAGE, browserPageUrl, isWebUrl, keptOf, startPageUrl, tabProfile, webUrlOf } from "./browser-lib";
import { historyPageUrl } from "./history-lib";

/** The window's host: this document's, a tab frame's parent's, or the top's
 *  (a modal frame such as Settings). Null outside a host. */
export function profileHost(): WorkspaceHostApi | null {
  const own = workspaceHost();
  if (own) return own;
  try {
    return (window.top as (Window & { _fusedWorkspace?: WorkspaceHostApi }) | null)?._fusedWorkspace ?? null;
  } catch {
    return null;
  }
}

/** A new browser tab in `profile` on the start page (D1740), at the end of
 *  the strip. */
export function openNewTabIn(profile: string): void {
  noteProfileUsed(profile);
  profileHost()?.openPage(startPageUrl(profile), { newTab: true });
}

/** `url` in `profile`: the tab already on it there, else a new one. */
export function openPageIn(url: string, profile: string): void {
  if (!isWebUrl(url)) return openNewTabIn(profile);
  noteProfileUsed(profile);
  profileHost()?.browser?.open(url, { profile });
}

/** THIS browser tab, again, in `profile` (a blank tab switching in place,
 *  D1741 default D2): a view's profile is fixed at its making, so the page
 *  loads again on its address with the new profile; its chat stays. */
export function switchThisTab(profile: string): void {
  noteProfileUsed(profile);
  const href = location.href;
  history.replaceState(history.state, "", browserPageUrl(webUrlOf(href), { ...keptOf(href), profile }));
  location.reload();
}

/** A profile's History page (D1743): the tab already on it, else a new one. */
export function openHistoryPage(profile: string): void {
  profileHost()?.openPage(historyPageUrl(profile), { newTab: true });
}

/** A profile's folder in the explorer, as a new tab. */
export function openProfileFolder(path: string): void {
  if (!path) return;
  profileHost()?.openPage(spaLinkProps(path, { isDir: true }).href, { newTab: true });
}

/** How many browser tabs of this window are in `profile` (a tab naming
 *  none is `defaultId`'s); `self` is this document's own url when it is a
 *  tab the host does not list for it. */
export function profileTabCount(profile: string, defaultId: string | null): number {
  let urls: string[] = [];
  try {
    urls = (profileHost()?.openTabs?.(window) ?? []).map((t) => t.url);
  } catch {
    urls = [];
  }
  // A browser tab's own page is not among "every tab but this one".
  if (location.pathname === BROWSER_PAGE) urls.push(location.pathname + location.search);
  return urls.filter((u) => {
    try {
      return new URL(u, "http://x.invalid").pathname === BROWSER_PAGE && tabProfile(u, defaultId) === profile;
    } catch {
      return false;
    }
  }).length;
}

/** A deleted profile's tabs close in this window (before the server deletes it). */
export function closeProfileTabs(profile: string, defaultId: string | null): void {
  profileHost()?.browser?.closeProfileTabs?.(profile, defaultId);
}
