// THE CLONE'S CHAT DOORS, READ ON THE CANVAS PAGE.
//
// Chat doors are explorer URLs (`paneChatUrl`: `/explorer/view/<path>?_side=
// claude&session_id=…`). On a canvas page some of them name the CLONE, or a
// node file directly in it — and those belong in the page's own right pane,
// not in the explorer. `cloneEntryOfUrl` is the one reader of such a URL;
// `paneLandingHop` and CanvasWorkspace's `nodeHopFromUrl` both go through it.
import { canonFsPath, rootedFsPath } from "@platform/lib/path-url";
import { EMBED_PREFIX, VIEW_PREFIX } from "@platform/lib/router";
import { CHAT_PARAMS } from "@shell/claude-rail/claude-rail-lib";

/**
 * `url` read as an explorer link (view or embed) into the clone `dir`:
 * `file: null` for the clone itself, `file` for a file directly under it, and
 * the link's query. Null for any other page, a path outside the clone or
 * nested under it. Drive-letter paths compare in their canonical spelling, so
 * a Windows clone (`C:\…` or `C:/…`) matches its own links.
 */
export function cloneEntryOfUrl(
  url: string,
  dir: string,
): { file: string | null; params: URLSearchParams } | null {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://x");
  } catch {
    return null;
  }
  const prefix = [VIEW_PREFIX, EMBED_PREFIX].find((p) => parsed.pathname.startsWith(p));
  if (!prefix) return null;
  let segs: string[];
  try {
    segs = parsed.pathname
      .slice(prefix.length)
      .split("/")
      .filter((seg) => seg.length > 0)
      .map(decodeURIComponent);
  } catch {
    return null;
  }
  if (!segs.length) return null;
  const fsPath = rootedFsPath(segs.join("/")).replace(/\/+$/, "");
  const base = canonFsPath(dir).replace(/\/+$/, "");
  if (!base) return null;
  if (fsPath === base) return { file: null, params: parsed.searchParams };
  if (!fsPath.startsWith(base + "/")) return null;
  const file = fsPath.slice(base.length + 1);
  return !file || file.includes("/") ? null : { file, params: parsed.searchParams };
}

/**
 * THE NEW TASK CARD'S OPEN, ON A CANVAS PAGE (Akshil, 2026-11-30: "it opens
 * tasks in explorer, rather than canvas editor mode"). The card hands itself
 * to "the sidebar" by the explorer's landing door for its target — the clone,
 * or a node file in it — and the page's rail used to navigate there as
 * written. `{ file: null }`: the canvas chat's landing; `{ file }`: that
 * node's. Null for a door naming a conversation (`session_id`, `queued`,
 * `run`: those have their own doors, tasks-lib `taskHref`) and for every link
 * that is not a chat door onto this clone — which navigates as it always did.
 */
export function paneLandingHop(href: string, dir: string): { file: string | null } | null {
  const entry = cloneEntryOfUrl(href, dir);
  if (!entry || entry.params.get("_side") !== "claude") return null;
  if (CHAT_PARAMS.some((k) => entry.params.get(k))) return null;
  return { file: entry.file };
}
