// THE ADDRESS FIELD'S SUGGESTIONS, WHAT THEY RANK ON (SPEC §58 BT-14, D1740):
// the server's browser history and learned picks, the desk's apps and
// canvases, the window's other tabs, and the ⌘K launcher's files. Everything
// but the files is held here in memory, so the list is ranked on every key
// with no wait (omnibox-lib `rankLocal`); the files come from the launcher,
// later, and fill in below.
//
// Best-effort throughout: a failed read leaves the last lists (empty at
// first), a failed write is dropped — the field works without any of it.
// Durable facts are the server's, never the page's storage (D1386); what is
// here is a per-document copy, updated at once on a visit, a forget or a
// pick so the next key already sees it. Web urls are kept, sent and compared
// in one form (`canonUrl`: canonical, never a `user:password@`).
import {
  forgetBrowserVisit,
  getBrowserHistory,
  getCurrentApps,
  postBrowserShortcut,
  postBrowserVisit,
  postProfileVisit,
  type BrowserSiteRef,
  type BrowserHistory,
  type BrowserShortcut,
  type CurrentAppEntry,
} from "@platform/lib/api";
import { defaultProfileId, profilesOn } from "@platform/lib/browser-profiles";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { noteSiteOpened } from "@apps/explorer/lib/browser-rows";
import { canvasRowHref } from "@shell/CurrentAppsSection";
import { appOpenUrl, appPageUrl, currentApps } from "@shell/current-apps-lib";
import { rowSubtitle, type LauncherReply, type LauncherRow } from "../../../launcher/launcher-lib";
import { tabCanvasName } from "../workspace-lib";
import { tabProfile } from "./browser-lib";
import { isSiteFileRow, tabsOfProfile } from "./history-lib";
import {
  canonUrl,
  destOf,
  identities,
  looksLikePath,
  type OmniIcon,
  type OmniPlace,
  type OmniRow,
  type OmniSources,
  type OmniTab,
  type ShortcutKind,
} from "./omnibox-lib";

/** The history is read again on a focus of the field once the copy is older
 *  than this; the desk, the apps and the recents after CATALOG_FRESH_MS. */
const FRESH_MS = 5_000;
const CATALOG_FRESH_MS = 10_000;
/** The server's caps, kept by the local copy too. */
const VISITS_MAX = 2000;
const SHORTCUTS_MAX = 500;
/** The server's visit throttle (`browser_history.THROTTLE_S`). */
const VISIT_COUNT_EVERY_S = 30 * 60;

let history: BrowserHistory = { visits: [], shortcuts: [] };
// The sign-in hosts the server names (`browser_sites.SIGNIN_HOSTS`): their
// pages are never offered (D1742), this document's fresh visits included.
let signinHosts: ReadonlySet<string> = new Set();
let signinKnown = false;
let historyAt = 0;
let historyLoading = false;
// The profile the copy above is of (null: the shared history).
let historyProfile: string | null = null;
// Local writes so far: a read that began before one must not overwrite it.
let writes = 0;
// Pages forgotten in this document (canonical): a read already on its way
// when the forget was sent must not bring them back.
const forgotten = new Set<string>();

let desk: CurrentAppEntry[] = [];
let deskAt = 0;
let deskLoading = false;

// The launcher's recent apps, canvases and files (the empty field's rows),
// and EVERY app and canvas as ⌘K names and draws it (its empty `view=address`
// reply): the field's app rows are built from these, so an app reads the same
// here as in ⌘K from the first key.
let recents: OmniRow[] = [];
let catalog: LauncherRow[] = [];
let catalogAt = 0;
let catalogLoading = false;
// Has the catalog answered once in this document (or failed)? Until then no
// app or canvas row is drawn: a desk row would show the folder's name, and a
// row on screen is never renamed under the reader.
let catalogKnown = false;

let placesMemo: { desk: CurrentAppEntry[]; catalog: LauncherRow[]; known: boolean; home: string | null; canvasesOn: boolean; places: OmniPlace[] } | null = null;

const listeners = new Set<() => void>();

