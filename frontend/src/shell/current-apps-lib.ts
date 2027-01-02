// The sidebar's "Current apps" section (D487, redesigned 2026-08-26): the apps
// on the user's desk, read from a STORE of their own (`GET /api/current-apps`,
// fused_render/current_apps.py) rather than derived from the task pulse.
//
// The rules live server-side and are worth restating here because this file
// used to hold the old ones: a NEW task adds its app to the table; nothing
// removes one automatically (archive every task and the row stays); the row's
// cross removes the app AND archives every task under it. Every kind of app
// counts — any workspace folder with a declared page (`~/Fused/local`,
// `~/Fused/showcase`, …) and linked apps anywhere on disk (the registered-apps
// registry). What this file keeps is the CLIENT half: the row shape, the
// containment test the app page's Tasks tab applies, and the page's URL codec.
//
// EVERY app is rendered — the list is not capped (owner, 2026-08-26).
import { encodeFsPathSegments, rootedFsPath } from "@platform/lib/path-url";
import type { CurrentAppEntry } from "@platform/lib/api";

export interface CurrentApp {
  /** Absolute app folder, forward-slash (canonical server form) — the key. */
  path: string;
  /** The folder name — the row's label. */
  name: string;
  /** The page to run (canonical path), or null when the folder has none —
   *  where the row opens (`appOpenUrl`, D1595), the same target as the app
   *  page's own "Open" button. */
  entry: string | null;
  /** `linked` for a registry folder outside the workspace, else `workspace`. */
  kind: "workspace" | "linked";
  /** The canvas this row is a clone of, or null for an app folder — the
   *  sidebar splits the desk on it (Projects / Canvases) and a canvas row
   *  opens the canvas's editor. The server's answer (current_apps
   *  `_canvas_of`), never derived from the path here. */
  canvas: { env: string; name: string } | null;
  /** The folder is still on disk. A missing one still lists — removing it is
   *  the user's gesture, not the table's. */
  exists: boolean;
  /** A task under it finished since the user last opened this app. The
   *  server's flag (the unread section below), the app's OWN state: reading
   *  the task elsewhere does not clear it, opening the app does. */
  unread: boolean;
  /** The app's optional icon (`icon.svg`, else `icon.png`), as a drawable
   *  URL (api.appIconUrl), or null — the glyph slot falls back to the generic
   *  mark. app-icon-src.isRasterIconUrl tells the two apart for the clip. */
  iconUrl: string | null;
  /** When it was last USED (epoch seconds): the later of the last open
   *  (`opened_at`, current_apps `mark_opened`) and the newest task activity
   *  under it (`active_at`), else when it was added. Null when none is known.
   *  Optional: only the new tab's page reads it (its lists are recents; the
   *  sidebar keeps the server's order). */
  at?: number | null;
  /** The row's last OPEN alone (`opened_at`, current_apps `mark_opened`; 0 or
   *  null for never) and when it was added — the tabs-mode rail's Recent
   *  orders on these two and never on task activity (sidebar-rail-lib
   *  `recentAt`). Optional for the same reason as `at`. */
  openedAt?: number | null;
  addedAt?: number | null;
}

/** Is `project` this app's folder or somewhere inside it — the scope test the
 *  app page's Tasks tab applies (a task on a subfolder still belongs to the
 *  app). Exact prefix on the folder boundary, so `foo` never claims `foo2`. */
export function isUnderDir(project: string, dir: string): boolean {
  return project === dir || project.startsWith(dir + "/");
}

// ---- the per-app unread dot -------------------------------------------------
//
// The dot used to be the tasks' own unread state worn per app: it lit when a
// task under the app finished with unread output and went out when THAT TASK
// was read. The owner decoupled the two (2026-09-07): the task is still the
// trigger — a completion under the app lights the dot — but the app clears it
// on its own gesture, opening the app, and nothing done to the task clears it.
//
// The flag is the SERVER's (fused_render/current_apps.py, the unread section):
// the desk row carries `unread`, recomputed on every tasks listing from each
// task's `happened_at` against the row's `opened_at`, and cleared by POST
// /api/current-apps/open. This file does not compute it — it draws it. Two
// client-side cuts that derived it here from the pulse's `last_active` both
// broke on the same fact: `last_active` keeps a scheduled message's DUE time
// for sorting, so it is not a clock an open can be compared against (Bugbot
// ×2, 2026-09-07).

