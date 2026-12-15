// WHETHER A CHAT'S DOOR STAYS ON THE PAGE ON SCREEN (the favourite card's
// Open, Akshil 2026-11-09: its ↗ only when Open takes the reader somewhere
// else). Pure: the rail's cards ask it against the window's address, which in
// a workspace is the active tab's page.
import { rewriteLegacyUrl } from "@platform/lib/router";
import { appPathFromPath } from "./current-apps-lib";

/**
 * A chat door (`taskHref`, `chatUrl`: `/explorer/view/<path>?…&session_id=`)
 * that belongs to the app folder `dir`: its path is the folder or under it,
 * and it names a session or a queued entry.
 */
function chatOnApp(href: string, dir: string): boolean {
  const url = new URL(href, "http://x");
  // The explorer's path segment: `/explorer/view` + the fs path — which on
  // Windows is `C:/…` with no leading slash of its own, so the one the route
  // added comes off before the compare.
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  path = path.replace(/^\/explorer\/(view|embed)/, "").replace(/^\/(?=[A-Za-z]:)/, "");
  const base = dir.replace(/\/+$/, "");
  if (!(path === base || path.startsWith(base + "/"))) return false;
  return !!url.searchParams.get("session_id") || !!url.searchParams.get("queued");
}

/**
 * The door lands here when its page is the one on screen — the same path,
 * only the chat beside it changes (a canvas's chat on that canvas, a file's
 * on that file) — or, on an app page, when it is one of that app's own chats
 * (`chatOnApp`): the app stays where it is and the chat opens beside it.
 * `pathname` is the page's now (`location.pathname`).
 */
export function opensOnThisPage(href: string, pathname: string): boolean {
  let want: string;
  try {
    want = new URL(rewriteLegacyUrl(href), "http://x").pathname;
  } catch {
    return false;
  }
  if (want === pathname) return true;
  const app = appPathFromPath(pathname);
  return app !== null && chatOnApp(href, app);
}
