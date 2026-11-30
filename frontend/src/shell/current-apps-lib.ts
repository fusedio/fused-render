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
   *  the context menu's "Open app", the same target as the app page's own
   *  "Open app" button. */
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
  /** Something is running under it right now — the row wears the running dot.
   *  Read from the task pulse, which the sidebar already subscribes to. */
  running: boolean;
  /** How many tasks under it are WAITING on the folder (the project queue). A
   *  count and not a flag, because that is what the row says — "· 2 queued" —
   *  where `running` only ever draws a dot. 0 whenever the queue is off, since
   *  the status is then never sent. */
  queued: number;
  /** A task under it finished since the user last opened this app — the row
   *  wears the green dot (unless running: yellow outranks green, the Tasks
   *  row's own rule). The server's flag (the unread section below), the app's
   *  OWN state: reading the task elsewhere does not clear it, opening the app does. */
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
// ×2, 2026-09-07). The only client-side input is `clearedHere`: the rows the
// user opened in THIS window ahead of the refetch, so the dot dies on the click.

/** When a desk row was last used: its last open or its newest task activity,
 *  whichever is later; a row with neither falls back to when it was added. */
export function lastUsed(e: Pick<CurrentAppEntry, "opened_at" | "active_at" | "added_at">): number | null {
  const used = Math.max(e.opened_at ?? 0, e.active_at ?? 0);
  return used > 0 ? used : (e.added_at ?? null);
}

/** The store's rows as sidebar rows, in the order the server answers (by
 *  recency — see below), with the running dot read off the projects of the tasks currently
 *  in progress, the queued count off the projects of the tasks waiting on their
 *  folder, and the unread dot the server's flag, minus the rows opened here
 *  since the last fetch. */
export function currentApps(
  entries: CurrentAppEntry[],
  runningProjects: Iterable<string>,
  clearedHere: ReadonlySet<string> = new Set(),
  queuedProjects: Iterable<string> = [],
): CurrentApp[] {
  const live = [...runningProjects];
  // Defaulted rather than required, so every caller that predates the queue —
  // and every suite — keeps answering 0 without being rewritten to say so.
  const waiting = [...queuedProjects];
  return entries.map((e) => ({
    path: e.path,
    name: e.name,
    entry: e.entry,
    kind: e.kind,
    canvas: e.canvas ?? null,
    exists: e.exists,
    running: live.some((p) => isUnderDir(p, e.path)),
    // COUNTED, not `some`: the row prints the number, and two tasks waiting on
    // one folder is the ordinary case the moment the queue is on.
    queued: waiting.filter((p) => isUnderDir(p, e.path)).length,
    unread: Boolean(e.unread) && !clearedHere.has(e.path),
    iconUrl: e.icon ? iconUrlFor(e.icon, e.icon_mtime) : null,
    at: lastUsed(e),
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
 *  refuses the second being forgotten. Every tab here is offered on every
 *  folder — there used to be a sixth, conditional `git` tab (shown only
 *  inside a work tree); it is GONE
 *  (docs/app-page-version-dropdown-plan.html), replaced by a page-wide
 *  version picker (AppVersionPicker.tsx) that is read-only about git and
 *  never hides a tab. A stale `?_tab=git` deep link falls back to the
 *  default tab (appPageTabFromSearch's own silent-fallback rule below), the
 *  same as any other unknown tab.
 *
 *  ONE EXCEPTION to "every tab on every folder": `community`, the
 *  contribution loop's tab (shell/contrib/CommunityTab.tsx, CONTRIB_LOOP.md
 *  §19.4), is offered only on an app the user owns or a classified copy of
 *  someone else's — AppPage decides from `/api/contrib/ladder` and
 *  `/api/contrib/app`, and a `?_tab=community` link on any other folder
 *  falls back to the default the same silent way. It is LAST so its arrival
 *  after those reads never shifts the tabs the page opened with. It replaced
 *  the `proposals` tab: a `?_tab=proposals` link names it still. */
export const APP_PAGE_TABS = ["overview", "tasks", "files", "api", "doctor", "community"] as const;
export type AppPageTab = (typeof APP_PAGE_TABS)[number];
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