/** When a desk row was last used: its last open or its newest task activity,
 *  whichever is later; a row with neither falls back to when it was added. */
export function lastUsed(e: Pick<CurrentAppEntry, "opened_at" | "active_at" | "added_at">): number | null {
  const used = Math.max(e.opened_at ?? 0, e.active_at ?? 0);
  return used > 0 ? used : (e.added_at ?? null);
}

/** The store's rows as desk rows, in the order the server answers (by
 *  recency), the unread flag the server's. */
export function currentApps(entries: CurrentAppEntry[]): CurrentApp[] {
  return entries.map((e) => ({
    path: e.path,
    name: e.name,
    entry: e.entry,
    kind: e.kind,
    canvas: e.canvas ?? null,
    exists: e.exists,
    unread: Boolean(e.unread),
    iconUrl: e.icon ? iconUrlFor(e.icon, e.icon_mtime) : null,
    at: lastUsed(e),
    openedAt: e.opened_at ?? null,
    addedAt: e.added_at ?? null,
  }));
}

/** api.ts `appIconUrl` restated (raw file + mtime cache key) — that module is
 *  not importable here for the same DOM-free reason as the codec above. */
function iconUrlFor(icon: string, mtime?: number | null): string {
  // The FULL float mtime as the cache key, not the floored second: picking a
  // new icon twice inside one second must still change the URL, or the row
  // keeps serving the browser's cached previous emoji (Bugbot, 2026-08-31).
  return (
    "/api/fs/raw?path=" + encodeURIComponent(icon) + (mtime ? "&v=" + mtime : "")
  );
}

// ---- the app page's address (D488) ------------------------------------------
//
// `/apps/<folder path>?_tab=<tab>` — the folder as path segments in the
// explorer's own codec (router.ts `encodeFsPathSegments` / `rootedFsPath`, so
// a Windows drive rides as `C:/…` exactly as it does under /explorer/view),
// and the tab as the `_tab` QUERY param, absent for the default. It was
// `/apps/<slug>/<tab>` — one folder name under <fused_dir>/local, tab as the
// last segment — until 2026-08-26, when the desk widened to every app kind and
// the address had to carry the whole folder. With the folder in the path a
// trailing tab segment is ambiguous (a folder itself named `tasks`), so the
// owner moved the tab back to the query the same day. `_tab` is underscored
// like the explorer's own `_mode`, so it cannot collide with a tab's own
// params (`?view=` on Tasks, `?file=` on Files), which ride across a switch
// untouched. shell.py serves the shell for everything under /apps/.

export const APP_PAGE_PREFIX = "/apps/";
/** Tab-strip order; the first is the default. THE list: the type below is
 *  derived from it, and AppPage.tsx's `TAB_DEFS` is a `Record` over that type,
 *  so adding a tab is one string here plus one entry there — the compiler
 *  refuses the second being forgotten.
 *
 *  THREE CONDITIONAL TABS, all after the ones every folder has, so their
 *  arrival after a read never shifts the tabs the page opened with:
 *  `mcp` and `git` (2026-12-08, the folder kebab's MCP config dialog and Git
 *  view moved onto the page) are offered when the folder offers that
 *  template mode (explorer lib/dir-mode, the same probe the menu rows used),
 *  and `community`, the contribution loop's tab (shell/contrib/CommunityTab.tsx,
 *  CONTRIB_LOOP.md §19.4), only on an app the user owns or a classified copy
 *  of someone else's — AppPage decides from `/api/contrib/ladder` and
 *  `/api/contrib/app`. A `?_tab=` link to a tab the folder does not offer
 *  falls back to the default the same silent way an unknown tab does.
 *  Community replaced the `proposals` tab: a `?_tab=proposals` link names it
 *  still. */
export const APP_PAGE_TABS = ["overview", "tasks", "files", "api", "doctor", "models", "mcp", "git", "community"] as const;
export type AppPageTab = (typeof APP_PAGE_TABS)[number];

/** The Models tab is offered only for an app that declares AI models.
 *  `declares` is null while the read is out: a `?_tab=models` URL keeps the
 *  tab meanwhile, so a reload does not bounce to the Overview. */