/** Hear when the history, the desk or the recents arrived. */
export function onOmniData(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function changed(): void {
  for (const fn of listeners) fn();
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

/** THE PROFILE THIS TAB'S SUGGESTIONS COME FROM (D1743, SPEC BT-17): a
 *  browser tab's page is one document per tab, its profile fixed in its
 *  address — that profile's history and learned picks only, while profiles
 *  are on; null (off) = the shared history, as before. */
export function omniProfile(): string | null {
  if (typeof location === "undefined" || !profilesOn()) return null;
  return tabProfile(location.href, defaultProfileId());
}

/** Is `url` a page the suggestions may offer: not on a sign-in host? */
function offered(url: string): boolean {
  if (signinHosts.size === 0) return true;
  try {
    return !signinHosts.has(new URL(url).hostname.toLowerCase().replace(/\.$/, ""));
  } catch {
    return true;
  }
}

/** The history as read, in the one form: canonical urls, forgotten pages
 *  and sign-in pages out, the caps kept. */
function cleanHistory(h: BrowserHistory | null | undefined): BrowserHistory {
  const visits: BrowserHistory["visits"] = [];
  const seen = new Set<string>();
  for (const v of Array.isArray(h?.visits) ? h.visits : []) {
    const url = typeof v?.url === "string" ? canonUrl(v.url) : null;
    if (!url || forgotten.has(url) || seen.has(url) || !offered(url)) continue;
    seen.add(url);
    visits.push({ ...v, url });
    if (visits.length >= VISITS_MAX) break;
  }
  const shortcuts: BrowserShortcut[] = [];
  for (const s of Array.isArray(h?.shortcuts) ? h.shortcuts : []) {
    if (typeof s?.href !== "string" || typeof s?.text !== "string") continue;
    const href = s.kind === "url" ? canonUrl(s.href) : s.href;
    if (!href || forgotten.has(href) || (s.kind === "url" && !offered(href))) continue;
    shortcuts.push({ ...s, href });
    if (shortcuts.length >= SHORTCUTS_MAX) break;
  }
  return { visits, shortcuts };
}

/** The sign-in hosts a history read names: kept, and the local copy's rows
 *  on them dropped at once. */
function takeSigninHosts(h: BrowserHistory | null | undefined): void {
  if (!Array.isArray(h?.signin_hosts)) return;
  signinHosts = new Set(h.signin_hosts.filter((x): x is string => typeof x === "string"));
  signinKnown = true;
  history = {
    visits: history.visits.filter((v) => offered(v.url)),
    shortcuts: history.shortcuts.filter((s) => s.kind !== "url" || offered(s.href)),
  };
}

/** Read `profile`'s history again (null: the shared one). */
function refreshHistory(profile: string | null): void {
  historyLoading = true;
  const startedAt = writes;
  getBrowserHistory({ profile })
    .then((h) => {
      takeSigninHosts(h);
      // A local write landed meanwhile: this read may predate it. Kept as
      // it is; the next focus reads again. Another profile's answer is never
      // this copy.
      if (writes === startedAt && historyProfile === profile) {
        history = cleanHistory(h);
        historyAt = Date.now();
      }
      changed();
    })
    .catch(() => undefined)
    .finally(() => {
      historyLoading = false;
    });
}

/** Read the history, the desk and the recents again, each unless it was read
 *  within FRESH_MS. Called on every focus of the field. */
export function refreshOmniData(home: string | null, canvasesOn: boolean): void {
  const now = Date.now();
  const profile = omniProfile();
  if (profile !== historyProfile) {
    // Another profile's copy (profiles came on, or the list was read late):
    // never ranked on in this one.
    historyProfile = profile;
    history = { visits: [], shortcuts: [] };
    historyAt = 0;
    forgotten.clear();
  }
  if (!historyLoading && now - historyAt >= FRESH_MS) refreshHistory(profile);
  if (!deskLoading && now - deskAt >= CATALOG_FRESH_MS) {
    deskLoading = true;
    getCurrentApps()
      .then((r) => {
        desk = Array.isArray(r?.apps) ? r.apps : [];
        deskAt = Date.now();
        changed();
      })
      .catch(() => undefined)
      .finally(() => {
        deskLoading = false;
      });
  }
  if (!catalogLoading && now - catalogAt >= CATALOG_FRESH_MS) {
    catalogLoading = true;
    addressReply("", new AbortController().signal)
      .then((data) => {
        if (!data) return;
        const list = (v: LauncherRow[] | undefined) => (Array.isArray(v) ? v : []);
        const rec = data.recents ?? {};
        recents = [...list(rec.apps), ...list(rec.canvases), ...list(rec.files)]
          .map((x) => fromLauncher(x, home, canvasesOn))
          .filter((x): x is OmniRow => x !== null);
        catalog = list(data.apps);
        catalogAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => {
        catalogLoading = false;
        // Answered or failed: app rows may show now (failed: the desk's).
        catalogKnown = true;
        changed();
      });
  }
}

/** The launcher's recents, as last read (no canvas once Canvases is off). */
export function omniRecents(canvasesOn: boolean): OmniRow[] {
  return canvasesOn ? recents : recents.filter((r) => r.kind !== "canvas");
}

/** An app's or canvas's icon as the shell's rows draw it: an app's own
 *  icon (⌘K's), a canvas's initials tile, a file's kind. */
function iconOf(r: LauncherRow, k: "app" | "appfile" | "file" | "folder" | "canvas"): OmniIcon {
  if (k === "app" || k === "appfile") return { page: "app", src: k === "app" ? (r.icon ?? null) : null };
  if (k === "canvas") return { page: "canvas", src: null, canvas: (r.url ? tabCanvasName(r.url) : null) ?? r.name ?? null };
  return { page: k, src: null };
}

/** THE APPS AND CANVASES the field ranks on every key: ⌘K's own rows (its
 *  name — an app's entry page title —, its icon, its url, its subtitle via
 *  `rowSubtitle`), each found by its folder's name too, used as recently as
 *  the desk says; then a desk row ⌘K did not list (its door: `appOpenUrl`,
 *  D1595; a canvas's editor). One row per path. Canvases only with Canvases
 *  on; a folder that is gone, never. */
function appPlaces(home: string | null, canvasesOn: boolean): OmniPlace[] {
  if (!catalogKnown) return [];
  const m = placesMemo;
  if (m && m.desk === desk && m.catalog === catalog && m.known === catalogKnown && m.home === home && m.canvasesOn === canvasesOn) return m.places;
  const used = new Map<string, { at: number | null; iconUrl: string | null }>();
  const deskRows = currentApps(desk);
  for (const a of deskRows) used.set(a.path, { at: a.at ?? null, iconUrl: a.iconUrl });
  const places: OmniPlace[] = [];
  const seen = new Set<string>();
  for (const r of catalog) {
    const k = r.kind;
    if ((k !== "app" && k !== "appfile" && k !== "canvas") || !r.url || !r.path || seen.has(r.path)) continue;
    if (k === "canvas" && !canvasesOn) continue;
    seen.add(r.path);
    const name = r.title || r.name || r.path;
    const desked = used.get(r.path);
    const icon = iconOf(r, k);
    places.push({
      kind: k,
      href: r.url,
      name,
      ...(r.name && r.name !== name ? { alt: r.name } : {}),
      sub: rowSubtitle(r, home),
      path: r.path,
      icon: "page" in icon && k === "app" && !icon.src && desked?.iconUrl ? { ...icon, src: desked.iconUrl } : icon,
      at: desked?.at ?? null,
      ...(k === "app" ? { alias: destOf("app", appPageUrl(r.path)) } : {}),
    });
  }
  for (const a of deskRows) {
    if (seen.has(a.path)) continue;
    if (a.canvas) {
      if (!canvasesOn) continue;
      const href = canvasRowHref(a) ?? appPageUrl(a.path);
      places.push({
        kind: "canvas",
        href,
        name: a.name,
        sub: rowSubtitle({ kind: "canvas", env: a.canvas.env, path: a.path }, home),
        path: a.path,
        icon: { page: "canvas", src: null, canvas: tabCanvasName(href) ?? a.canvas.name },
        at: a.at ?? null,
      });
    } else if (a.exists) {
      places.push({
        kind: "app",
        href: appOpenUrl(a),
        name: a.name,
        sub: rowSubtitle({ kind: "app", path: a.path }, home),
        path: a.path,
        icon: { page: "app", src: a.iconUrl },
        at: a.at ?? null,
        alias: destOf("app", appPageUrl(a.path)),
      });
    }
  }
  placesMemo = { desk, catalog, known: catalogKnown, home, canvasesOn, places };
  return places;
}

/** The window's other tabs, read fresh (they change while this one is up). */
function openTabs(): OmniTab[] {
  try {
    // "Switch to tab": only the web tabs of this tab's own profile (D1743).
    return tabsOfProfile(workspaceHost()?.openTabs?.(window) ?? [], omniProfile(), defaultProfileId());
  } catch {
    return [];
  }
}

/** Everything the list is ranked on, now. */
export function omniSources(home: string | null, canvasesOn: boolean): OmniSources {
  return {
    visits: history.visits,
    shortcuts: history.shortcuts.filter((s) => canvasesOn || s.kind !== "canvas"),
    tabs: openTabs(),
    places: appPlaces(home, canvasesOn),
    home,
  };
}

// ---- what the field tells the server ----------------------------------------

/** A web page finished loading in this tab (`bump: false`: its title came
 *  later, the visit is already counted). */
/** …IN A PROFILE (D1742, BT-16): with `via`, the visit goes to the profile's
 *  domain file instead (`POST /api/browser/visit`, with the tab's attached
 *  chat) — one route, the server's answer (the site and its file) handed to
 *  `via.done`. Without it, today's shared history route. */
export interface VisitRoute {
  profile: string | null;
  chat: string | null;
  done?: (site: BrowserSiteRef | null) => void;
}

export function recordVisit(v: { url: string; title: string; typed: boolean; bump?: boolean }, via?: VisitRoute | null): void {
  const url = canonUrl(v.url);
  if (!url) return;
  const bump = v.bump !== false;
  // A visit before the sign-in hosts are known reads the history (and with
  // it those hosts), not waiting for a focus of the field.
  if (!signinKnown && !historyLoading) refreshHistory(omniProfile());
  // A sign-in page is still sent (the server's record) but never kept here
  // to be offered.
  if (offered(url)) {
    const visits = [...history.visits];
    const i = visits.findIndex((x) => x.url === url);
    if (i !== -1) {
      const was = visits[i];
      // Counted as the server counts it: once per 30 minutes unless typed (D1740).
      const count = was.count + (v.typed || nowSeconds() - was.last >= VISIT_COUNT_EVERY_S ? 1 : 0);
      const next = bump
        ? { ...was, title: v.title || was.title, count, typed: was.typed + (v.typed ? 1 : 0), last: nowSeconds() }
        : { ...was, title: v.title || was.title };
      visits.splice(i, 1);
      if (bump) visits.unshift(next);
      else visits.splice(i, 0, next);
    } else if (bump) {
      visits.unshift({ url, title: v.title, count: 1, typed: v.typed ? 1 : 0, last: nowSeconds() });
    }
    forgotten.delete(url);
    writes += 1;
    history = { ...history, visits: visits.slice(0, VISITS_MAX) };
  }
  if (via) {
    void postProfileVisit({ profile: via.profile, url, title: v.title, typed: v.typed, bump, chat: via.chat })
      .then((r) => {
        // The chat's origin moved to this site just now (its first real site
        // after a blank or search start): the chat was "started on" it, so
        // the site enters Recents (default D8). A plain visit never does.
        if (r?.origin?.changed && !r.origin.provisional) noteSiteOpened(r.origin.path);
        via.done?.(r?.site ?? null);
      })
      .catch(() => undefined);
    return;
  }
  void postBrowserVisit({ url, title: v.title, typed: v.typed, bump }).catch(() => undefined);
}

/** Shift+Delete on a history row: the page and every shortcut to it go. */
export function forgetVisit(rawUrl: string): void {
  const url = canonUrl(rawUrl);
  if (!url) return;
  forgotten.add(url);
  writes += 1;
  history = {
    visits: history.visits.filter((v) => v.url !== url),
    shortcuts: history.shortcuts.filter((s) => s.href !== url),
  };
  void forgetBrowserVisit(url, omniProfile()).catch(() => undefined);
}

/** The reader picked a row after typing `text`: the next time those letters
 *  are typed it ranks first (omnibox-lib). */
export function learnShortcut(s: { text: string; kind: ShortcutKind; href: string; name: string; sub: string; path: string }): void {
  const href = s.kind === "url" ? canonUrl(s.href) : s.href;
  if (!href) return;
  const text = s.text.trim().toLowerCase();
  // A pick of a sign-in page is still sent, never kept here to be offered.
  if (s.kind !== "url" || offered(href)) {
    const shortcuts = [...history.shortcuts];
    const i = shortcuts.findIndex((x) => x.text === text && x.href === href);
    const was: BrowserShortcut | undefined = i === -1 ? undefined : shortcuts[i];
    if (i !== -1) shortcuts.splice(i, 1);
    shortcuts.unshift({ text, kind: s.kind, href, name: s.name, sub: s.sub, path: s.path, n: (was?.n ?? 0) + 1, last: nowSeconds() });
    writes += 1;
    history = { ...history, shortcuts: shortcuts.slice(0, SHORTCUTS_MAX) };
  }
  const profile = omniProfile();
  void postBrowserShortcut({ text, kind: s.kind, href, name: s.name, sub: s.sub, path: s.path, ...(profile ? { profile } : {}) }).catch(() => undefined);
}

// ---- the files: the ⌘K launcher's own answer ------------------------------------

/** The launcher's kinds the field lists: places to open. Tasks, bots, the
 *  launcher's own pages, S3 rows and "Create canvas" are not addresses. */
const KEEP: ReadonlySet<string> = new Set(["app", "appfile", "file", "folder", "canvas"]);

/** A launcher row as the field's: ⌘K's own name (`title || name`), its
 *  subtitle (`rowSubtitle`), the url it opens, its icon (`iconOf`). */
function fromLauncher(r: LauncherRow, home: string | null, canvasesOn: boolean): OmniRow | null {
  const kind = r.kind;
  if (!kind || !KEEP.has(kind) || !r.url || (kind === "canvas" && !canvasesOn) || isSiteFileRow(r)) return null;
  const k = kind as "app" | "appfile" | "file" | "folder" | "canvas";
  const name = r.title || r.name || r.path;
  return {
    key: k + ":" + r.url,
    kind: k,
    href: r.url,
    dest: destOf(k, r.url),
    name,
    sub: rowSubtitle(r, home),
    fill: name,
    icon: iconOf(r, k),
    canForget: false,
    path: r.path,
    // ⌘K's raw name (an app's folder): found by it, and its letter tile's.
    ...(r.name && r.name !== name ? { alt: r.name } : {}),
    ...(k === "app" && r.path ? { alias: destOf("app", appPageUrl(r.path)) } : {}),
    learn: k,
    score: 0,
  };
}

/** One row per place within a list (a reply may name one file twice). */
function unique(rows: OmniRow[]): OmniRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const ids = identities(r);
    if (ids.some((k) => seen.has(k))) return false;
    ids.forEach((k) => seen.add(k));
    return true;
  });
}

