// The /browser URL space: one workspace tab per browser tab (fused_render/browser_tabs), and this module is the ONE
// place that spells it (the apps/bots/routes.ts posture: the shell's dispatcher, the strip's kinds and the + menu ask
// here).
//
//   /browser/<tab id>        one browser tab: its chrome and the empty box the desktop app covers with the real
//                            Chromium view. Ids are `bt_` + 12 hex (browser_tabs/tabs.py); the web page's URL is
//                            STATE of the tab, never part of this path, so the strip's "same-origin paths only" rule
//                            holds and a closed tab reopens by its id.
//   /browser/new[?profile=]  the page that makes one: picks (or makes) a profile, creates the tab, then replaces
//                            its own address with the tab's.
//
// Anything else under the prefix (`/browser/x`, a second segment) is no tab: the page says so plainly.

export const BROWSER_TAB_PREFIX = "/browser/";

/** The + menu's "New browser tab" (shell/workspace NewTabMenu). */
export const NEW_BROWSER_TAB_URL = "/browser/new";

const TAB_ID = /^bt_[0-9a-f]{12}$/;
const PROFILE_ID = /^bp_[0-9a-f]{12}$/;

export const isBrowserTabId = (id: string): boolean => TAB_ID.test(id);
export const isBrowserProfileId = (id: string): boolean => PROFILE_ID.test(id);

export function browserTabUrl(id: string): string {
  return BROWSER_TAB_PREFIX + id;
}

/** What a `/browser/…` path names: a tab, the new-tab page, or nothing we know (null) — including any path outside
 *  the prefix. */
export type BrowserRoute = { kind: "tab"; id: string } | { kind: "new"; profile: string | null } | { kind: "unknown" };

export function browserRouteOf(path: string, search = ""): BrowserRoute | null {
  if (!path.startsWith(BROWSER_TAB_PREFIX)) return null;
  const rest = path.slice(BROWSER_TAB_PREFIX.length);
  if (rest === "new") {
    const p = new URLSearchParams(search).get("profile");
    return { kind: "new", profile: p && isBrowserProfileId(p) ? p : null };
  }
  return isBrowserTabId(rest) ? { kind: "tab", id: rest } : { kind: "unknown" };
}

export const isBrowserPath = (path: string): boolean => path.startsWith(BROWSER_TAB_PREFIX);