export function modelsTabOffered(declares: boolean | null, urlTab: AppPageTab): boolean {
  return declares === true || (declares === null && urlTab === "models");
}
export const DEFAULT_APP_PAGE_TAB: AppPageTab = APP_PAGE_TABS[0];

/** The query param that names the tab. Absent = the default tab. */
export const APP_PAGE_TAB_PARAM = "_tab";

function isTab(seg: string | null): seg is AppPageTab {
  return seg !== null && (APP_PAGE_TABS as readonly string[]).includes(seg);
}

/** The page URL for an app folder and tab. `search` is the current query to
 *  carry (a tab's own params — `?view=` on Tasks, `?file=` on Files — ride
 *  across a switch untouched); only `_tab` is rewritten, and it is DROPPED for
 *  the default so the default tab has exactly one address. */
export function appPageUrl(
  dir: string,
  tab: AppPageTab = DEFAULT_APP_PAGE_TAB,
  search = "",
): string {
  const params = new URLSearchParams(search);
  if (tab === DEFAULT_APP_PAGE_TAB) params.delete(APP_PAGE_TAB_PARAM);
  else params.set(APP_PAGE_TAB_PARAM, tab);
  const query = params.toString();
  return (
    APP_PAGE_PREFIX + encodeFsPathSegments(dir) + (query ? "?" + query : "")
  );
}

/** The app folder an app-page pathname names (canonical, forward-slash), or
 *  null for anything that is not one — every segment under /apps/ is the
 *  folder. Validated AFTER decoding: the folder is stat'ed and framed, and the
 *  server route is a bare shell fallback, so this is the only guard against
 *  `.`/`..` segments, an empty folder, or a malformed percent-escape. */
export function appPathFromPath(pathname: string): string | null {
  if (!pathname.startsWith(APP_PAGE_PREFIX)) return null;
  const raw = pathname
    .slice(APP_PAGE_PREFIX.length)
    .split("/")
    .filter((s) => s.length > 0);
  if (!raw.length) return null;
  let segments: string[];
  try {
    segments = raw.map(decodeURIComponent);
  } catch {
    return null;
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\\")) return null;
  }
  return rootedFsPath(segments.join("/"));
}

// ---- where an app row OPENS (D1595) -----------------------------------------
//
// A quick link to an app — the rail's Recent icon, the + menu's Apps ▸ row,
// the `/new-tab` page's desk row, ⌘K's app row (launcher.py `_folder_row`) —
// opens THE APP: its entry page in the explorer, the same destination as the
// app page's own Open button (AppPage `urlForFsPath(entry)`). It opened the
// app's PAGE (`/apps/<folder>`) until 2026-12-06 (owner: "opening a project
// from quick links must open the app directly, its index.html, not the
// project view"). An app with no entry page, or whose folder is gone, has
// nothing to run and keeps its page. The page itself is still one gesture
// away (the explorer's "Open as project"), and its own links (`?_tab=…`)
// are unchanged.

/** The explorer view prefix (router.ts `VIEW_PREFIX`), restated: that module
 *  is not importable here for the same DOM-free reason as the codec above. */
const EXPLORER_VIEW_PREFIX = "/explorer/view/";

/** Where an app row opens: its entry page in the explorer, else (no entry,
 *  a folder that is gone, or an entry the view address cannot carry back —
 *  a UNC `\\server\share` path) its app page. The round-trip test keeps the
 *  row's stamp (workspace-lib `deskOpenStamp`) and its lit state
 *  (`isAppHere`) reading the same file the click opens. */
export function appOpenUrl(app: Pick<CurrentApp, "path" | "entry" | "exists">): string {
  if (app.entry && app.exists) {
    const url = EXPLORER_VIEW_PREFIX + encodeFsPathSegments(app.entry);
    if (viewFsPathFromPath(url) === app.entry) return url;
  }
  return appPageUrl(app.path);
}

/** The path an `/explorer/view/<…>` pathname names (canonical, forward
 *  slash), or null for any other pathname or a remote (`s3://`) one — the
 *  same decode-then-validate rule as `appPathFromPath`. A folder decodes too
 *  (the URL cannot tell them apart); callers compare it against a file. */
