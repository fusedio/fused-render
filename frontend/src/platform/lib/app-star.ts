// ONE STAR PER APP (D1700). An app can be starred from two places — the
// explorer's ★ at the tail of the path, standing on the app's folder or on its
// entry page, and the /apps gallery's ★ on its card — and each used to save a
// different address: the explorer the folder it stood on, the gallery the
// entry page its card opens. A star made in one did not show in the other.
//
// The canonical star of an app is its ENTRY PAGE (`appStarUrl`) — the app's
// address everywhere else (D269: a card opens the page; D1595: the app's
// address is its entry page in the explorer), and what the gallery always
// saved. An app with no page is starred on its folder.
//
// Every star that was saved before this — on the folder, on the entry page or
// on the app page `/apps/<folder>` (a gallery star of a block-listed copy) —
// still counts: `isAppStar` reads all three as the app's star, so nothing is
// lost and nothing has to be rewritten on disk. A saved VIEW (an address with
// parameters) is not an app star: it stays a bookmark of its own, as it always
// was (the explorer's exact-view match, Breadcrumb `ViewBookmarkStar`).
//
// DOM-free on purpose (no router import): the gallery, the explorer and the
// + menu all read through it, and its tests need no window. The server's twin
// is `bookmarks.plain_star_paths` (fused_render/shell/bookmarks.py), which the
// gallery's Favourites filter reads.
import { canonFsPath, encodeFsPathSegments, rootedFsPath } from "./path-url";

/** An app as a star sees it: its folder, and its entry page when it has one. */
export interface StarApp {
  folder: string;
  entry: string | null;
}

const VIEW_PREFIXES = ["/explorer/view/", "/explorer/embed/", "/view/", "/embed/"];
const APP_PAGE_PREFIX = "/apps/";

// A path compared as the shell spells it, without a trailing slash (a folder
// url may carry one; the root keeps its own).
function key(p: string): string {
  const c = canonFsPath(p);
  return c.length > 1 ? c.replace(/\/+$/, "") : c;
}

function decodeRest(rest: string): string | null {
  try {
    const joined = rest
      .split("/")
      .filter((s) => s.length > 0)
      .map(decodeURIComponent)
      .join("/");
    return joined ? rootedFsPath(joined) : null;
  } catch {
    return null; // malformed percent-encoding names nothing
  }
}

/** The path a favourite's address stars, when it stars a PLAIN item: the file
 *  or folder of an explorer address with no parameters, or the folder of an
 *  app page (`/apps/<folder>`). Null for a saved view (any query), a shell
 *  page (`/explorer/view/_prefs`), a remote location, or anything else. */
export function plainStarPath(url: string): string | null {
  const cut = url.search(/[?#]/);
  const path = cut === -1 ? url : url.slice(0, cut);
  const tail = cut === -1 ? "" : url.slice(cut);
  if (tail !== "" && tail !== "?" && tail !== "#") return null;
  const prefix = [...VIEW_PREFIXES, APP_PAGE_PREFIX].find((p) => path.startsWith(p));
  if (!prefix) return null;
  const rest = path.slice(prefix.length);
  // A single `_`-segment is a shell sentinel (`_prefs`, `_panel`), not a path.
  if (!rest.includes("/") && rest.startsWith("_")) return null;
  const fsPath = decodeRest(rest);
  if (fsPath === null || fsPath.startsWith("s3://")) return null;
  return fsPath;
}

/** Does `url` star `app` — its folder, its entry page or its app page, with no
 *  parameters? */
export function isAppStar(url: string, app: StarApp): boolean {
  const p = plainStarPath(url);
  if (p === null) return false;
  const k = key(p);
  return k === key(app.folder) || (app.entry !== null && k === key(app.entry));
}

/** Every favourite that stars `app`, in the order given. Unstarring removes
 *  them all, so an old star of the other form cannot keep the ★ lit. */
export function appStars<T extends { url: string }>(items: readonly T[], app: StarApp): T[] {
  return items.filter((b) => isAppStar(b.url, app));
}

/** The address a new star of `app` saves: its entry page, or its folder when
 *  it has none. Spelled as the router's `viewUrlForFsPath` spells it. */
export function appStarUrl(app: StarApp): string {
  return "/explorer/view/" + encodeFsPathSegments(app.entry ?? app.folder);
}
