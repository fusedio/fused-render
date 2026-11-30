// THE NEW TASK CARD'S OPEN, ON A CANVAS PAGE (Akshil, 2026-11-30: "it opens
// tasks in explorer, rather than canvas editor mode").
//
// The rail's New task card hands itself to "the sidebar" by the explorer's own
// door for its target (`paneChatUrl(target, "")`: `/explorer/view/<path>?_side=
// claude&session_id=`). On a canvas page that target is the CLONE (or one node
// file in it), and the page's rail navigated to the href as written — so the
// reader left the canvas for the clone's listing in the explorer. The sidebar
// of a canvas page is its own right pane: a landing door onto the clone, or
// onto a node of it, opens THAT pane on its new-chat composer and goes nowhere.
import { VIEW_PREFIX } from "@platform/lib/router";
import { CHAT_PARAMS } from "@shell/claude-rail/claude-rail-lib";

/**
 * `href` read as a landing door onto this canvas's clone `dir`: `{ file: null }`
 * for the clone itself (the canvas chat), `{ file }` for a node file directly
 * under it (that node's chat). Null for everything else — a door naming a
 * conversation (`session_id`, `queued`, `run`: those have their own doors,
 * tasks-lib `taskHref`), a page that is not a chat door, a path outside the
 * clone or nested under it — which navigates as it always did.
 */
export function paneLandingHop(href: string, dir: string): { file: string | null } | null {
  let url: URL;
  try {
    url = new URL(href, "http://x");
  } catch {
    return null;
  }
  if (!url.pathname.startsWith(VIEW_PREFIX)) return null;
  if (url.searchParams.get("_side") !== "claude") return null;
  if (CHAT_PARAMS.some((k) => url.searchParams.get(k))) return null;
  let segs: string[];
  try {
    segs = url.pathname
      .slice(VIEW_PREFIX.length)
      .split("/")
      .filter((seg) => seg.length > 0)
      .map(decodeURIComponent);
  } catch {
    return null;
  }
  const fsPath = "/" + segs.join("/");
  const base = dir.replace(/\/+$/, "");
  if (!base) return null;
  if (fsPath === base) return { file: null };
  if (!fsPath.startsWith(base + "/")) return null;
  const file = fsPath.slice(base.length + 1);
  return !file || file.includes("/") ? null : { file };
}