export function viewFsPathFromPath(pathname: string): string | null {
  if (!pathname.startsWith(EXPLORER_VIEW_PREFIX)) return null;
  const raw = pathname
    .slice(EXPLORER_VIEW_PREFIX.length)
    .split("/")
    .filter((s) => s.length > 0);
  if (!raw.length) return null;
  let segments: string[];
  try {
    segments = raw.map(decodeURIComponent);
  } catch {
    return null;
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\\")) return null;
  }
  const fsPath = rootedFsPath(segments.join("/"));
  return fsPath.startsWith("s3://") ? null : fsPath;
}

/** Is `url` (a page's path + query) where this app's row lands (`appOpenUrl`) — its
 *  entry page, or its app page for a row with none? What lights the rail's
 *  Recent icon: only where its click lands, so a click on a lit icon is a
 *  switch to that tab, never a second tab (the app page of an app with an
 *  entry page does not light it). */
export function isAppHere(url: string, app: Pick<CurrentApp, "path" | "entry" | "exists">): boolean {
  const [pathname, query = ""] = url.split("#", 1)[0].split("?", 2);
  const target = appOpenUrl(app);
  if (target.startsWith(EXPLORER_VIEW_PREFIX)) {
    // The entry page SHOWN AS THE APP (no `_mode`, or `_render`) — its code,
    // Git or chat view is the file's, not the app, and a click on the lit
    // icon must land on the tab it lights (Bugbot, PR #2723).
    const mode = new URLSearchParams(query).get("_mode") ?? "";
    return (mode === "" || mode === "_render") && viewFsPathFromPath(pathname) === app.entry;
  }
  return appPathFromPath(pathname) === app.path;
}

/** The desk app whose entry page `url` (an explorer view, query ignored) is
 *  — what a tab on that page wears while its frame has not said its own
 *  title and icon yet (the host's strip), so it never reads "index.html"
 *  first. Null for any other URL, a canvas row or an app with no entry. */