/** GET `/api/launcher?view=address` (⌘K's own ranking, without the tasks,
 *  bots, pages and S3 the field never lists), or null on a failed answer. */
async function addressReply(q: string, signal: AbortSignal): Promise<LauncherReply | null> {
  const r = await fetch("/api/launcher?q=" + encodeURIComponent(q) + "&view=address", { cache: "no-store", signal });
  return r.ok ? ((await r.json()) as LauncherReply) : null;
}

/** The typed path as the server would spell its row's: `~` expanded, no
 *  quotes, no trailing slash. */
function typedPath(q: string, home: string | null): string {
  let s = q.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
    } catch {
      return "";
    }
  }
  if (s.startsWith("~") && home) s = home.replace(/\/+$/, "") + s.slice(1);
  return s.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
}

/** The launcher's rows for typed `q`: its ranked list's apps, canvases,
 *  files and folders, one per place. A typed path that exists comes back as
 *  its one row, marked `pasted` (rule b) only when it is that very path. */
export async function launcherRows(q: string, home: string | null, canvasesOn: boolean, signal: AbortSignal): Promise<OmniRow[]> {
  if (!q.trim()) return [];
  const data = await addressReply(q, signal);
  if (!data) return [];
  const mixed = Array.isArray(data.mixed) ? data.mixed : [];
  const rows = unique(mixed.map((x) => fromLauncher(x, home, canvasesOn)).filter((x): x is OmniRow => x !== null));
  if (looksLikePath(q) && rows.length === 1 && (rows[0].kind === "file" || rows[0].kind === "folder")) {
    const want = typedPath(q, home);
    const got = (rows[0].path || "").replace(/(.)\/+$/, "$1");
    if (want && got === want) rows[0] = { ...rows[0], pasted: true };
  }
  return rows;
}