export function deskAppOfEntryUrl<T extends Pick<CurrentApp, "path" | "entry" | "exists" | "canvas">>(
  url: string,
  apps: readonly T[],
): T | null {
  const file = viewFsPathFromPath(url.split(/[?#]/, 1)[0]);
  if (file === null) return null;
  return apps.find((a) => !a.canvas && a.exists && a.entry === file) ?? null;
}

/** The tab a query names. Missing or unknown falls back to the default
 *  SILENTLY (the /ai-models posture): a stale link opens the page, not an
 *  error. The one alias: `proposals`, the tab Community replaced (§19.4). */
export function appPageTabFromSearch(search: string): AppPageTab {
  const tab = new URLSearchParams(search).get(APP_PAGE_TAB_PARAM);
  if (tab === LEGACY_PROPOSALS_TAB) return "community";
  return isTab(tab) ? tab : DEFAULT_APP_PAGE_TAB;
}

/** The old Proposals tab's name: read as `community`, rewritten in place. */
export const LEGACY_PROPOSALS_TAB = "proposals";

// ---- the displayed order: the server's array --------------------------------
//
// The order is the server's `apps` array as `GET /api/current-apps` answers it
// — BY RECENCY: the newest task activity under each folder first, a row with
// no tasks by when it was added (current_apps.py `list_apps`, owner
// 2026-10-23). The client never numbers, sorts or remembers anything. There is
// no user order and no drag: the server-held drag order (D1386, 2026-10-18 to
// 2026-10-23) and the localStorage sequence map before it are both gone. The
// cross-window story stays: the other windows hear the `DESK_CHANGED_KEY`
// nudge and refetch the table (the nudge says "look again", never carries the
// order itself).

// ---- the first paint's memo -------------------------------------------------
//
// THE LAST TABLE, REMEMBERED ACROSS A RELOAD (owner, 2026-12-03: "when I turn
// the flag on/off it flickers"): a reload — the workspace switch reloads the
// window, and so does any refresh — painted the sidebar with no Projects or
// Canvases rows and then inserted the whole desk ~600 ms later, pushing every
// row under it down. The fetch itself is not slow; the first answer is thrown
// away because the task pulse lands meanwhile and re-issues it (the section's
// sequencing, `useCurrentApps`), and on a window with many tabs both requests
// queue behind the frames' own loads in WebKit's six-connection pool.
//
// So the section's first paint is the last table this origin was answered —
// the bots' foot and the rail's doors keep theirs the same way
// (platform/lib/botsPulse `memoRows`, platform/lib/bots-available `memoRead`)
// — and the live fetch replaces it in place: rows are keyed by `path`, so an
// unchanged desk swaps with no remount and no movement.
//
// A CACHE, NOT A STORE, which is the difference from the order map retired
// above: it is written only from a SERVER answer, read once per document
// before the first render, and nothing listens for it — so two windows cannot
// take turns writing their views of the desk at each other (the write loop
// the section's header warns of); the last answer written is simply the
// next load's first guess. Only the fields a row draws are kept (names,
// paths, the icon's path and the dot), nothing a row does not already show.
// A stale guess (an app removed in another window, or deleted on disk) is
// on screen until the fetch answers, and the section holds the row's
// destructive verbs until then (CurrentAppsSection `provisional`).

/** The localStorage key of the memo (a `fused-render:*` key like every
 *  per-origin cache: platform/lib/ui-layout's header). */
export const DESK_MEMO_KEY = "fused-render:current-apps-memo";
/** At most this many rows are remembered — far past any desk, and a bound on
 *  what a corrupt or hand-edited value can cost the first render. */
export const DESK_MEMO_MAX = 500;

const isStr = (v: unknown): v is string => typeof v === "string";
/** Can `encodeURIComponent` carry it? (It throws on a lone surrogate.) */
const encodable = (v: string): boolean => {
  try {
    encodeURIComponent(v);
    return true;
  } catch {
    return false;
  }
};
const isNumOrNull = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v));

/** One remembered row, or null when it is not a row this section can draw.
 *  Field by field, so whatever else a value carries is dropped. */
function memoEntry(v: unknown): CurrentAppEntry | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isStr(o.path) || o.path === "" || !encodable(o.path) || !isStr(o.name)) return null;
  if (o.kind !== "workspace" && o.kind !== "linked") return null;
  if (!(o.entry === null || isStr(o.entry)) || typeof o.exists !== "boolean") return null;
  const out: CurrentAppEntry = {
    path: o.path,
    name: o.name,
    kind: o.kind,
    entry: o.entry,
    exists: o.exists,
    added_at: isNumOrNull(o.added_at) ? o.added_at : null,
  };
  // …and only an icon a URL can carry: the row's icon address is built with
  // `encodeURIComponent`, which THROWS on a lone surrogate — in the first
  // render, where no storage catch reaches (CodeRabbit, #2650).
  if (o.icon === null || (isStr(o.icon) && encodable(o.icon))) out.icon = o.icon;
  if (isNumOrNull(o.icon_mtime)) out.icon_mtime = o.icon_mtime;
  if (isNumOrNull(o.opened_at)) out.opened_at = o.opened_at;
  if (typeof o.active_at === "number" && Number.isFinite(o.active_at)) out.active_at = o.active_at;
  if (typeof o.unread === "boolean") out.unread = o.unread;
  const c = o.canvas;
  if (c === null) out.canvas = null;
  else if (c && typeof c === "object") {
    const cv = c as Record<string, unknown>;
    if (!isStr(cv.env) || !isStr(cv.name)) return null;
    out.canvas = { env: cv.env, name: cv.name };
  }
  return out;
}

/** The memo's text for a table: the rows, as `memoEntry` keeps them. */
export function deskMemoText(apps: readonly CurrentAppEntry[]): string {
  const rows: CurrentAppEntry[] = [];
  for (const a of apps.slice(0, DESK_MEMO_MAX)) {
    const e = memoEntry(a);
    if (e) rows.push(e);
  }
  return JSON.stringify(rows);
}

/** The remembered table, or [] for no memo, junk, or the wrong shape. A row
 *  that does not validate is dropped alone; the rest keep their order. */
export function parseDeskMemo(raw: string | null): CurrentAppEntry[] {
  if (!raw) return [];
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: CurrentAppEntry[] = [];
  const seen = new Set<string>();
  for (const item of v.slice(0, DESK_MEMO_MAX)) {
    const e = memoEntry(item);
    // One row per path: the rows are keyed by it.
    if (!e || seen.has(e.path)) continue;
    seen.add(e.path);
    out.push(e);
  }
  return out;
}
